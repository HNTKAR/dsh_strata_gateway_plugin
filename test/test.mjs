/**
 * Offline checks for the HTTP-based Strata memory gate.
 * Run: node test/test.mjs
 */

import { createServer } from 'node:http'
import { apply } from '../index.js'

/** Minimal validator for the JSON Schema subset used by the gate. */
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
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected finite number`)
    return
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`)
    return
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') errors.push(`${path}: expected boolean`)
}

/** Start a model-independent fake Strata HTTP server. */
async function startFakeStrata() {
  const state = {
    loaded: true,
    currentKey: 'test-key',
    failLoad: false,
    busy: false,
    loadDelayMs: 0,
    loadTimer: null,
    healthMode: 'valid',
    requests: [],
  }
  const server = createServer((req, res) => {
    req.resume()
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    state.requests.push({ method: req.method, path: `${url.pathname}${url.search}`, auth: req.headers.authorization ?? '' })
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    const authorized = req.headers.authorization === `Bearer ${state.currentKey}`

    if (req.method === 'GET' && url.pathname === '/health') {
      if (state.healthMode === 'invalid' || (state.healthMode === 'invalidAfterUnload' && !state.loaded)) {
        send(200, {})
        return
      }
      if (state.healthMode === 'failAfterUnload' && !state.loaded) {
        send(500, { error: { message: 'fake health failed' } })
        return
      }
      send(200, { status: 'ok', loaded: state.loaded, model: 'fake-model', max_context: 1048576 })
      return
    }
    if (req.method === 'POST' && ['/unload', '/v1/unload'].includes(url.pathname)) {
      if (!authorized) {
        send(401, { error: { message: 'missing or wrong API key' } })
        return
      }
      if (state.busy) {
        send(409, { status: 'busy' })
        return
      }
      if (state.loadTimer !== null) {
        clearTimeout(state.loadTimer)
        state.loadTimer = null
      }
      state.loaded = false
      send(200, { status: 'unloaded' })
      return
    }
    if (req.method === 'POST' && ['/load', '/v1/load'].includes(url.pathname)) {
      if (!authorized) {
        send(401, { error: { message: 'missing or wrong API key' } })
        return
      }
      if (state.failLoad) {
        send(503, { error: { message: 'fake load failed' } })
        return
      }
      if (state.loadDelayMs > 0) {
        if (state.loadTimer !== null) clearTimeout(state.loadTimer)
        state.loadTimer = setTimeout(() => {
          state.loaded = true
          state.loadTimer = null
        }, state.loadDelayMs)
        // Simulate a server that acknowledges before the health probe is ready.
        send(200, { status: 'loaded' })
      } else {
        state.loaded = true
        send(200, { status: 'loaded' })
      }
      return
    }
    send(404, { error: { message: 'not found' } })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return { server, state, baseUrl: `http://127.0.0.1:${server.address().port}` }
}

/** Build one gate instance with a fake DSH context. */
function makeGate(config, credentials) {
  const tools = {}
  const sections = []
  const disposers = []
  const registrations = {}
  const ctx = {
    ...(credentials === undefined ? {} : { credentials }),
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

let failures = 0
function check(label, condition, detail = '') {
  const mark = condition ? 'PASS' : 'FAIL'
  if (!condition) failures += 1
  console.log(`${mark}  ${label}${detail === '' ? '' : ` — ${detail}`}`)
}

function checkValue(tool, value, label) {
  const errors = []
  validate(tool.output.schema, value, 'value', errors)
  check(`${label}: output matches its declared schema`, errors.length === 0, errors.join('; '))
  const rendered = tool.output.render({}, value)
  check(`${label}: render yields JSON text`, Array.isArray(rendered) && typeof rendered[0]?.text === 'string')
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function main() {
  const fake = await startFakeStrata()
  process.env.TEST_STRATA_KEY = 'test-key'
  const baseConfig = {
    baseUrl: fake.baseUrl,
    apiKeyEnv: 'TEST_STRATA_KEY',
    pollIntervalMs: 200,
    unloadTimeoutMs: 3000,
    loadTimeoutMs: 3000,
    requestTimeoutMs: 1000,
    autoResumeMs: 0,
  }
  const reset = () => {
    if (fake.state.loadTimer !== null) clearTimeout(fake.state.loadTimer)
    fake.state.loaded = true
    fake.state.currentKey = 'test-key'
    fake.state.failLoad = false
    fake.state.busy = false
    fake.state.loadDelayMs = 0
    fake.state.loadTimer = null
    fake.state.healthMode = 'valid'
    fake.state.requests.length = 0
  }

  try {
    // 1. Read-only status and guidance work for every model/provider.
    reset()
    {
      const gate = makeGate(baseConfig)
      const status = await gate.call('strata_status')
      checkValue(gate.tools.strata_status, status, 'status')
      check('status: HTTP server is reachable and loaded', status.server.reachable && status.server.loaded, JSON.stringify(status.server))
      check('status: model is reported without a model argument', status.server.model === 'fake-model', status.server.model)
      check('status: host memory read', status.memory.memTotalMiB > 0, `memTotalMiB=${status.memory.memTotalMiB}`)
      check('status: four tools registered', Object.keys(gate.tools).length === 4, Object.keys(gate.tools).join(','))
      const section = gate.sections[0]
      check('guidance: arbitrary provider is supported', section.text({ modelSelection: { provider: 'other', model: 'm' } }).includes('strata_offline_run'))
      check('guidance: no model selection is supported', section.text({}).includes('strata_offline_run'))
      check('registration: no model-provider visibility condition', Object.values(gate.registrations).every(options => options.when === undefined))
      gate.dispose()
    }

    // 2. offline_run unloads, runs, and confirms a delayed HTTP load.
    reset()
    fake.state.loadDelayMs = 400
    {
      const gate = makeGate(baseConfig)
      const result = await gate.call('strata_offline_run', { command: 'echo offline-ok' })
      checkValue(gate.tools.strata_offline_run, result, 'offline_run')
      check('offline_run: command exited 0', result.exitCode === 0, result.message)
      check('offline_run: output captured', result.stdout.includes('offline-ok'), result.stdout)
      check('offline_run: model loaded again', result.strataLoaded && result.strataReady && fake.state.loaded, result.message)
      check('offline_run: health confirmation waited', result.strataWaitedMs >= 300, `waitedMs=${result.strataWaitedMs}`)
      check('offline_run: HTTP unload/load used', fake.state.requests.some(r => r.path.startsWith('/unload')) && fake.state.requests.some(r => r.path.startsWith('/load')))
      check('offline_run: API key is not exposed', !JSON.stringify(result).includes('test-key'))
      gate.dispose()
    }

    // 3. A failing command still restores the model.
    reset()
    {
      const gate = makeGate(baseConfig)
      const result = await gate.call('strata_offline_run', { command: 'echo out; echo err >&2; exit 7' })
      check('failing command: exit code surfaced', result.exitCode === 7, result.message)
      check('failing command: stdout/stderr captured', result.stdout.includes('out') && result.stderr.includes('err'))
      check('failing command: model restored', result.strataLoaded && fake.state.loaded, result.message)
      gate.dispose()
    }

    // 4. Cancellation kills the command and still restores through HTTP.
    reset()
    {
      const gate = makeGate(baseConfig)
      const controller = new AbortController()
      setTimeout(() => controller.abort(new Error('user cancelled')), 300)
      const result = await gate.call('strata_offline_run', { command: 'sleep 30' }, { signal: controller.signal })
      check('cancel: command ended by cancellation', result.cancelled === true && result.exitCode !== 0, result.message)
      check('cancel: abort is not misreported as spawn failure', result.signal === 'abort', result.signal)
      check('cancel: model restored anyway', result.strataLoaded && fake.state.loaded, result.message)
      checkValue(gate.tools.strata_offline_run, result, 'offline_run(cancelled)')
      gate.dispose()
    }

    // 5. A failed HTTP load is reported instead of hanging.
    reset()
    fake.state.failLoad = true
    {
      const gate = makeGate(baseConfig)
      const result = await gate.call('strata_offline_run', { command: 'echo ran' })
      check('failed load: command still ran', result.exitCode === 0 && result.stdout.includes('ran'), result.message)
      check('failed load: CRITICAL restore message', result.message.includes('CRITICAL'), result.message)
      check('failed load: strataLoaded is false', result.strataLoaded === false && !fake.state.loaded)
      checkValue(gate.tools.strata_offline_run, result, 'offline_run(failed load)')
      fake.state.failLoad = false
      const restored = await gate.call('strata_start')
      check('failed load: manual HTTP start recovers', restored.ready && fake.state.loaded, restored.message)
      gate.dispose()
    }

    // 6. Manual stop/start pair uses only HTTP.
    reset()
    {
      const gate = makeGate(baseConfig)
      const stopped = await gate.call('strata_stop', { reason: 'training run' })
      checkValue(gate.tools.strata_stop, stopped, 'strata_stop')
      check('stop: model unloaded', !stopped.server.loaded && !fake.state.loaded, stopped.message)
      check('stop: records suspension', stopped.gate.suspendedSinceMs > 0)
      check('stop: warns about no auto-load', stopped.message.includes('No auto-load'), stopped.message)
      const status = await gate.call('strata_status')
      check('stop: status reports held model', !status.server.loaded && status.gate.suspendedSinceMs > 0)
      const started = await gate.call('strata_start')
      checkValue(gate.tools.strata_start, started, 'strata_start')
      check('start: model loaded and ready', started.server.loaded && started.ready && fake.state.loaded, started.message)
      check('start: suspension cleared', started.gate.suspendedSinceMs === 0)
      gate.dispose()
    }

    // 6a. If unload confirmation fails, offline_run still attempts restoration.
    reset()
    fake.state.healthMode = 'failAfterUnload'
    {
      const gate = makeGate(baseConfig)
      const result = await gate.call('strata_offline_run', { command: 'echo should-not-run' })
      check('ambiguous unload: command is not run', result.exitCode === -1 && !result.stdout.includes('should-not-run'), result.message)
      check('ambiguous unload: restoration is attempted', fake.state.requests.some(r => r.path.startsWith('/load')), JSON.stringify(fake.state.requests))
      check('ambiguous unload: model is restored', result.strataLoaded && fake.state.loaded, result.message)
      check('ambiguous unload: confirmation error is reported', result.message.includes('unload was not confirmed'), result.message)
      checkValue(gate.tools.strata_offline_run, result, 'offline_run(ambiguous unload)')
      gate.dispose()
    }

    // 6b. An invalid 200 health payload never confirms an unloaded state.
    reset()
    fake.state.healthMode = 'invalidAfterUnload'
    {
      const gate = makeGate(baseConfig)
      let message = ''
      try {
        await gate.call('strata_stop')
      } catch (error) {
        message = String(error?.message ?? error)
      }
      check('invalid health: stop is not reported as successful', message.includes('did not confirm unloaded') || message.includes('invalid /health'), message)
      fake.state.healthMode = 'valid'
      const started = await gate.call('strata_start')
      check('invalid health: manual recovery works', started.ready && fake.state.loaded, started.message)
      gate.dispose()
    }

    // 7. The safety net loads the model again through HTTP.
    reset()
    {
      const gate = makeGate({ ...baseConfig, autoResumeMs: 300 })
      await gate.call('strata_stop')
      check('watchdog: still unloaded right away', !fake.state.loaded)
      await wait(1200)
      check('watchdog: restored by itself', fake.state.loaded)
      gate.dispose()
    }

    // 8. Disposing the plugin restores a model it unloaded.
    reset()
    {
      const gate = makeGate(baseConfig)
      await gate.call('strata_stop')
      check('dispose: stopped first', !fake.state.loaded)
      gate.dispose()
      await wait(800)
      check('dispose: HTTP restore requested', fake.state.loaded)
    }

    // 9. A busy server refuses before the command runs.
    reset()
    fake.state.busy = true
    {
      const gate = makeGate(baseConfig)
      const result = await gate.call('strata_offline_run', { command: 'echo should-not-run' })
      check('busy: friendly busy message is surfaced', result.message.includes('busy') && !result.message.includes('{"status"'), result.message)
      check('busy: command is not run', result.exitCode === -1 && !result.stdout.includes('should-not-run'), result.message)
      check('busy: model remains loaded', fake.state.loaded)
      fake.state.busy = false
      gate.dispose()
    }

    // 10. DSH's credential store can supply the key when the environment is absent.
    reset()
    {
      delete process.env.TEST_STRATA_KEY
      const gate = makeGate(baseConfig, {
        resolve: async ref => ref === 'TEST_STRATA_KEY' ? { value: 'test-key' } : undefined,
      })
      const stopped = await gate.call('strata_stop')
      check('credentials: store key unloads without env', !stopped.server.loaded && !fake.state.loaded, stopped.message)
      const started = await gate.call('strata_start')
      check('credentials: store key reloads', started.ready && fake.state.loaded, started.message)
      check('credentials: key is not exposed', !JSON.stringify(started).includes('test-key'))
      gate.dispose()
      process.env.TEST_STRATA_KEY = 'test-key'
    }

    // 11. Credential rotation is re-resolved for the next operation.
    reset()
    {
      delete process.env.TEST_STRATA_KEY
      const gate = makeGate(baseConfig, {
        resolve: async () => ({ value: fake.state.currentKey }),
      })
      await gate.call('strata_stop')
      await gate.call('strata_start')
      fake.state.currentKey = 'rotated-key'
      const stopped = await gate.call('strata_stop')
      check('rotation: next operation uses rotated key', !stopped.server.loaded && !fake.state.loaded, stopped.message)
      const started = await gate.call('strata_start')
      check('rotation: reload uses rotated key', started.ready && fake.state.loaded, started.message)
      check('rotation: keys are not exposed', !JSON.stringify({ stopped, started }).includes('rotated-key'))
      gate.dispose()
      process.env.TEST_STRATA_KEY = 'test-key'
    }

    // 12. An unavailable server still produces a read-only status result.
    {
      const gate = makeGate({ ...baseConfig, baseUrl: 'http://127.0.0.1:1' })
      const status = await gate.call('strata_status')
      check('missing server: status answers', !status.server.reachable && status.server.httpStatus === 0, JSON.stringify(status.server))
      gate.dispose()
    }

    // 13. Authentication failures are clear and do not disclose the key.
    reset()
    {
      const gate = makeGate({ ...baseConfig, apiKeyEnv: 'TEST_MISSING_KEY' })
      let message = ''
      try {
        await gate.call('strata_stop')
      } catch (error) {
        message = String(error?.message ?? error)
      }
      check('auth: HTTP 401 is surfaced', message.includes('401'), message)
      check('auth: key is not disclosed', !message.includes('test-key'), message)
      gate.dispose()
    }
  } finally {
    fake.server.closeAllConnections?.()
    await new Promise(resolve => fake.server.close(resolve))
    delete process.env.TEST_STRATA_KEY
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exitCode = failures === 0 ? 0 : 1
}

main().catch(error => {
  console.error('harness error:', error)
  process.exitCode = 1
})
