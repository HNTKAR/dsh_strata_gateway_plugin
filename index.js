/**
 * Strata memory gate.
 *
 * A local inference server such as Strata keeps gigabytes of RAM and VRAM
 * resident. When other memory-heavy work has to run, the unit holding that
 * memory should be stopped first and brought back afterwards — and "back
 * afterwards" must mean *systemd reports the unit active*, not that a
 * `systemctl start` was issued, because a cold start can take one to three
 * minutes.
 *
 * The plugin owns that stop/wait/start cycle and exposes it as four agent tools:
 * `strata_status`, `strata_stop`, `strata_start`, and `strata_offline_run`.
 * The last one is the safe default: it stops the unit, runs one shell command,
 * and restores the unit before returning, so a forgotten restart cannot leave
 * the machine without its model server.
 *
 * The guidance is scoped to local-model sessions: it renders blank unless the
 * step's model selection runs on a provider route listed in `localProviders`,
 * so a session on any other provider is never told to use the gate. DSH 0.4
 * removed the per-step `when` visibility condition from `tools.register`, so
 * the tools themselves register for every session; only their guidance stays
 * local-model scoped.
 *
 * This module deliberately imports nothing but `node:*`: a locally installed
 * bundle resolves its own bare specifiers from the profile, so the gate works
 * with no declared dependencies.
 *
 * @module @local/strata-memory-gate
 */

import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'strata-memory-gate'

/** Services this plugin needs: the tool registry and the prompt assembler. */
export const inject = ['tools', 'systemPrompt']

/** Configuration defaults, applied to any omitted field. */
const DEFAULTS = {
  /** systemd unit to stop and start. */
  service: 'strata.service',
  /** Provider routes considered local; the gate only appears for steps whose
   * model selection runs on one of them. An empty list hides the tools everywhere. */
  localProviders: ['strata'],
  /** `user` runs `systemctl --user`; `system` runs plain `systemctl`. */
  scope: 'user',
  /** systemctl executable. */
  systemctlPath: 'systemctl',
  /** Shell used by `strata_offline_run`. */
  shellPath: '/bin/bash',
  /** Optional command whose output is reported as GPU memory usage. */
  gpuCommand: '',
  /** Milliseconds between `systemctl show` confirmations. */
  pollIntervalMs: 2000,
  /** Milliseconds to wait for the unit to reach `active`. */
  startTimeoutMs: 420000,
  /** Milliseconds to wait for the unit to reach `inactive`. */
  stopTimeoutMs: 90000,
  /** URL polled until it answers once the unit is active; empty disables it. */
  readyUrl: '',
  /** Name of an env var whose value is sent as `Authorization: Bearer …` to `readyUrl`. */
  readyAuthorizationEnv: '',
  /** Milliseconds to keep probing `readyUrl`. */
  readyTimeoutMs: 300000,
  /** Safety net that restores the unit after this long; 0 disables it. */
  autoResumeMs: 0,
  /** Whether to add the short model-facing guidance section. */
  announce: true,
}

/** Numeric configuration fields with their bounds. */
const NUMBER_FIELDS = {
  pollIntervalMs: [200, 60000],
  startTimeoutMs: [1000, 3600000],
  stopTimeoutMs: [1000, 600000],
  readyTimeoutMs: [1000, 3600000],
  autoResumeMs: [0, 86400000],
}

/** Byte cap per captured output stream. */
const CAPTURE_LIMIT_BYTES = 262144
/** Model-facing characters kept from one captured stream. */
const CAPTURE_RENDER_CHARS = 20000
/** Byte cap for `systemctl` output that is parsed. */
const SYSTEMCTL_CAPTURE_BYTES = 32768
/** Milliseconds for one `systemctl show` probe. */
const PROBE_TIMEOUT_MS = 15000
/** Milliseconds for one readiness probe. */
const READY_PROBE_TIMEOUT_MS = 5000
/** States that mean the unit is not holding memory. */
const INACTIVE_STATES = new Set(['inactive', 'failed', 'dormant', 'not-found'])

/** Note that the gate may be cutting off the very model it runs on. */
const PROVIDER_NOTE = 'If a session uses the model provider served by this unit, its next inference request fails until the unit is active again; strata_offline_run keeps the stop and the restart inside one tool call.'

/** Unit properties every tool result reports, as raw JSON Schema. */
const UNIT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    service: { type: 'string', description: 'systemd unit name.' },
    scope: { type: 'string', description: "systemd scope: 'user' or 'system'." },
    loadState: { type: 'string', description: 'LoadState, for example loaded or not-found.' },
    activeState: { type: 'string', description: 'ActiveState: active, activating, inactive, deactivating, or failed.' },
    subState: { type: 'string', description: 'SubState, for example running or exited.' },
    unitFileState: { type: 'string', description: 'UnitFileState; empty when the unit has no enablement state.' },
    jobType: { type: 'string', description: 'Pending systemd job type; empty when none.' },
    unitResult: { type: 'string', description: 'Result of the last systemd job; empty when none.' },
    execMainStatus: { type: 'string', description: 'Exit or signal status of the main process; empty when unknown.' },
    active: { type: 'boolean', description: 'True only when ActiveState is exactly active.' },
    memoryMiB: { type: 'number', description: 'Unit cgroup MemoryCurrent rounded to MiB; 0 when unavailable.' },
  },
  required: [
    'service', 'scope', 'loadState', 'activeState', 'subState', 'unitFileState',
    'jobType', 'unitResult', 'execMainStatus', 'active', 'memoryMiB',
  ],
}

/** Host memory summary. */
const MEMORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    memTotalMiB: { type: 'number', description: 'MemTotal in MiB; 0 when /proc/meminfo is unavailable.' },
    memAvailableMiB: { type: 'number', description: 'MemAvailable in MiB; 0 when unavailable.' },
    swapFreeMiB: { type: 'number', description: 'SwapFree in MiB; 0 when unavailable.' },
    gpu: { type: 'string', description: 'Output of the configured gpuCommand; empty when not configured or unavailable.' },
  },
  required: ['memTotalMiB', 'memAvailableMiB', 'swapFreeMiB', 'gpu'],
}

/** Gate bookkeeping reported with every result. */
const GATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    suspendedSinceMs: { type: 'number', description: 'Epoch ms when this plugin stopped the unit; 0 when it is not holding the unit stopped.' },
    autoResumeMs: { type: 'number', description: 'Configured safety-net delay; 0 means disabled.' },
    busy: { type: 'boolean', description: 'True while another gate operation is already running.' },
  },
  required: ['suspendedSinceMs', 'autoResumeMs', 'busy'],
}

/** Parameters for a tool that takes none. */
const NO_PARAMETERS = { type: 'object', properties: {} }

/**
 * Project one canonical value to model-facing JSON.
 * @param _args - validated arguments, unused by the projection.
 * @param value - canonical value to render.
 * @returns one text content block.
 */
function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/**
 * Parse `systemctl show` output into a property map.
 * @param text - raw stdout.
 * @returns property names to trimmed values.
 */
function parseProps(text) {
  const props = {}
  for (const line of text.split('\n')) {
    const at = line.indexOf('=')
    if (at > 0) props[line.slice(0, at)] = line.slice(at + 1).trim()
  }
  return props
}

/**
 * Read an integer out of a `systemctl show` value, treating `[not set]` as zero.
 * @param value - raw property value.
 * @returns the parsed number, or 0.
 */
function toNumber(value) {
  if (value === undefined || value === '' || value.startsWith('[')) return 0
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * Render captured bytes, keeping head and tail when the middle is too large.
 * @param chunks - collected buffers in order.
 * @param totalBytes - bytes seen, including discarded ones.
 * @returns the text to show plus whether anything was dropped.
 */
function renderCaptured(chunks, totalBytes) {
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.length <= CAPTURE_RENDER_CHARS) return { text, truncated: totalBytes > CAPTURE_LIMIT_BYTES }
  const half = Math.floor(CAPTURE_RENDER_CHARS / 2)
  return {
    text: `${text.slice(0, half)}\n\n[... ${totalBytes} bytes captured, middle dropped ...]\n\n${text.slice(-half)}`,
    truncated: true,
  }
}

/**
 * Build a signal that aborts on caller cancellation or on a deadline.
 * @param signal - caller cancellation, if any.
 * @param timeoutMs - deadline in ms; 0 or absent means none.
 * @returns the derived signal plus `timedOut` and `dispose`.
 */
function armDeadline(signal, timeoutMs) {
  const controller = new AbortController()
  let timedOut = false
  const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    : null
  const forward = () => controller.abort(signal?.reason)
  if (signal?.aborted) controller.abort(signal.reason)
  else if (signal) signal.addEventListener('abort', forward, { once: true })
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      if (timer !== null) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', forward)
    },
  }
}

/**
 * Sleep between polls, returning early when the caller cancels.
 * @param ms - milliseconds to wait.
 * @param signal - caller cancellation, if any.
 * @returns a promise that settles once the wait is over.
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    if (signal) {
      if (signal.aborted) done()
      else signal.addEventListener('abort', done, { once: true })
    }
  })
}

/**
 * Validate the patch-layer configuration without a schema dependency.
 * @param config - raw row config.
 * @returns the merged configuration.
 */
function resolveConfig(config) {
  const merged = { ...DEFAULTS, ...(config ?? {}) }
  for (const key of ['service', 'systemctlPath', 'shellPath', 'readyUrl', 'readyAuthorizationEnv', 'gpuCommand']) {
    if (typeof merged[key] !== 'string') throw new Error(`${name}: config ${key} must be a string`)
  }
  if (merged.scope !== 'user' && merged.scope !== 'system') {
    throw new Error(`${name}: config scope must be "user" or "system", got ${JSON.stringify(merged.scope)}`)
  }
  for (const key of ['announce']) {
    if (typeof merged[key] !== 'boolean') throw new Error(`${name}: config ${key} must be a boolean`)
  }
  if (!Array.isArray(merged.localProviders) || merged.localProviders.some(entry => typeof entry !== 'string' || entry === '')) {
    throw new Error(`${name}: config localProviders must be an array of non-empty strings`)
  }
  for (const [key, [min, max]] of Object.entries(NUMBER_FIELDS)) {
    const value = merged[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${name}: config ${key} must be a number between ${min} and ${max}`)
    }
  }
  return merged
}

/**
 * Register the gate tools.
 * @param ctx - Cordis context carrying the tool registry and prompt assembler.
 * @param config - the row's raw configuration.
 */
export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config)

  /** Provider routes whose steps may see and use the gate. */
  const localProviders = new Set(cfg.localProviders)
  /**
   * Whether one step's model selection runs on a local provider. A selection
   * outside `localProviders` — or none at all, as outside agent steps — is not
   * local, so the tools and the guidance stay hidden for that session.
   * @param modelSelection - the step's captured selection, if any.
   * @returns true only for a selection on a listed local provider route.
   */
  const isLocalModel = (modelSelection) =>
    modelSelection !== undefined && localProviders.has(modelSelection.provider)

  /** State owned by this plugin instance. */
  const gate = { suspendedSince: 0, watchdog: null, pending: 0 }

  /** Serialize every mutating operation so callers cannot interleave. */
  let queue = Promise.resolve()
  /**
   * Run one gate operation after the previous one settled.
   * @param task - the operation to run.
   * @returns the task's own result.
   */
  function serialize(task) {
    gate.pending += 1
    const result = queue.then(task, task)
    queue = result.then(() => undefined, () => undefined)
    result.then(() => { gate.pending -= 1 }, () => { gate.pending -= 1 })
    return result
  }

  /**
   * Spawn one process and collect its output.
   * @param argv - executable followed by its arguments.
   * @param options - `cwd`, `signal`, `timeoutMs`, `captureBytes`.
   * @returns exit code, streams, and cancellation facts.
   */
  function runProcess(argv, options = {}) {
    const limit = options.captureBytes ?? CAPTURE_LIMIT_BYTES
    return new Promise((resolve) => {
      const deadline = armDeadline(options.signal, options.timeoutMs)
      const out = { chunks: [], total: 0 }
      const err = { chunks: [], total: 0 }
      const collect = (sink) => (chunk) => {
        if (sink.total >= limit) {
          sink.total += chunk.length
          return
        }
        sink.chunks.push(chunk)
        sink.total += chunk.length
      }
      let settled = false
      let spawnError = ''
      const finish = (code, signalName) => {
        if (settled) return
        settled = true
        const timedOut = deadline.timedOut()
        deadline.dispose()
        const stdout = renderCaptured(out.chunks, out.total)
        const stderr = renderCaptured(err.chunks, err.total)
        resolve({
          code,
          signal: signalName ?? '',
          timedOut,
          cancelled: options.signal?.aborted ?? false,
          spawnError: timedOut ? '' : spawnError,
          stdout: stdout.text,
          stderr: stderr.text,
          truncated: stdout.truncated || stderr.truncated,
        })
      }
      let child
      try {
        child = spawn(argv[0], argv.slice(1), {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: deadline.signal,
        })
      } catch (error) {
        spawnError = String(error?.message ?? error)
        finish(null, 'spawn-error')
        return
      }
      child.stdout.on('data', collect(out))
      child.stderr.on('data', collect(err))
      child.on('error', (error) => {
        spawnError = String(error?.message ?? error)
        // A failed spawn never emits `close`; settle only in that case.
        if (child.pid === undefined) finish(null, 'spawn-error')
      })
      child.on('close', finish)
    })
  }

  /**
   * Build the `systemctl` argv for this configuration.
   * @param args - the systemctl subcommand and flags.
   * @returns the full argv.
   */
  function systemctlArgs(args) {
    const argv = [cfg.systemctlPath]
    if (cfg.scope === 'user') argv.push('--user')
    argv.push('--no-ask-password', '--no-pager')
    argv.push(...args)
    return argv
  }

  /**
   * Read the unit's authoritative systemd properties.
   * @param signal - caller cancellation, if any.
   * @returns the model-facing unit record.
   */
  async function readUnit(signal) {
    const probe = await runProcess(systemctlArgs([
      'show',
      cfg.service,
      '-p', 'LoadState',
      '-p', 'ActiveState',
      '-p', 'SubState',
      '-p', 'UnitFileState',
      '-p', 'JobType',
      '-p', 'Result',
      '-p', 'ExecMainStatus',
      '-p', 'MemoryCurrent',
    ]), { signal, timeoutMs: PROBE_TIMEOUT_MS, captureBytes: SYSTEMCTL_CAPTURE_BYTES })
    if (probe.spawnError) {
      throw new Error(`${name}: cannot run ${cfg.systemctlPath}: ${probe.stderr || probe.spawnError}`)
    }
    const props = parseProps(probe.stdout)
    // A unit that does not exist in this scope reports no ActiveState at all.
    const activeState = props.ActiveState || (props.LoadState === 'not-found' ? 'not-found' : 'unknown')
    return {
      service: cfg.service,
      scope: cfg.scope,
      loadState: props.LoadState ?? '',
      activeState,
      subState: props.SubState ?? '',
      unitFileState: props.UnitFileState ?? '',
      jobType: props.JobType ?? '',
      unitResult: props.Result ?? '',
      execMainStatus: props.ExecMainStatus ?? '',
      active: activeState === 'active',
      memoryMiB: Math.round(toNumber(props.MemoryCurrent) / 1048576),
    }
  }

  /**
   * Read host memory so the caller can see how much was freed.
   * @returns the memory summary; unavailable values stay 0.
   */
  async function readMemory() {
    const summary = { memTotalMiB: 0, memAvailableMiB: 0, swapFreeMiB: 0, gpu: '' }
    try {
      const text = await readFile('/proc/meminfo', 'utf8')
      const pick = (key) => {
        const match = text.match(new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm'))
        return match ? Math.round(Number(match[1]) / 1024) : 0
      }
      summary.memTotalMiB = pick('MemTotal')
      summary.memAvailableMiB = pick('MemAvailable')
      summary.swapFreeMiB = pick('SwapFree')
    } catch {
      // A host without procfs simply reports zeros.
    }
    if (cfg.gpuCommand !== '') {
      const gpu = await runProcess(['/bin/sh', '-c', cfg.gpuCommand], { timeoutMs: 8000, captureBytes: 8192 })
      summary.gpu = gpu.spawnError ? `gpuCommand failed: ${gpu.stderr || gpu.spawnError}` : gpu.stdout.trim()
    }
    return summary
  }

  /**
   * Poll the configured readiness URL until the service answers.
   * @param signal - caller cancellation, if any.
   * @param budgetMs - total time to keep probing.
   * @returns whether it answered, the last HTTP status, and the waited time.
   */
  async function waitForReady(signal, budgetMs) {
    if (cfg.readyUrl === '') return { ready: true, httpStatus: 0, waitedMs: 0, lastError: '' }
    // A bearer token comes from the named environment variable and is never
    // echoed: a 2xx answer proves the service really serves requests again.
    const headers = {}
    if (cfg.readyAuthorizationEnv !== '') {
      const secret = process.env[cfg.readyAuthorizationEnv]
      if (typeof secret === 'string' && secret !== '') headers.authorization = `Bearer ${secret}`
    }
    const startedAt = Date.now()
    const until = startedAt + budgetMs
    let httpStatus = 0
    let lastError = ''
    while (!signal?.aborted && Date.now() < until) {
      try {
        const response = await fetch(cfg.readyUrl, { headers, signal: AbortSignal.timeout(READY_PROBE_TIMEOUT_MS) })
        httpStatus = response.status
        await response.body?.cancel?.()
        // Any non-server status means the endpoint is listening again.
        if (httpStatus > 0 && httpStatus < 500) {
          return { ready: true, httpStatus, waitedMs: Date.now() - startedAt, lastError: '' }
        }
        lastError = `HTTP ${httpStatus}`
      } catch (error) {
        lastError = String(error?.message ?? error)
      }
      await sleep(cfg.pollIntervalMs, signal)
    }
    return { ready: false, httpStatus, waitedMs: Date.now() - startedAt, lastError }
  }

  /** Arm the safety net that restores the unit when nobody does. */
  function armWatchdog() {
    if (cfg.autoResumeMs <= 0 || gate.watchdog !== null) return
    gate.watchdog = setTimeout(() => {
      gate.watchdog = null
      serialize(() => startUnit(undefined)).catch(() => {})
    }, cfg.autoResumeMs)
  }

  /** Cancel the safety net. */
  function disarmWatchdog() {
    if (gate.watchdog !== null) {
      clearTimeout(gate.watchdog)
      gate.watchdog = null
    }
  }

  /**
   * Stop the unit and confirm systemd no longer considers it running.
   * @param signal - caller cancellation, if any.
   * @returns the before/after records, the wait, and a model-facing message.
   */
  async function stopUnit(signal) {
    disarmWatchdog()
    const before = await readUnit(signal)
    if (INACTIVE_STATES.has(before.activeState)) {
      gate.suspendedSince = gate.suspendedSince || Date.now()
      armWatchdog()
      return { before, after: before, alreadyInactive: true, waitedMs: 0, message: `${cfg.service} was already ${before.activeState}; nothing was stopped.` }
    }
    const stop = await runProcess(systemctlArgs(['stop', cfg.service]), { signal, timeoutMs: cfg.stopTimeoutMs })
    if (stop.spawnError) {
      throw new Error(`${name}: cannot run ${cfg.systemctlPath} stop: ${stop.stderr || stop.spawnError}`)
    }
    let after = before
    let waitedMs = 0
    const until = Date.now() + Math.max(cfg.stopTimeoutMs, 15000)
    while (!signal?.aborted && Date.now() < until) {
      after = await readUnit(signal)
      if (INACTIVE_STATES.has(after.activeState)) break
      await sleep(cfg.pollIntervalMs, signal)
      waitedMs += cfg.pollIntervalMs
    }
    if (!INACTIVE_STATES.has(after.activeState)) {
      throw new Error(`${name}: ${cfg.service} is still ${after.activeState}/${after.subState} after ${waitedMs}ms (systemctl stop exit ${stop.code}): ${stop.stderr}`)
    }
    gate.suspendedSince = Date.now()
    armWatchdog()
    const freed = before.memoryMiB > 0 ? ` Freed about ${before.memoryMiB} MiB.` : ''
    return {
      before,
      after,
      alreadyInactive: false,
      waitedMs,
      message: `${cfg.service} is ${after.activeState} and no longer holds memory.${freed} ${PROVIDER_NOTE}`,
    }
  }

  /**
   * Start the unit and confirm systemd reports it active, then ready.
   * @param signal - caller cancellation, if any.
   * @returns the before/after records, the wait, readiness, and a message.
   */
  async function startUnit(signal) {
    disarmWatchdog()
    const before = await readUnit(signal)
    if (before.loadState === 'not-found' || before.loadState === 'masked') {
      throw new Error(`${name}: ${cfg.service} is ${before.loadState} in the ${cfg.scope} scope; check the plugin configuration.`)
    }
    if (before.activeState === 'active') {
      gate.suspendedSince = 0
      const ready = await waitForReady(signal, cfg.readyTimeoutMs)
      return { before, after: before, alreadyActive: true, waitedMs: 0, ready, message: `${cfg.service} was already active.` }
    }
    // A cold start can take minutes, so `active` is confirmed by polling
    // systemd, never by the exit code of `systemctl start` alone. Note that a
    // blocking `systemctl start` already swallows most of that time, so the
    // reported wait covers the command and the confirmation polling together.
    const restoreStartedAt = Date.now()
    const start = await runProcess(systemctlArgs(['start', cfg.service]), { signal, timeoutMs: cfg.startTimeoutMs })
    if (start.spawnError) {
      throw new Error(`${name}: cannot run ${cfg.systemctlPath} start: ${start.stderr || start.spawnError}`)
    }
    let after = before
    let pollMs = 0
    const until = Date.now() + Math.max(cfg.startTimeoutMs, 60000)
    while (!signal?.aborted && Date.now() < until) {
      after = await readUnit(signal)
      if (after.activeState === 'active') break
      if (after.activeState === 'failed' && after.jobType === '' && start.code !== 0) break
      await sleep(cfg.pollIntervalMs, signal)
      pollMs += cfg.pollIntervalMs
    }
    const waitedMs = Date.now() - restoreStartedAt
    const startMs = waitedMs - pollMs
    gate.suspendedSince = after.activeState === 'active' ? 0 : gate.suspendedSince
    if (after.activeState !== 'active') {
      const detail = [
        `ActiveState=${after.activeState}`,
        `SubState=${after.subState}`,
        after.unitResult !== '' && `Result=${after.unitResult}`,
        after.execMainStatus !== '' && `ExecMainStatus=${after.execMainStatus}`,
        after.jobType !== '' && `JobType=${after.jobType}`,
      ].filter(Boolean).join(' ')
      throw new Error(`${name}: ${cfg.service} did not become active within ${waitedMs}ms (${detail}; systemctl start exit ${start.code}${start.timedOut ? ', timed out' : ''}): ${start.stderr}`)
    }
    const ready = await waitForReady(signal, cfg.readyTimeoutMs)
    const parts = [`${cfg.service} is active/${after.subState}: systemctl start blocked ${startMs}ms, then systemd confirmed ActiveState=active after ${pollMs}ms more of polling (${waitedMs}ms in total).`]
    if (cfg.readyUrl !== '') {
      parts.push(ready.ready
        ? ` ${cfg.readyUrl} answered HTTP ${ready.httpStatus} after ${ready.waitedMs}ms.`
        : ` WARNING: ${cfg.readyUrl} still did not answer after ${ready.waitedMs}ms (${ready.lastError || 'no response'}); the unit is active but requests may still fail.`)
    }
    if (start.code !== 0 && start.stderr !== '') parts.push(` systemctl start said: ${start.stderr}`)
    return { before, after, alreadyActive: false, waitedMs, ready, message: parts.join('') }
  }

  /**
   * Build the gate bookkeeping object for a result.
   * @returns the gate record.
   */
  function gateRecord() {
    return { suspendedSinceMs: gate.suspendedSince, autoResumeMs: cfg.autoResumeMs, busy: gate.pending > 1 }
  }

  /**
   * Reject missing or mistyped model arguments.
   * @param args - received arguments object.
   * @returns the validated `strata_offline_run` arguments.
   */
  function offlineArgs(args) {
    const candidate = args ?? {}
    if (typeof candidate.command !== 'string' || candidate.command.trim() === '') {
      throw new Error('strata_offline_run requires a non-empty string parameter "command".')
    }
    if (candidate.cwd !== undefined && typeof candidate.cwd !== 'string') {
      throw new Error('strata_offline_run parameter "cwd" must be a string.')
    }
    return { command: candidate.command, cwd: candidate.cwd }
  }

  const statusTool = {
    name: 'strata_status',
    description: `Report the systemd unit this plugin guards (${cfg.service}): its systemd state and cgroup memory, host RAM, optional GPU output, and whether the gate is currently holding the unit stopped. Read-only.`,
    parameters: NO_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          unit: UNIT_SCHEMA,
          memory: MEMORY_SCHEMA,
          gate: GATE_SCHEMA,
          message: { type: 'string' },
        },
        required: ['unit', 'memory', 'gate', 'message'],
      },
      render: renderJson,
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const unit = await readUnit(exec.signal)
      const memory = await readMemory()
      const heldForMs = gate.suspendedSince > 0 ? Date.now() - gate.suspendedSince : 0
      const message = unit.active
        ? `${cfg.service} is active/${unit.subState} and holding ${unit.memoryMiB > 0 ? `${unit.memoryMiB} MiB` : 'memory'}.`
        : `${cfg.service} is ${unit.activeState}/${unit.subState}${heldForMs > 0 ? `, stopped by this plugin ${Math.round(heldForMs / 1000)}s ago` : ''}. Restart it with strata_start when the memory-heavy work is done.`
      return { unit, memory, gate: gateRecord(), message }
    },
  }

  const stopTool = {
    name: 'strata_stop',
    description: `Stop ${cfg.service} with ${cfg.scope === 'user' ? 'systemctl --user' : 'systemctl'} and wait until systemd reports it inactive, freeing the RAM/VRAM it holds. Prefer strata_offline_run for a single command; use this only when you will call strata_start yourself. ${PROVIDER_NOTE}`,
    parameters: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'One line about what needs the memory; recorded in the result.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          unit: UNIT_SCHEMA,
          gate: GATE_SCHEMA,
          alreadyInactive: { type: 'boolean' },
          waitedMs: { type: 'number' },
          message: { type: 'string' },
        },
        required: ['unit', 'gate', 'alreadyInactive', 'waitedMs', 'message'],
      },
      render: renderJson,
    },
    timeoutMs: cfg.stopTimeoutMs * 3 + 30000,
    async execute(args, exec) {
      const outcome = await serialize(() => stopUnit(exec.signal))
      const memory = await readMemory()
      const safety = cfg.autoResumeMs > 0
        ? ` A safety net restarts it after ${cfg.autoResumeMs}ms.`
        : ' No auto-restart is armed: you must call strata_start when the work is done.'
      return {
        unit: outcome.after,
        gate: gateRecord(),
        alreadyInactive: outcome.alreadyInactive,
        waitedMs: outcome.waitedMs,
        message: `${outcome.message} MemAvailable is now ${memory.memAvailableMiB} MiB.${args?.reason ? ` Reason: ${args.reason}.` : ''}${safety}`,
      }
    },
  }

  const startTool = {
    name: 'strata_start',
    description: `Start ${cfg.service} again and wait until systemd reports ActiveState=active (a cold start can take 1-3 minutes), then probe ${cfg.readyUrl === '' ? 'no readiness URL (set readyUrl to also confirm the HTTP endpoint)' : cfg.readyUrl}. This call returns only after the active state is confirmed.`,
    parameters: NO_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          unit: UNIT_SCHEMA,
          gate: GATE_SCHEMA,
          alreadyActive: { type: 'boolean' },
          waitedMs: { type: 'number' },
          ready: { type: 'boolean' },
          httpStatus: { type: 'number' },
          message: { type: 'string' },
        },
        required: ['unit', 'gate', 'alreadyActive', 'waitedMs', 'ready', 'httpStatus', 'message'],
      },
      render: renderJson,
    },
    timeoutMs: cfg.startTimeoutMs * 2 + 60000,
    async execute(_args, exec) {
      const outcome = await serialize(() => startUnit(exec.signal))
      return {
        unit: outcome.after,
        gate: gateRecord(),
        alreadyActive: outcome.alreadyActive,
        waitedMs: outcome.waitedMs,
        ready: outcome.ready.ready,
        httpStatus: outcome.ready.httpStatus,
        message: outcome.message,
      }
    },
  }

  const offlineTool = {
    name: 'strata_offline_run',
    description: `Run one shell command while ${cfg.service} is stopped, then start it again and wait until systemd reports it active — all inside this single call, so the unit cannot be left stopped. Use it for memory-heavy commands (training, big builds, encoding, other local LLMs). The command has no timeout of its own and may run as long as it needs; only cancelling this tool call ends it. If the unit cannot be stopped, the command is not run. The unit is restored on every path, including command failure and cancellation.`,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command line passed to the configured shell.' },
        cwd: { type: 'string', description: 'Working directory for the command; defaults to the plugin host process directory.' },
      },
      required: ['command'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          exitCode: { type: 'number', description: 'Command exit code; -1 when it could not be observed.' },
          signal: { type: 'string', description: 'Signal that ended the command; empty when it exited normally.' },
          timedOut: { type: 'boolean', description: 'Always false: strata_offline_run puts no timeout on the command.' },
          cancelled: { type: 'boolean', description: 'True when the caller cancelled the tool call.' },
          stdout: { type: 'string', description: 'Captured stdout, middle-truncated when huge.' },
          stderr: { type: 'string', description: 'Captured stderr, middle-truncated when huge.' },
          truncated: { type: 'boolean', description: 'True when output was truncated.' },
          strataActive: { type: 'boolean', description: 'True when the unit was confirmed active again before this call returned.' },
          strataWaitedMs: { type: 'number', description: 'Milliseconds spent waiting for the unit to become active.' },
          strataReady: { type: 'boolean', description: 'True when the readiness URL answered; true when none is configured.' },
          stoppedForMs: { type: 'number', description: 'Milliseconds the unit was stopped.' },
          message: { type: 'string', description: 'Outcome summary, including any restore problem.' },
        },
        required: ['exitCode', 'signal', 'timedOut', 'cancelled', 'stdout', 'stderr', 'truncated', 'strataActive', 'strataWaitedMs', 'strataReady', 'stoppedForMs', 'message'],
      },
      render: renderJson,
    },
    // No tool-level deadline: the command is bounded by nothing but its own
    // completion or the caller's cancellation, and the unit is restored either way.
    async execute(args, exec) {
      const parsed = offlineArgs(args)
      const outcome = await serialize(async () => {
        const stopOutcome = await stopUnit(exec.signal)
        const stoppedAt = Date.now()
        let command = null
        let restoreError = ''
        let restore = null
        try {
          command = await runProcess([cfg.shellPath, '-c', parsed.command], {
            cwd: parsed.cwd,
            signal: exec.signal,
          })
        } finally {
          // Restore on every path, including cancellation, on a fresh signal.
          try {
            restore = await startUnit(undefined)
          } catch (error) {
            restoreError = String(error?.message ?? error)
          }
        }
        return { stopOutcome, stoppedAt, command, restoreError, restore }
      })
      const restoreFailed = outcome.restoreError !== ''
      // When the restore failed, report what systemd says now rather than the
      // record from before the unit was stopped.
      let observed = outcome.restore?.after ?? outcome.stopOutcome.after
      if (restoreFailed) {
        try {
          observed = await readUnit(undefined)
        } catch {
          // Keep the last stopped record if even the probe failed.
        }
      }
      const unit = observed
      const command = outcome.command ?? {
        code: -1, signal: 'spawn-error', timedOut: false, cancelled: false,
        stdout: '', stderr: `the command did not start: ${cfg.shellPath}`, truncated: false,
      }
      const parts = [
        command.code === 0
          ? `Command exited 0 while ${cfg.service} was stopped.`
          : `Command exited ${command.code ?? -1}${command.signal !== '' ? ` (signal ${command.signal})` : ''}${command.timedOut ? ' after its timeout' : ''}${command.cancelled ? ' after cancellation' : ''}.`,
      ]
      if (outcome.restoreError !== '') {
        parts.push(` CRITICAL: ${cfg.service} was NOT restored: ${outcome.restoreError}. Start it yourself with ${cfg.scope === 'user' ? 'systemctl --user start ' : 'systemctl start '}${cfg.service}.`)
      } else {
        parts.push(`${cfg.service} restored to ${unit.activeState}/${unit.subState} after ${outcome.restore.waitedMs}ms of waiting; it was stopped for ${Date.now() - outcome.stoppedAt}ms in total.`)
      }
      if (outcome.restore !== null && !outcome.restore.ready.ready && cfg.readyUrl !== '') {
        parts.push(` ${cfg.readyUrl} had not answered yet (${outcome.restore.ready.lastError || 'no response'}).`)
      }
      return {
        exitCode: command.code ?? -1,
        signal: command.signal,
        timedOut: command.timedOut,
        cancelled: command.cancelled,
        stdout: command.stdout,
        stderr: command.stderr,
        truncated: command.truncated,
        strataActive: unit.activeState === 'active',
        strataWaitedMs: outcome.restore?.waitedMs ?? 0,
        strataReady: outcome.restore?.ready.ready ?? false,
        stoppedForMs: Date.now() - outcome.stoppedAt,
        message: parts.join(''),
      }
    },
  }

  const tools = [statusTool, stopTool, startTool, offlineTool]

  ctx.effect(() => {
    // DSH 0.4 removed the per-step `when` visibility condition from
    // `tools.register`, so the tools register for every session. The guidance
    // section below still renders only for local-model steps; see the module
    // docstring for the resulting scope.
    const unregister = tools.map(tool => ctx.tools.register(tool))
    if (cfg.announce) {
      const guidance = [
        `${cfg.service} keeps a large amount of RAM and VRAM resident and may be the model provider this session runs on.`,
        'Before memory-heavy local work, free that memory: `strata_offline_run` runs one shell command with the unit stopped and restores it before returning, so it is the safe choice when this session itself depends on the unit. `strata_status` reads the current state and memory; `strata_stop` and `strata_start` are the manual pair. Never leave the unit stopped once the work is done, and never treat a start as successful until systemd reports ActiveState=active.',
      ].join('\n')
      unregister.push(ctx.systemPrompt.section({
        name: `${name}:policy`,
        order: ctx.systemPrompt.getSectionOrder('TOOL_BASH') + 1,
        retirement: 'The Strata memory gate tools are no longer available; ignore their instructions.',
        // Outside local-model steps the section renders blank and stays out of
        // the prompt, so remote-model sessions never see the guidance.
        text: ({ modelSelection }) => (isLocalModel(modelSelection) ? guidance : ''),
      }))
    }
    return () => {
      for (const off of unregister.reverse()) off()
      disarmWatchdog()
      // Leave the machine as it was found: if this plugin stopped the unit, ask
      // systemd to start it again without blocking teardown on a cold start.
      if (gate.suspendedSince > 0) {
        gate.suspendedSince = 0
        runProcess(systemctlArgs(['start', '--no-block', cfg.service]), { timeoutMs: 10000 }).catch(() => {})
      }
    }
  })
}
