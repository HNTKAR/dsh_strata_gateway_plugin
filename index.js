/**
 * Strata memory gate using Strata's HTTP control API.
 *
 * The gate does not need systemd or a model name. It unloads the model through
 * Strata's HTTP API, runs an optional command, and loads the model again. The
 * same four tools are available regardless of the session's model provider.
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
  /** Origin of the Strata HTTP server, for example http://127.0.0.1:8080. */
  baseUrl: 'http://127.0.0.1:8080',
  /** Environment variable containing the Strata API key; empty disables auth. */
  apiKeyEnv: 'STRATA_API_KEY',
  /** Shell used by strata_offline_run. */
  shellPath: '/bin/bash',
  /** Optional command whose output is reported as GPU memory usage. */
  gpuCommand: '',
  /** Milliseconds between health checks. */
  pollIntervalMs: 1000,
  /** Maximum time to wait for an unload request and its confirmation. */
  unloadTimeoutMs: 300000,
  /** Maximum time to wait for a load request and its confirmation. */
  loadTimeoutMs: 420000,
  /** Timeout for one HTTP request that is not an unload/load operation. */
  requestTimeoutMs: 15000,
  /** Safety net that loads the model again after this long; 0 disables it. */
  autoResumeMs: 0,
  /** Whether to add the short model-facing guidance section. */
  announce: true,
}

/** Numeric configuration fields with their bounds. */
const NUMBER_FIELDS = {
  pollIntervalMs: [200, 60000],
  unloadTimeoutMs: [1000, 3600000],
  loadTimeoutMs: [1000, 3600000],
  requestTimeoutMs: [1000, 60000],
  autoResumeMs: [0, 86400000],
}

/** Byte cap per captured output stream. */
const CAPTURE_LIMIT_BYTES = 262144
/** Model-facing characters kept from one captured stream. */
const CAPTURE_RENDER_CHARS = 20000

/** Strata server state returned by strata_status and the other tools. */
const SERVER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    baseUrl: { type: 'string', description: 'Origin of the Strata HTTP server.' },
    reachable: { type: 'boolean', description: 'Whether the HTTP server answered.' },
    loaded: { type: 'boolean', description: 'Whether Strata reports that the model is loaded.' },
    httpStatus: { type: 'number', description: 'HTTP status of the last health probe.' },
    error: { type: 'string', description: 'Probe or HTTP error, without credentials.' },
    model: { type: 'string', description: 'Model name reported by /health, if available.' },
    maxContext: { type: 'number', description: 'Context capacity reported by /health, if available.' },
  },
  required: ['baseUrl', 'reachable', 'loaded', 'httpStatus', 'error', 'model', 'maxContext'],
}

/** Host memory summary. */
const MEMORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    memTotalMiB: { type: 'number', description: 'MemTotal in MiB; 0 when /proc/meminfo is unavailable.' },
    memAvailableMiB: { type: 'number', description: 'MemAvailable in MiB; 0 when /proc/meminfo is unavailable.' },
    swapFreeMiB: { type: 'number', description: 'SwapFree in MiB; 0 when /proc/meminfo is unavailable.' },
    gpu: { type: 'string', description: 'Output of the configured gpuCommand; empty when not configured or unavailable.' },
  },
  required: ['memTotalMiB', 'memAvailableMiB', 'swapFreeMiB', 'gpu'],
}

/** Gate bookkeeping reported with every result. */
const GATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    suspendedSinceMs: { type: 'number', description: 'Epoch ms when this plugin unloaded the model; 0 when it is not holding the model unloaded.' },
    autoResumeMs: { type: 'number', description: 'Configured safety-net delay; 0 means disabled.' },
    busy: { type: 'boolean', description: 'True while another gate operation is already running.' },
  },
  required: ['suspendedSinceMs', 'autoResumeMs', 'busy'],
}

/** Parameters for a tool that takes none. */
const NO_PARAMETERS = { type: 'object', properties: {} }

/** Project one canonical value to model-facing JSON. */
function renderJson(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value) }]
}

/** Sleep without keeping the process alive after the caller is gone. */
function sleep(ms, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Resolve and validate configuration, accepting the old names as aliases. */
function resolveConfig(config) {
  const source = config ?? {}
  const merged = { ...DEFAULTS, ...source }

  // Make an existing profile's old readyUrl/apiKey settings usable without
  // retaining any systemd dependency. New configurations should use baseUrl
  // and apiKeyEnv directly.
  if (source.baseUrl === undefined && typeof source.readyUrl === 'string' && source.readyUrl !== '') {
    try {
      merged.baseUrl = new URL(source.readyUrl).origin
    } catch {
      // The validation below reports the invalid baseUrl.
    }
  }
  if (source.apiKeyEnv === undefined && typeof source.readyAuthorizationEnv === 'string') {
    merged.apiKeyEnv = source.readyAuthorizationEnv
  }
  if (source.unloadTimeoutMs === undefined && source.stopTimeoutMs !== undefined) {
    merged.unloadTimeoutMs = source.stopTimeoutMs
  }
  if (source.loadTimeoutMs === undefined && source.startTimeoutMs !== undefined) {
    merged.loadTimeoutMs = source.startTimeoutMs
  }

  for (const key of ['baseUrl', 'apiKeyEnv', 'shellPath', 'gpuCommand']) {
    if (typeof merged[key] !== 'string') throw new Error(`${name}: config ${key} must be a string`)
  }
  if (merged.shellPath.trim() === '') throw new Error(`${name}: config shellPath must not be empty`)

  let parsed
  try {
    parsed = new URL(merged.baseUrl)
  } catch {
    throw new Error(`${name}: config baseUrl must be a valid HTTP origin`)
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username !== '' || parsed.password !== '' ||
      parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`${name}: config baseUrl must be an HTTP origin without a path, query, or credentials`)
  }
  merged.baseUrl = merged.baseUrl.replace(/\/+$/, '')

  for (const [key, [min, max]] of Object.entries(NUMBER_FIELDS)) {
    const value = merged[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      throw new Error(`${name}: config ${key} must be between ${min} and ${max}`)
    }
  }
  return merged
}

export function apply(ctx, config) {
  const cfg = resolveConfig(config)

  /** State owned by this plugin instance. */
  const gate = { suspendedSince: 0, watchdog: null, pending: 0 }

  /** Run one gate operation at a time. */
  function serialize(task) {
    gate.pending += 1
    const result = queue.then(task, task)
    queue = result.then(() => undefined, () => undefined)
    result.then(() => { gate.pending -= 1 }, () => { gate.pending -= 1 })
    return result
  }
  let queue = Promise.resolve()

  /** Spawn a command and collect bounded stdout/stderr. */
  function runProcess(argv, options = {}) {
    const limit = options.captureBytes ?? CAPTURE_LIMIT_BYTES
    return new Promise(resolve => {
      const controller = new AbortController()
      let timedOut = false
      const deadline = options.timeoutMs === undefined ? null : setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`command timed out after ${options.timeoutMs}ms`))
      }, options.timeoutMs)
      const forward = () => controller.abort(options.signal?.reason)
      if (options.signal?.aborted) forward()
      else options.signal?.addEventListener('abort', forward, { once: true })

      let child
      const chunks = { stdout: [], stderr: [] }
      let totalBytes = 0
      let settled = false
      const finish = (code, signalName) => {
        if (settled) return
        settled = true
        if (deadline !== null) clearTimeout(deadline)
        options.signal?.removeEventListener('abort', forward)
        const render = (items) => {
          const text = items.join('')
          if (text.length <= CAPTURE_RENDER_CHARS) return { text, truncated: totalBytes > limit }
          const half = Math.floor(CAPTURE_RENDER_CHARS / 2)
          return { text: `${text.slice(0, half)}\n...[middle truncated]...\n${text.slice(-half)}`, truncated: true }
        }
        resolve({
          code,
          signal: signalName ?? '',
          timedOut,
          cancelled: Boolean(options.signal?.aborted),
          stdout: render(chunks.stdout),
          stderr: render(chunks.stderr),
          truncated: totalBytes > limit,
        })
      }
      try {
        child = spawn(argv[0], argv.slice(1), {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          signal: controller.signal,
        })
      } catch (error) {
        finish(null, 'spawn-error')
        return
      }
      for (const [stream, key] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) {
        stream.on('data', chunk => {
          totalBytes += chunk.length
          if (totalBytes <= limit) chunks[key].push(chunk)
        })
      }
      child.on('error', () => finish(null, options.signal?.aborted ? 'abort' : timedOut ? 'timeout' : 'spawn-error'))
      child.on('close', (code, signalName) => finish(code, signalName))
    })
  }

  /** Read host memory and optional GPU output without using systemctl. */
  async function readMemory() {
    const summary = { memTotalMiB: 0, memAvailableMiB: 0, swapFreeMiB: 0, gpu: '' }
    try {
      const text = await readFile('/proc/meminfo', 'utf8')
      const pick = key => {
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
      summary.gpu = gpu.code === 0 ? gpu.stdout.text.trim() : `gpuCommand failed: ${gpu.stderr.text || 'exit ' + gpu.code}`
    }
    return summary
  }

  /** Resolve the key through DSH credentials first, then the host environment. */
  async function resolveApiKey() {
    if (cfg.apiKeyEnv === '') return ''
    const credentials = typeof ctx.get === 'function' ? ctx.get('credentials') : ctx.credentials
    if (credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(cfg.apiKeyEnv)
        const value = resolved !== undefined && typeof resolved.value === 'string' ? resolved.value : ''
        if (value !== '') return value
      } catch {
        // Fall back to the host environment when the optional store cannot resolve it.
      }
    }
    const value = process.env[cfg.apiKeyEnv]
    return typeof value === 'string' ? value : ''
  }

  /** Build authentication headers without ever logging the key. */
  async function authHeaders() {
    const headers = { accept: 'application/json' }
    const key = await resolveApiKey()
    if (key !== '') headers.authorization = `Bearer ${key}`
    return headers
  }

  /** Make one HTTP request with caller cancellation and a bounded timeout. */
  async function apiRequest(path, { method = 'GET', body, signal, timeoutMs = cfg.requestTimeoutMs } = {}) {
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('request timeout'))
    }, timeoutMs)
    const forward = () => controller.abort(signal?.reason)
    if (signal?.aborted) forward()
    else signal?.addEventListener('abort', forward, { once: true })
    try {
      const response = await fetch(`${cfg.baseUrl}${path}`, {
        method,
        headers: {
          ...await authHeaders(),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      })
      const text = await response.text()
      let data = null
      if (text !== '') {
        try { data = JSON.parse(text) } catch { /* Non-JSON error response. */ }
      }
      return { status: response.status, data, text, path }
    } catch (error) {
      if (timedOut) throw new Error(`${name}: ${method} ${path} timed out after ${timeoutMs}ms`)
      throw error
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
    }
  }

  /** Extract a safe, bounded error message from an API response. */
  function responseError(result, action) {
    const data = result.data
    const detail = data?.error?.message ?? (typeof data?.error === 'string' ? data.error : '') ??
      (typeof data?.message === 'string' ? data.message : '')
    const fallback = result.text.trim()
    const suffix = detail || fallback ? `: ${String(detail || fallback).slice(0, 500)}` : ''
    return `${name}: ${action} ${result.path ?? ''} failed with HTTP ${result.status}${suffix}`
  }

  /** Read /health without throwing; status remains available when the server is down. */
  async function readServer(signal) {
    try {
      const result = await apiRequest('/health', { signal })
      const health = result.data && typeof result.data === 'object' && !Array.isArray(result.data) ? result.data : {}
      const loaded = typeof health.loaded === 'boolean' ? health.loaded : false
      const valid = result.status === 200 && typeof health.loaded === 'boolean'
      return {
        baseUrl: cfg.baseUrl,
        reachable: result.status < 500,
        loaded,
        httpStatus: result.status,
        error: valid ? '' : result.status === 200 ? 'invalid /health response' : responseError(result, 'health probe'),
        model: typeof health.model === 'string' ? health.model : '',
        maxContext: Number.isFinite(health.max_context) ? health.max_context : 0,
      }
    } catch (error) {
      return {
        baseUrl: cfg.baseUrl,
        reachable: false,
        loaded: false,
        httpStatus: 0,
        error: String(error?.message ?? error),
        model: '',
        maxContext: 0,
      }
    }
  }

  /** Poll /health until the requested loaded state is confirmed. */
  async function waitForServerState(signal, loadedWanted, budgetMs) {
    const startedAt = Date.now()
    let server = await readServer(signal)
    while (!signal?.aborted && Date.now() - startedAt < budgetMs) {
      if (server.reachable && server.httpStatus === 200 && server.error === '' && server.loaded === loadedWanted) {
        return { server, waitedMs: Date.now() - startedAt }
      }
      await sleep(cfg.pollIntervalMs, signal)
      server = await readServer(signal)
    }
    return { server, waitedMs: Date.now() - startedAt }
  }

  /** Call the model-independent unload/load endpoints, with v1 aliases as fallback. */
  async function controlRequest(action, signal) {
    const paths = action === 'unload'
      ? ['/unload?wait=1', '/v1/unload?wait=1']
      : ['/load', '/v1/load']
    const timeoutMs = action === 'unload' ? cfg.unloadTimeoutMs : cfg.loadTimeoutMs
    let result
    for (const path of paths) {
      result = await apiRequest(path, { method: 'POST', body: {}, signal, timeoutMs })
      if (result.status !== 404 && result.status !== 405) return result
    }
    return result
  }

  /** Arm the safety net that loads the model again when nobody does. */
  function armWatchdog() {
    if (cfg.autoResumeMs <= 0 || gate.watchdog !== null) return
    gate.watchdog = setTimeout(() => {
      gate.watchdog = null
      serialize(() => loadModel(undefined)).catch(() => {})
    }, cfg.autoResumeMs)
  }

  /** Cancel the safety net. */
  function disarmWatchdog() {
    if (gate.watchdog !== null) {
      clearTimeout(gate.watchdog)
      gate.watchdog = null
    }
  }

  /** Unload through HTTP and confirm /health reports loaded=false. */
  async function unloadModel(signal) {
    disarmWatchdog()
    const before = await readServer(signal)
    if (!before.reachable || before.httpStatus !== 200 || before.error !== '') {
      throw new Error(`${name}: cannot unload Strata: ${before.error || `HTTP ${before.httpStatus}`}`)
    }
    if (!before.loaded) {
      gate.suspendedSince = gate.suspendedSince || Date.now()
      armWatchdog()
      return { before, after: before, alreadyUnloaded: true, waitedMs: 0, message: 'Strata is already unloaded.' }
    }

    let result
    try {
      result = await controlRequest('unload', signal)
    } catch (error) {
      // The request may have reached Strata before the connection failed.
      gate.suspendedSince = gate.suspendedSince || Date.now()
      armWatchdog()
      throw error
    }
    if (result.status === 409 || result.data?.status === 'busy') {
      throw new Error(`${name}: Strata is busy; try again after the active request finishes`)
    }
    if (result.data?.status === 'unsupported' || result.status === 404 || result.status === 405) {
      throw new Error(`${name}: this Strata server does not support /unload`)
    }
    if (result.status !== 200) throw new Error(responseError(result, 'unload'))
    gate.suspendedSince = gate.suspendedSince || Date.now()
    armWatchdog()

    const wait = await waitForServerState(signal, false, cfg.unloadTimeoutMs)
    if (!wait.server.reachable || wait.server.httpStatus !== 200 || wait.server.error !== '' || wait.server.loaded) {
      throw new Error(`${name}: Strata did not confirm unloaded: ${wait.server.error || `loaded=${wait.server.loaded}`}`)
    }
    gate.suspendedSince = gate.suspendedSince || Date.now()
    armWatchdog()
    return {
      before,
      after: wait.server,
      alreadyUnloaded: false,
      waitedMs: wait.waitedMs,
      message: 'Strata model unloaded; the engine no longer holds its RAM/VRAM.',
    }
  }

  /** Load through HTTP and confirm /health reports loaded=true. */
  async function loadModel(signal) {
    disarmWatchdog()
    const before = await readServer(signal)
    if (before.reachable && before.httpStatus === 200 && before.error === '' && before.loaded) {
      gate.suspendedSince = 0
      return { before, after: before, alreadyLoaded: true, waitedMs: 0, message: 'Strata is already loaded.' }
    }

    const result = await controlRequest('load', signal)
    if (result.status !== 200) throw new Error(responseError(result, 'load'))
    const wait = await waitForServerState(signal, true, cfg.loadTimeoutMs)
    if (!wait.server.reachable || wait.server.httpStatus !== 200 || wait.server.error !== '' || !wait.server.loaded) {
      throw new Error(`${name}: Strata did not confirm loaded: ${wait.server.error || `loaded=${wait.server.loaded}`}`)
    }
    gate.suspendedSince = 0
    return {
      before,
      after: wait.server,
      alreadyLoaded: false,
      waitedMs: wait.waitedMs,
      message: 'Strata model loaded again.',
    }
  }

  /** Build the gate bookkeeping object for a result. */
  function gateRecord() {
    return { suspendedSinceMs: gate.suspendedSince, autoResumeMs: cfg.autoResumeMs, busy: gate.pending > 1 }
  }

  /** Reject missing or mistyped command arguments. */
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
    description: `Report the Strata HTTP server at ${cfg.baseUrl}: loaded state, model, host RAM, optional GPU output, and whether this gate unloaded the model. Read-only; no systemctl or model name is used.`,
    parameters: NO_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: SERVER_SCHEMA,
          memory: MEMORY_SCHEMA,
          gate: GATE_SCHEMA,
          message: { type: 'string' },
        },
        required: ['server', 'memory', 'gate', 'message'],
      },
      render: renderJson,
    },
    isConcurrencySafe: () => true,
    async execute(_args, exec) {
      const server = await readServer(exec.signal)
      const memory = await readMemory()
      const heldForMs = gate.suspendedSince > 0 ? Date.now() - gate.suspendedSince : 0
      const message = !server.reachable || server.httpStatus !== 200 || server.error !== ''
        ? `Strata at ${cfg.baseUrl} is unavailable: ${server.error || `HTTP ${server.httpStatus}`}`
        : server.loaded
          ? `Strata model ${server.model || '(unknown)'} is loaded.`
          : `Strata model is unloaded${heldForMs > 0 ? ` by this gate for ${Math.round(heldForMs / 1000)}s` : ''}; call strata_start to load it again.`
      return { server, memory, gate: gateRecord(), message }
    },
  }

  const stopTool = {
    name: 'strata_stop',
    description: `Unload the Strata model through ${cfg.baseUrl}/unload and wait until /health confirms it is unloaded, freeing the RAM/VRAM held by the engine. Prefer strata_offline_run for one command; use strata_start to load it again.`,
    parameters: {
      type: 'object',
      properties: { reason: { type: 'string', description: 'One line about what needs the memory; recorded in the result.' } },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: SERVER_SCHEMA,
          gate: GATE_SCHEMA,
          alreadyUnloaded: { type: 'boolean' },
          waitedMs: { type: 'number' },
          message: { type: 'string' },
        },
        required: ['server', 'gate', 'alreadyUnloaded', 'waitedMs', 'message'],
      },
      render: renderJson,
    },
    timeoutMs: cfg.unloadTimeoutMs * 2 + 30000,
    async execute(args, exec) {
      const outcome = await serialize(() => unloadModel(exec.signal))
      const memory = await readMemory()
      const safety = cfg.autoResumeMs > 0
        ? ` A safety net loads the model again after ${cfg.autoResumeMs}ms.`
        : ' No auto-load is armed: you must call strata_start when the work is done.'
      return {
        server: outcome.after,
        gate: gateRecord(),
        alreadyUnloaded: outcome.alreadyUnloaded,
        waitedMs: outcome.waitedMs,
        message: `${outcome.message} MemAvailable is now ${memory.memAvailableMiB} MiB.${args?.reason ? ` Reason: ${args.reason}.` : ''}${safety}`,
      }
    },
  }

  const startTool = {
    name: 'strata_start',
    description: `Load the Strata model through ${cfg.baseUrl}/load and wait until /health confirms loaded=true. This works for any model served by that server; no systemd unit or model name is required.`,
    parameters: NO_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          server: SERVER_SCHEMA,
          gate: GATE_SCHEMA,
          alreadyLoaded: { type: 'boolean' },
          waitedMs: { type: 'number' },
          ready: { type: 'boolean' },
          httpStatus: { type: 'number' },
          message: { type: 'string' },
        },
        required: ['server', 'gate', 'alreadyLoaded', 'waitedMs', 'ready', 'httpStatus', 'message'],
      },
      render: renderJson,
    },
    timeoutMs: cfg.loadTimeoutMs * 2 + 60000,
    async execute(_args, exec) {
      const outcome = await serialize(() => loadModel(exec.signal))
      return {
        server: outcome.after,
        gate: gateRecord(),
        alreadyLoaded: outcome.alreadyLoaded,
        waitedMs: outcome.waitedMs,
        ready: outcome.after.reachable && outcome.after.loaded,
        httpStatus: outcome.after.httpStatus,
        message: outcome.message,
      }
    },
  }

  const offlineTool = {
    name: 'strata_offline_run',
    description: `Unload Strata through its HTTP API, run one shell command, then load Strata again and confirm /health. This works for any model and does not use systemctl. The command has no timeout of its own; cancellation still triggers the HTTP load restoration.`,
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
          stdout: { type: 'string' },
          stderr: { type: 'string' },
          truncated: { type: 'boolean' },
          strataLoaded: { type: 'boolean', description: 'True when Strata was confirmed loaded again before this call returned.' },
          strataWaitedMs: { type: 'number', description: 'Milliseconds spent confirming the model loaded again.' },
          strataReady: { type: 'boolean', description: 'True when the final health probe reports loaded=true.' },
          stoppedForMs: { type: 'number', description: 'Milliseconds the model was unloaded.' },
          message: { type: 'string' },
        },
        required: ['exitCode', 'signal', 'timedOut', 'cancelled', 'stdout', 'stderr', 'truncated', 'strataLoaded', 'strataWaitedMs', 'strataReady', 'stoppedForMs', 'message'],
      },
      render: renderJson,
    },
    // No tool-level deadline: the command is bounded only by completion or cancellation.
    async execute(args, exec) {
      const parsed = offlineArgs(args)
      const outcome = await serialize(async () => {
        const stoppedAt = Date.now()
        let stopOutcome = null
        let unloadError = ''
        let command = null
        let restoreError = ''
        let restore = null

        try {
          stopOutcome = await unloadModel(exec.signal)
        } catch (error) {
          unloadError = String(error?.message ?? error)
        }

        if (unloadError === '') {
          try {
            command = await runProcess([cfg.shellPath, '-c', parsed.command], {
              cwd: parsed.cwd,
              signal: exec.signal,
            })
          } catch (error) {
            command = {
              code: -1,
              signal: 'command-error',
              timedOut: false,
              cancelled: Boolean(exec.signal?.aborted),
              stdout: { text: '', truncated: false },
              stderr: { text: String(error?.message ?? error), truncated: false },
            }
          }
        }

        // Always attempt restoration after an unload attempt. The request may
        // have succeeded even when its confirmation or caller cancellation failed.
        try {
          restore = await loadModel(undefined)
        } catch (error) {
          restoreError = String(error?.message ?? error)
          if (gate.suspendedSince > 0) armWatchdog()
        }
        return { stoppedAt, stopOutcome, unloadError, command, restoreError, restore }
      })
      let server = outcome.restore?.after ?? outcome.stopOutcome?.after ?? await readServer(undefined)
      if (outcome.restoreError !== '' || outcome.unloadError !== '') server = await readServer(undefined)
      const command = outcome.command ?? {
        code: -1,
        signal: outcome.unloadError !== '' ? 'unload-error' : 'not-run',
        timedOut: false,
        cancelled: Boolean(exec.signal?.aborted),
        stdout: { text: '', truncated: false },
        stderr: {
          text: outcome.unloadError !== '' ? `Command not run: ${outcome.unloadError}` : `the command did not start: ${cfg.shellPath}`,
          truncated: false,
        },
      }
      const parts = []
      if (outcome.unloadError !== '') {
        parts.push(`ERROR: Strata unload was not confirmed: ${outcome.unloadError}. Command was not run.`)
      } else {
        parts.push(command.code === 0
          ? 'Command exited 0 while Strata was unloaded.'
          : `Command exited ${command.code ?? -1}${command.signal !== '' ? ` (signal ${command.signal})` : ''}${command.timedOut ? ' after its timeout' : ''}${command.cancelled ? ' after cancellation' : ''}.`)
      }
      if (outcome.restoreError !== '') {
        parts.push(` CRITICAL: Strata was NOT loaded again: ${outcome.restoreError}. Correct the HTTP/API-key setting and call strata_start.`)
      } else if (outcome.restore !== null) {
        parts.push(outcome.restore.alreadyLoaded
          ? 'Strata was already loaded; no reload was needed.'
          : `Strata loaded again after ${outcome.restore.waitedMs}ms of confirmation; it was unloaded for ${Date.now() - outcome.stoppedAt}ms in total.`)
      }
      return {
        exitCode: command.code ?? -1,
        signal: command.signal,
        timedOut: false,
        cancelled: command.cancelled || Boolean(exec.signal?.aborted),
        stdout: command.stdout.text,
        stderr: command.stderr.text,
        truncated: command.truncated || command.stdout.truncated || command.stderr.truncated,
        strataLoaded: server.reachable && server.loaded && server.error === '',
        strataWaitedMs: outcome.restore?.waitedMs ?? 0,
        strataReady: server.reachable && server.loaded && server.error === '',
        stoppedForMs: Date.now() - outcome.stoppedAt,
        message: parts.join(' '),
      }
    },
  }

  const tools = [statusTool, stopTool, startTool, offlineTool]

  ctx.effect(() => {
    // No provider/model gating: every session can use the HTTP-based gate.
    const unregister = tools.map(tool => ctx.tools.register(tool))
    if (cfg.announce) {
      const guidance = [
        'Strata keeps a large amount of RAM and VRAM resident. For memory-heavy local work, use `strata_offline_run`: it unloads Strata through its HTTP API, runs the command, and loads any model again before returning.',
        '`strata_status` is read-only; `strata_stop` and `strata_start` are the manual unload/load pair. No systemctl or model name is required. If this session itself uses Strata, its inference is interrupted while the model is unloaded.',
      ].join('\n')
      unregister.push(ctx.systemPrompt.section({
        name: `${name}:policy`,
        order: ctx.systemPrompt.getSectionOrder('TOOL_BASH') + 1,
        retirement: 'The Strata memory gate tools are no longer available; ignore their instructions.',
        text: () => guidance,
      }))
    }
    return () => {
      for (const off of unregister.reverse()) off()
      disarmWatchdog()
      if (gate.suspendedSince > 0) {
        gate.suspendedSince = 0
        void loadModel(undefined).catch(() => {})
      }
    }
  })
}
