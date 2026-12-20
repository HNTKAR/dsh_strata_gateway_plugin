/**
 * Offline check of the Strata memory gate against a fake systemctl.
 * Run: node test.mjs
 */

import { writeFile, readFile, rm } from 'node:fs/promises'
import { apply } from '../index.js'

const STATE = new URL('./fake-state', import.meta.url).pathname
const FAKE = new URL('./fake-systemctl.sh', import.meta.url).pathname

for (const key of ['FAKE_STATE']) process.env[key] = STATE

/** Minimal validator for the raw JSON Schema subset the gate declares. */
function validate(schema, value, path, errors) {
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      errors.push(`${path}: expected object`)
      return
    }
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) errors.push(`${path}.${key}: missing`)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(schema.properties, key)) errors.push(`${path}.${key}: unexpected`)
      }
    }
    for (const [key, child] of Object.entries(schema.properties)) {
      if (Object.hasOwn(value, key)) validate(child, value[key], `${path}.${key}`, errors)
    }
    return
  }
  if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected finite number, got ${JSON.stringify(value)}`)
    return
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string, got ${JSON.stringify(value)}`)
    return
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') errors.push(`${path}: expected boolean, got ${JSON.stringify(value)}`)
  }
}

/** Build one gate instance with a fake context. */
function makeGate(config) {
  const tools = {}
  const sections = []
  const disposers = []
  const registrations = {}
  const ctx = {
    effect(fn) { disposers.push(fn()) },
    tools: {
      register(tool, options = {}) {
        if (typeof tool.output?.render !== 'function') throw new TypeError(`${tool.name}: bad output`)
        tools[tool.name] = tool
        registrations[tool.name] = options
        return () => { delete tools[tool.name]; delete registrations[tool.name] }
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      getSectionOrder: () => 1000,
    },
  }
  apply(ctx, config)
  return {
    tools,
    registrations,
    sections,
    async call(name, args = {}, options = {}) {
      const tool = tools[name]
      if (tool === undefined) throw new Error(`tool ${name} is not registered`)
      return tool.execute(args, {
        callId: `call-${name}`,
        name,
        arguments: args,
        signal: options.signal ?? new AbortController().signal,
      })
    },
    dispose: () => { for (const off of disposers) if (typeof off === 'function') off() },
  }
}

const baseConfig = {
  service: 'fake.service',
  scope: 'user',
  systemctlPath: FAKE,
  pollIntervalMs: 300,
  startTimeoutMs: 20000,
  stopTimeoutMs: 5000,
  readyUrl: '',
  autoResumeMs: 0,
}

let failures = 0
/** Report one check. */
function check(label, condition, detail = '') {
  const mark = condition ? 'PASS' : 'FAIL'
  if (!condition) failures += 1
  console.log(`${mark}  ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

/** Check a tool value against the tool's own declared output schema. */
function checkValue(tool, value, label) {
  const errors = []
  validate(tool.output.schema, value, 'value', errors)
  check(`${label}: output matches its declared schema`, errors.length === 0, errors.join('; '))
  const rendered = tool.output.render({}, value)
  check(`${label}: render yields JSON text`, Array.isArray(rendered) && typeof rendered[0]?.text === 'string')
}

async function setState(state) {
  await writeFile(STATE, state)
}

async function main() {
  await setState('active')

  // 1. status on a running unit
  {
    const gate = makeGate(baseConfig)
    const status = await gate.call('strata_status')
    checkValue(gate.tools.strata_status, status, 'status')
    check('status: active unit reports MiB', status.unit.active && status.unit.memoryMiB === 8089, JSON.stringify(status.unit))
    check('status: host memory read', status.memory.memTotalMiB > 0, `memTotalMiB=${status.memory.memTotalMiB}`)
    check('status: four tools registered', Object.keys(gate.tools).length === 4, Object.keys(gate.tools).join(','))
    check('prompt section announced', gate.sections.length === 1 && gate.sections[0].text({ modelSelection: { provider: 'strata', model: 'm' } }).includes('strata_offline_run'))
    gate.dispose()
  }

  // 2. offline_run keeps the unit stopped for the command and restores it
  process.env.FAKE_START_MODE = 'delayed'
  {
    const gate = makeGate(baseConfig)
    const result = await gate.call('strata_offline_run', {
      command: 'echo "state-during=$FAKE_STATE"; cat "$FAKE_STATE"; echo hi',
    })
    checkValue(gate.tools.strata_offline_run, result, 'offline_run')
    check('offline_run: command exited 0', result.exitCode === 0, result.message)
    check('offline_run: unit was inactive during the command', result.stdout.includes('inactive'), JSON.stringify(result.stdout))
    check('offline_run: unit active again at return', result.strataActive, result.message)
    check('offline_run: active state was confirmed by polling', result.strataWaitedMs >= 300, `waitedMs=${result.strataWaitedMs}`)
    check('offline_run: restore failure not reported', !result.message.includes('CRITICAL'), result.message)
    check('offline_run: final state is active', (await readFile(STATE, 'utf8')).trim() === 'active')
    gate.dispose()
  }

  // 3. a failing command still restores the unit
  {
    const gate = makeGate(baseConfig)
    const result = await gate.call('strata_offline_run', { command: 'echo out; echo err >&2; exit 7' })
    check('failing command: exit code surfaced', result.exitCode === 7, result.message)
    check('failing command: stdout and stderr captured', result.stdout.includes('out') && result.stderr.includes('err'))
    check('failing command: unit restored', result.strataActive && (await readFile(STATE, 'utf8')).trim() === 'active')
    gate.dispose()
  }

  // 4a. the command is never timed out, even if a caller asks for a timeout
  {
    const gate = makeGate(baseConfig)
    const startedAt = Date.now()
    const result = await gate.call('strata_offline_run', { command: 'sleep 2; echo done', timeout_ms: 300 })
    const elapsed = Date.now() - startedAt
    check('no timeout: long command completes', result.exitCode === 0 && result.stdout.includes('done'), result.message)
    check('no timeout: timedOut stays false', result.timedOut === false, `timedOut=${result.timedOut}`)
    check('no timeout: waited for the whole command', elapsed >= 2000, `elapsed=${elapsed}ms`)
    check('no timeout: declares no tool-call deadline', gate.tools.strata_offline_run.timeoutMs === undefined, String(gate.tools.strata_offline_run.timeoutMs))
    check('no timeout: unit restored', result.strataActive, result.message)
    gate.dispose()
  }

  // 4b. cancelling the call ends the command and still restores the unit
  {
    const gate = makeGate(baseConfig)
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error('user cancelled')), 1000)
    const startedAt = Date.now()
    const result = await gate.call('strata_offline_run', { command: 'sleep 30' }, { signal: controller.signal })
    const elapsed = Date.now() - startedAt
    check('cancel: command ended by cancellation', result.cancelled === true && result.exitCode !== 0, result.message)
    check('cancel: did not wait for the whole command', elapsed < 10000, `elapsed=${elapsed}ms`)
    check('cancel: unit restored anyway', result.strataActive && (await readFile(STATE, 'utf8')).trim() === 'active', result.message)
    checkValue(gate.tools.strata_offline_run, result, 'offline_run(cancelled)')
    gate.dispose()
  }

  // 5. a failed start is surfaced as a restore problem, not a hang
  process.env.FAKE_FAIL_START = '1'
  {
    const gate = makeGate(baseConfig)
    const startedAt = Date.now()
    const result = await gate.call('strata_offline_run', { command: 'echo ran' })
    const elapsed = Date.now() - startedAt
    check('failed start: command still ran', result.exitCode === 0 && result.stdout.includes('ran'), result.message)
    check('failed start: CRITICAL restore message', result.message.includes('CRITICAL'), result.message)
    check('failed start: strataActive false', result.strataActive === false)
    check('failed start: gave up without burning the whole budget', elapsed < 8000, `elapsed=${elapsed}ms`)
    checkValue(gate.tools.strata_offline_run, result, 'offline_run(failed start)')
    delete process.env.FAKE_FAIL_START
    gate.dispose()
  }

  // 6. manual stop / start pair
  {
    await setState('active')
    await new Promise(resolve => setTimeout(resolve, 300))
    const gate = makeGate(baseConfig)
    const stopped = await gate.call('strata_stop', { reason: 'training run' })
    checkValue(gate.tools.strata_stop, stopped, 'strata_stop')
    check('stop: unit inactive', stopped.unit.activeState === 'inactive' && !stopped.unit.active, stopped.message)
    check('stop: records the suspension', stopped.gate.suspendedSinceMs > 0)
    check('stop: warns about no auto-restart', stopped.message.includes('No auto-restart'), stopped.message)
    const status = await gate.call('strata_status')
    check('stop: status reports the held unit', !status.unit.active && status.gate.suspendedSinceMs > 0)
    const started = await gate.call('strata_start')
    checkValue(gate.tools.strata_start, started, 'strata_start')
    check('start: active confirmed', started.unit.activeState === 'active' && started.ready, started.message)
    check('start: suspension cleared', started.gate.suspendedSinceMs === 0)
    check('start: final state active', (await readFile(STATE, 'utf8')).trim() === 'active')
    gate.dispose()
  }

  // 7. the safety net restores an abandoned stop
  {
    await setState('active')
    const gate = makeGate({ ...baseConfig, autoResumeMs: 1500 })
    const stopped = await gate.call('strata_stop', {})
    check('watchdog: warns about the safety net', stopped.message.includes('safety net'), stopped.message)
    check('watchdog: still stopped right away', (await readFile(STATE, 'utf8')).trim() === 'inactive')
    await new Promise(resolve => setTimeout(resolve, 6500))
    const status = await gate.call('strata_status')
    check('watchdog: restored by itself', (await readFile(STATE, 'utf8')).trim() === 'active' && status.unit.active, status.message)
    gate.dispose()
  }

  // 8. unloading while stopped asks systemd to start it again
  process.env.FAKE_START_MODE = 'blocking'
  {
    await setState('active')
    const gate = makeGate(baseConfig)
    await gate.call('strata_stop', {})
    check('unload: stopped first', (await readFile(STATE, 'utf8')).trim() === 'inactive')
    gate.dispose()
    await new Promise(resolve => setTimeout(resolve, 4000))
    check('unload: restore requested', (await readFile(STATE, 'utf8')).trim() === 'active')
  }

  // 9. a missing unit fails clearly instead of hanging
  {
    const gate = makeGate({ ...baseConfig, service: 'missing.service' })
    const status = await gate.call('strata_status')
    check('missing unit: status still answers', status.unit.service === 'missing.service', JSON.stringify(status.unit))
    let message = ''
    try {
      await gate.call('strata_start')
    } catch (error) {
      message = String(error?.message ?? error)
    }
    check('missing unit: start fails clearly', message.includes('fake') || message.includes('ActiveState') || message.includes('not'), message)
    gate.dispose()
  }

  // 10. the gate is scoped to local-model sessions
  {
    const local = { provider: 'strata', model: 'qwen3.8-flash' }
    const remote = { provider: 'deepseek-official', model: 'deepseek-chat' }
    const gate = makeGate(baseConfig)
    const when = gate.registrations.strata_offline_run.when
    check('local gate: when condition registered', typeof when === 'function')
    check('local gate: local provider is admitted', when({ modelSelection: local }) === true)
    check('local gate: remote provider is hidden', when({ modelSelection: remote }) === false)
    check('local gate: missing selection is hidden', when({}) === false)
    check('local gate: all four tools gated', ['strata_status', 'strata_stop', 'strata_start', 'strata_offline_run']
      .every(tool => typeof gate.registrations[tool].when === 'function'))
    const section = gate.sections[0]
    check('local gate: guidance shows for local model', section.text({ modelSelection: local }).includes('strata_offline_run'))
    check('local gate: guidance blank for remote model', section.text({ modelSelection: remote }) === '')
    check('local gate: guidance blank outside steps', section.text({}) === '')
    gate.dispose()
  }

  // 11. localProviders is configurable and validated
  {
    const gate = makeGate({ ...baseConfig, localProviders: ['my-local'] })
    const when = gate.registrations.strata_start.when
    check('local gate: custom list admits its route', when({ modelSelection: { provider: 'my-local', model: 'm' } }) === true)
    check('local gate: custom list hides the default', when({ modelSelection: { provider: 'strata', model: 'm' } }) === false)
    gate.dispose()
    let message = ''
    try {
      makeGate({ ...baseConfig, localProviders: 'strata' })
    } catch (error) {
      message = String(error?.message ?? error)
    }
    check('local gate: non-array localProviders rejected', message.includes('localProviders'), message)
  }

  await rm(STATE, { force: true })
  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exitCode = failures === 0 ? 0 : 1
}

main().catch((error) => {
  console.error('harness error:', error)
  process.exitCode = 1
})
