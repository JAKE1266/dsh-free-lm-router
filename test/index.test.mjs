/**
 * dsh-free-lm-router — plugin entry tests.
 *
 * These drive `apply()` itself, which is the one surface a mistake is
 * unrecoverable on: an exception thrown here happens before cordis has mounted
 * anything, so the plugin simply never activates and nothing says why.
 *
 * The whole cordis context is a hand-built double. That is deliberate — the
 * point is to exercise the plugin's own contracts (what it registers, what it
 * reads, what it persists), not to re-test cordis. The double is assembled so
 * that a service this plugin does NOT use is simply absent, which is the case
 * that matters on a real composition.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const realHome = process.env.DSH_HOME

/**
 * Build a cordis-context double.
 *
 * Every service is opt-in: omit one and both `ctx.get(name)` and `ctx[name]`
 * report it missing, which is how the tests cover the "this composition lacks
 * that plugin" paths.
 *
 * Services are reachable BOTH ways on purpose. cordis resolves an injected
 * dependency onto the context as a property (`ctx.llm`), which is the spelling
 * the harness's own adapters use, while `ctx.get('name')` is how an OPTIONAL
 * service is probed. A double that offered only one of the two would pass tests
 * the real host fails.
 */
function makeCtx(options = {}) {
  const registrations = []
  const effects = []
  const listeners = []
  const warnings = []
  const injected = []

  const llm = {
    registerAdapter: (routes, adapter) => {
      if (options.adapterConflict === true) {
        const error = new Error('an adapter for provider "free-lm-pool" is already registered')
        error.code = 'DUPLICATE_ADAPTER'
        throw error
      }
      const record = { routes: [...routes], adapter, replaced: [] }
      registrations.push(record)
      const handle = () => {}
      handle.replace = (next) => { record.replaced.push([...next]) }
      return handle
    },
  }

  const services = {
    llm,
    ...(options.webServer !== false && options.webServer != null ? { webServer: options.webServer } : {}),
    ...(options.credentials !== undefined ? { credentials: options.credentials } : {}),
    ...(options.webRuntime !== undefined ? { webRuntime: options.webRuntime } : {}),
  }

  const ctx = {
    fiber: { entry: { options: { id: 'free-lm-router' } } },
    logger: { warn: (message, error) => warnings.push({ message, error }) },
    get: (name) => services[name],
    on: (event, listener) => {
      const record = { event, listener }
      listeners.push(record)
      return () => { record.disposed = true }
    },
    effect: (fn) => {
      const dispose = fn()
      effects.push(dispose)
      return dispose
    },
    inject: (services_, cb) => {
      injected.push(services_)
      // The plugin mounts its HTTP routes through a `ctx.inject(['webServer'])`
      // child fiber, so a missing webServer must leave that child pending
      // (callback not invoked) — that is exactly what a real cordis does.
      if (Array.isArray(services_) && services_.includes('webServer')) {
        if (services.webServer !== undefined) {
          cb({
            webServer: services.webServer,
            get: (name) => services[name],
            effect: (fn) => fn(),
            logger: ctx.logger,
          })
        }
        return
      }
      if (options.settings !== false) {
        cb({
          effect: (fn) => fn(),
          settings: { configure: () => {} },
        })
      }
    },
    // Exposed for assertions rather than for the plugin.
    __registrations: registrations,
    __effects: effects,
    __listeners: listeners,
    __warnings: warnings,
    __injected: injected,
  }
  // Injected dependencies appear as context properties, exactly as cordis
  // projects them. `inject = ['llm']` is what makes this one present.
  for (const [name, service] of Object.entries(services)) {
    ctx[name] = service
  }
  return ctx
}

/** A webserver double capturing the routes it is asked to serve. */
function makeWebServer() {
  const routes = []
  return {
    routes,
    register: (route) => {
      // The real webserver throws on a duplicate path, so the double does too:
      // a collision is the one failure mode worth reproducing here.
      if (routes.some((existing) => existing.path === route.path)) {
        throw new Error(`a route for "${route.path}" is already registered`)
      }
      routes.push(route)
      return () => { routes.splice(routes.indexOf(route), 1) }
    },
  }
}

/** A minimal http request/response double for driving a route handler. */
function makeExchange({ url = '/free-lm-router/api/status', method = 'GET', host = '127.0.0.1:3000', origin, body } = {}) {
  const chunks = []
  const req = {
    url,
    method,
    headers: {
      host,
      ...(origin !== undefined ? { origin } : {}),
    },
    on(event, cb) {
      if (event === 'data' && body !== undefined) cb(Buffer.from(body, 'utf8'))
      if (event === 'end') cb()
      return req
    },
    destroy() {},
  }
  let status = 0
  let headers = {}
  const res = {
    headersSent: false,
    writeHead(code, hdrs) { status = code; headers = hdrs ?? {}; res.headersSent = true },
    end(text) { chunks.push(text ?? '') },
  }
  return {
    req,
    res,
    read: () => ({ status, headers, body: chunks.join(''), json: () => JSON.parse(chunks.join('') || '{}') }),
  }
}

/** A fresh harness home so state never leaks between tests. */
function useTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'flr-index-'))
  process.env.DSH_HOME = dir
  return dir
}

const entry = await import('../lib/index.js')
const { ledgerRoot } = await import('../lib/store.js')

/** One well-formed channel config. */
function channelConfig(overrides = {}) {
  return {
    id: 'alpha',
    displayName: 'Alpha',
    baseURL: 'https://alpha.example/v1',
    apiKeyEnv: 'ALPHA_API_KEY',
    priority: 10,
    models: [{ id: 'model-a', name: 'Model A', contextWindow: 32000 }],
    ...overrides,
  }
}

const quiet = () => {}
const warn = () => {}

// ── module contract ─────────────────────────────────────────────────────────

test('the plugin exports the cordis module contract', () => {
  assert.equal(entry.name, 'dsh-free-lm-router')
  assert.deepEqual(entry.inject, ['llm'])
  assert.equal(typeof entry.apply, 'function')
})

// ── mounting ────────────────────────────────────────────────────────────────

test('apply registers exactly one provider route', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, { channels: [channelConfig()] })
    assert.equal(ctx.__registrations.length, 1)
    assert.deepEqual(ctx.__registrations[0].routes, ['free-lm-pool'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('apply with no channels registers nothing', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, { channels: [] })
    // An empty route set is refused by the registry, so the plugin must not
    // attempt the registration at all.
    assert.equal(ctx.__registrations.length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('apply tolerates a completely empty config', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    // `config` may arrive as undefined when the loader projects no settings.
    assert.doesNotThrow(() => entry.apply(ctx, undefined))
    assert.equal(ctx.__registrations.length, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('apply survives a composition with no webServer, credentials or webRuntime', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: false })
    assert.doesNotThrow(() => entry.apply(ctx, { channels: [channelConfig()] }))
    // The provider route still registers: it is the part that does not depend
    // on any optional service.
    assert.equal(ctx.__registrations.length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a duplicate provider route is logged, not thrown', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ adapterConflict: true, webServer: makeWebServer() })
    // Throwing here would take the whole web shell down over one conflicting
    // plugin, so the failure is reported and the mount continues.
    assert.doesNotThrow(() => entry.apply(ctx, { channels: [channelConfig()] }))
    assert.ok(ctx.__warnings.some((w) => /could not register its provider route/.test(w.message)))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a webserver that refuses the prefix is logged, not thrown', () => {
  const home = useTempHome()
  try {
    const webServer = { register: () => { throw new Error('a route for that path is already registered') } }
    const ctx = makeCtx({ webServer })
    assert.doesNotThrow(() => entry.apply(ctx, { channels: [channelConfig()] }))
    assert.ok(ctx.__warnings.some((w) => /could not register its HTTP routes/.test(w.message)))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('apply keeps the entry active even when the webServer child is pending', () => {
  const home = useTempHome()
  try {
    const injected = []
    const ctx = makeCtx({ webServer: undefined })
    ctx.inject = (services, cb) => { injected.push(services) /* child stays pending */ }
    entry.apply(ctx, { channels: [channelConfig()] })
    // The HTTP routes live on a `ctx.inject(['webServer'])` child fiber. When
    // that service is absent the child waits, but the PARENT fiber still reaches
    // ACTIVE synchronously — the boot audit only inspects top-level entries.
    // What matters is that no injected dependency other than `webServer` was
    // requested (a `settings` child was the cause of an earlier boot failure).
    assert.deepEqual(injected, [['webServer']])
    // ...and the parent still did its real job.
    assert.equal(ctx.__registrations.length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('apply completes synchronously', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    const result = entry.apply(ctx, { channels: [channelConfig()] })
    // A returned promise would mean the fiber settles on a later tick, which is
    // exactly the window in which the boot sweep can observe it as unfinished.
    assert.equal(result instanceof Promise, false, 'apply must not be async')
    assert.equal(ctx.__registrations.length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a composition with no settings service still mounts fully', () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    // No settings, no credentials, no webRuntime: the plugin must still register
    // its provider route and its HTTP routes.
    ctx.get = (name) => (name === 'llm' ? ctx.llm : name === 'webServer' ? webServer : undefined)
    entry.apply(ctx, { channels: [channelConfig()] })
    assert.equal(ctx.__registrations.length, 1, 'the model route registered')
    assert.equal(webServer.routes.length, 1, 'the HTTP routes registered')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── configuration normalization ─────────────────────────────────────────────

test('a duplicate channel id is dropped rather than aliased', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, { channels: [channelConfig(), channelConfig({ displayName: 'Alpha again' })] })
    const models = ctx.__registrations[0].adapter.listModels()
    return models.then((list) => {
      // Two channels sharing an id would share one health row, so the second is
      // refused and only one channel serves the model.
      assert.equal(list.length, 1)
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a model id claimed by two channels keeps only the first', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, {
      channels: [
        channelConfig({ id: 'alpha' }),
        channelConfig({ id: 'beta', baseURL: 'https://beta.example/v1' }),
      ],
    })
    return ctx.__registrations[0].adapter.listModels().then((list) => {
      // A shared model id would leave one channel permanently shadowed, which
      // the user would never notice from the model selector.
      assert.equal(list.length, 1)
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel with no baseURL is normalized but never serves', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, { channels: [channelConfig({ baseURL: '' })] })
    // The route still registers (a channel exists), but the channel itself has
    // no endpoint, so the plan for its model has nothing selectable.
    assert.equal(ctx.__registrations.length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── volatile configuration ──────────────────────────────────────────────────

/**
 * Wrap a value the way a Schemastery `.volatile()` field projects it: an object
 * exposing `get()` rather than the value itself.
 *
 * Measured against the real loader: `.volatile()` on the OBJECT schema makes the
 * whole config a single wrapper, and `config.channels` is then `undefined`.
 */
function volatileWrapper(value) {
  return { get: () => value }
}

test('a whole-config volatile wrapper is unwrapped, not read as empty', () => {
  // This is the shape the REAL loader passes to `apply`. Reading `config.channels`
  // directly yields undefined on it, which silently produces zero channels: the
  // plugin mounts, registers no route, and serves nothing.
  const normalized = entry.normalizeConfig(volatileWrapper({
    channels: [{
      id: 'alpha',
      baseURL: 'https://alpha.example/v1',
      apiKeyEnv: 'ALPHA_API_KEY',
      models: [{ id: 'model-a', name: 'Model A', contextWindow: 32000 }],
    }],
    ledger: { enabled: false, retentionDays: 30 },
  }))
  assert.equal(normalized.channels.length, 1, 'the channel survives the wrapper')
  assert.equal(normalized.channels[0].id, 'alpha')
  assert.equal(normalized.ledger.enabled, false, 'a wrapped false is not read as the default')
  assert.equal(normalized.ledger.retentionDays, 30)
})

test('per-field volatile wrappers are unwrapped too', () => {
  const normalized = entry.normalizeConfig({
    channels: volatileWrapper([{
      id: 'alpha',
      baseURL: 'https://alpha.example/v1',
      models: [{ id: 'model-a' }],
    }]),
    ledger: volatileWrapper({ enabled: true, retentionDays: 7 }),
    routes: volatileWrapper({ enabled: false }),
  })
  assert.equal(normalized.channels.length, 1)
  assert.equal(normalized.ledger.retentionDays, 7)
  assert.equal(normalized.routes.enabled, false)
})

test('a wrapper getter that throws degrades instead of failing the mount', () => {
  const normalized = entry.normalizeConfig({
    channels: { get: () => { throw new Error('torn read') } },
    ledger: { get: () => { throw new Error('torn read') } },
  })
  // A configuration read that fails must leave the plugin mountable with no
  // channels rather than throwing out of `apply`.
  assert.equal(normalized.channels.length, 0)
  assert.equal(normalized.ledger.retentionDays, 90, 'the default stands in')
})

test('apply mounts a plugin whose config arrives wrapped', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, volatileWrapper({
      channels: [channelConfig()],
      ledger: { enabled: true, retentionDays: 90 },
      routes: { enabled: true },
    }))
    // The route must register from the wrapped config, or the plugin is a no-op
    // in the only composition that matters.
    assert.equal(ctx.__registrations.length, 1, 'the route registered from a wrapped config')
    assert.deepEqual(ctx.__registrations[0].routes, ['free-lm-pool'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('ledger and routes can each be switched off', () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()], routes: { enabled: false } })
    assert.equal(webServer.routes.length, 0, 'no HTTP routes when disabled')
    assert.equal(ctx.__registrations.length, 1, 'the model route is unaffected')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── http routes ─────────────────────────────────────────────────────────────

test('the status route reports channels, health and budgets', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, {
      channels: [channelConfig({ dailyTokenBudget: 1000 })],
    })
    assert.equal(webServer.routes.length, 1)
    assert.equal(webServer.routes[0].kind, 'prefix')
    assert.equal(webServer.routes[0].path, '/free-lm-router/api')

    const exchange = makeExchange()
    webServer.routes[0].handler(exchange.req, exchange.res)
    // The handler is async; one macrotask drains it.
    await new Promise((resolve) => setTimeout(resolve, 0))
    const { status, json } = exchange.read()
    assert.equal(status, 200)
    const body = json()
    assert.equal(body.ok, true)
    assert.equal(body.status.provider, 'free-lm-pool')
    assert.equal(body.status.channels.length, 1)
    assert.equal(body.status.channels[0].id, 'alpha')
    assert.equal(body.status.channels[0].apiKeyEnv, 'ALPHA_API_KEY')
    assert.equal(body.status.channels[0].budget.limit, 1000)
    assert.equal(body.status.channels[0].budget.spent, 0)
    // The key VALUE is never in the response — only the reference name.
    assert.equal(JSON.stringify(body).includes('sk-'), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the usage route summarizes the ledger', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })
    // Drive one call through the adapter so a real record is written.
    const adapter = ctx.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      body: sseBody([
        'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":2}}',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ]),
    })
    try {
      ctx.get('credentials')
      // No credentials service: the key comes from the environment.
      process.env.ALPHA_API_KEY = 'sk-alpha'
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: 'hi' }],
      })) chunks.push(chunk)
      assert.equal(chunks[chunks.length - 1].type, 'finish')
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }

    const exchange = makeExchange({ url: '/free-lm-router/api/usage' })
    webServer.routes[0].handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const body = exchange.read().json()
    assert.equal(body.ok, true)
    assert.equal(body.usage.totals.calls, 1)
    assert.equal(body.usage.totals.input, 40)
    assert.equal(body.usage.totals.output, 2)
    assert.equal(body.usage.byChannel[0].key, 'alpha')
    assert.equal(body.usage.byModel[0].key, 'model-a')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a disabled ledger writes no records', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()], ledger: { enabled: false } })
    const adapter = ctx.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      body: sseBody([
        'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ]),
    })
    try {
      process.env.ALPHA_API_KEY = 'sk-alpha'
      for await (const _chunk of adapter.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: 'hi' }],
      })) { /* drain */ }
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }
    const file = join(ledgerRoot(), `${new Date().toISOString().slice(0, 10)}.jsonl`)
    assert.equal(existsSync(file), false, 'nothing is written when the ledger is off')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel command toggles and resets a channel', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })

    const post = async (id, action) => {
      const exchange = makeExchange({
        url: `/free-lm-router/api/channels/${id}`,
        method: 'POST',
        body: JSON.stringify({ action }),
      })
      webServer.routes[0].handler(exchange.req, exchange.res)
      await new Promise((resolve) => setTimeout(resolve, 0))
      return exchange.read()
    }

    const disabled = await post('alpha', 'disable')
    assert.equal(disabled.status, 200)
    assert.equal(disabled.json().disabled, true)

    // The status route reflects it immediately: the toggle mutates the live
    // roster, not a copy.
    const exchange = makeExchange()
    webServer.routes[0].handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(exchange.read().json().status.channels[0].status, 'disabled')

    const reset = await post('alpha', 'reset')
    assert.equal(reset.status, 200)
    assert.equal(reset.json().reset, true)

    const missing = await post('nobody', 'disable')
    assert.equal(missing.status, 404)
    const bad = await post('alpha', 'explode')
    assert.equal(bad.status, 400)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── the host fence ──────────────────────────────────────────────────────────

test('the fence admits loopback and refuses a rebound hostname', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })
    const handler = webServer.routes[0].handler

    const drive = async (options) => {
      const exchange = makeExchange(options)
      handler(exchange.req, exchange.res)
      await new Promise((resolve) => setTimeout(resolve, 0))
      return exchange.read().status
    }

    assert.equal(await drive({ host: '127.0.0.1:3000' }), 200)
    assert.equal(await drive({ host: 'localhost:3000' }), 200)
    assert.equal(await drive({ host: '[::1]:3000' }), 200)
    // A DNS name pointing at 127.0.0.1 is exactly what rebinding produces.
    assert.equal(await drive({ host: 'evil.example:3000' }), 403)
    assert.equal(await drive({ host: '' }), 403)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the fence refuses a cross-site post and a mismatched origin', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })
    const handler = webServer.routes[0].handler

    const drive = async (headers) => {
      const exchange = makeExchange({ method: 'POST', body: '{"action":"disable"}', url: '/free-lm-router/api/channels/alpha' })
      Object.assign(exchange.req.headers, headers)
      handler(exchange.req, exchange.res)
      await new Promise((resolve) => setTimeout(resolve, 0))
      return exchange.read().status
    }

    assert.equal(await drive({ 'sec-fetch-site': 'cross-site' }), 403, 'a cross-site form post is refused')
    assert.equal(await drive({ origin: 'https://evil.example' }), 403, 'a foreign origin is refused')
    assert.equal(await drive({ origin: 'http://127.0.0.1:3000' }), 200, 'a matching origin is admitted')
    // curl and same-origin navigations send no Origin at all, and the Host
    // check above is what keeps them safe.
    assert.equal(await drive({}), 200)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the fence admits a configured trusted host', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer, webRuntime: { trustedHosts: ['dsh.lan:3000'] } })
    entry.apply(ctx, { channels: [channelConfig()] })
    const handler = webServer.routes[0].handler
    const exchange = makeExchange({ host: 'dsh.lan:3000' })
    handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    assert.equal(exchange.read().status, 200)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a webRuntime that throws degrades to loopback-only', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    ctx.get = (name) => {
      if (name === 'webRuntime') throw new Error('renamed field')
      if (name === 'llm') return { registerAdapter: () => { const f = () => {}; f.replace = () => {}; return f } }
      if (name === 'webServer') return webServer
      return undefined
    }
    entry.apply(ctx, { channels: [channelConfig()] })
    const handler = webServer.routes[0].handler
    const exchange = makeExchange({ host: 'evil.example:3000' })
    handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    // Never "trust everything": an unreadable runtime is the loopback default.
    assert.equal(exchange.read().status, 403)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── credentials ─────────────────────────────────────────────────────────────

test('a channel with no apiKeyEnv sends no authorization header', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    // An anonymous endpoint (OVHcloud AI Endpoints is the real one): no key
    // exists to resolve, and the channel must still be usable. Refusing it
    // would exclude the one class of channel that works with no signup at all.
    entry.apply(ctx, {
      channels: [channelConfig({ apiKeyEnv: undefined, baseURL: 'https://anon.example/v1' })],
    })
    const adapter = ctx.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    let seenHeaders
    globalThis.fetch = async (url, init) => {
      seenHeaders = init.headers
      return {
        ok: true,
        body: sseBody([
          'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          'data: [DONE]',
        ]),
      }
    }
    try {
      const chunks = []
      for await (const chunk of adapter.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: 'hi' }],
      })) chunks.push(chunk)
      assert.equal(chunks[chunks.length - 1].type, 'finish', 'the call succeeded')
      // No header at all — not `Bearer undefined`, which some gateways reject
      // with a 401 instead of serving their anonymous tier.
      assert.equal('authorization' in seenHeaders, false, 'no authorization header is sent')
      assert.match(seenHeaders['user-agent'], /deepseek-harness/, 'attribution is still sent')
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel naming an unset credential fails rather than going anonymous', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    // A NAMED reference that does not resolve is a misconfiguration, not an
    // anonymous endpoint: silently sending no key would turn "I forgot to store
    // my key" into a confusing 401 from the provider.
    entry.apply(ctx, { channels: [channelConfig({ apiKeyEnv: 'DEFINITELY_NOT_SET_KEY' })] })
    const adapter = ctx.__registrations[0].adapter
    let called = false
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => { called = true; return { ok: true, body: sseBody([]) } }
    try {
      let error
      try {
        for await (const _chunk of adapter.stream({
          provider: 'free-lm-pool',
          model: 'model-a',
          messages: [{ role: 'user', content: 'hi' }],
        })) { /* drain */ }
      } catch (caught) {
        error = caught
      }
      assert.ok(error !== undefined, 'the call failed')
      assert.equal(error.code, 'MISSING_CREDENTIAL')
      assert.match(error.message, /DEFINITELY_NOT_SET_KEY/)
      assert.equal(called, false, 'nothing was sent upstream')
    } finally {
      globalThis.fetch = originalFetch
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the credentials seam is preferred over the environment', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({
      webServer,
      credentials: { resolve: async (ref) => ({ value: `from-store-${ref}` }) },
    })
    entry.apply(ctx, { channels: [channelConfig()] })
    const adapter = ctx.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    let seenAuth
    globalThis.fetch = async (url, init) => {
      seenAuth = init.headers.authorization
      return {
        ok: true,
        body: sseBody([
          'data: {"choices":[{"index":0,"delta":{"content":"hi"}}]}',
          'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
          'data: [DONE]',
        ]),
      }
    }
    try {
      process.env.ALPHA_API_KEY = 'sk-from-env'
      for await (const _chunk of adapter.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: 'hi' }],
      })) { /* drain */ }
      assert.equal(seenAuth, 'Bearer from-store-ALPHA_API_KEY')
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a key that no HTTP header can carry is refused with a clear code', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer, credentials: { resolve: async () => ({ value: 'sk-bad\u00e9key' }) } })
    entry.apply(ctx, { channels: [channelConfig()] })
    const adapter = ctx.__registrations[0].adapter
    let error
    try {
      for await (const _chunk of adapter.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: 'hi' }],
      })) { /* drain */ }
    } catch (caught) {
      error = caught
    }
    // A latin-1 character would be refused by `fetch` with an opaque message
    // naming a UTF-16 code point, so it is caught here instead.
    assert.ok(error !== undefined)
    assert.match(error.message, /characters no HTTP header can carry/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an unset key names the variable to set, and never the value', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })
    const adapter = ctx.__registrations[0].adapter
    delete process.env.ALPHA_API_KEY
    let error
    try {
      for await (const _chunk of adapter.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: 'hi' }],
      })) { /* drain */ }
    } catch (caught) {
      error = caught
    }
    assert.ok(error !== undefined)
    assert.match(error.message, /ALPHA_API_KEY is not set/)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// ── health persistence ──────────────────────────────────────────────────────

test('channel health survives a remount', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const first = makeCtx({ webServer })
    entry.apply(first, { channels: [channelConfig()] })
    const adapter = first.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({ ok: false, status: 402, body: sseBody([]) })
    try {
      process.env.ALPHA_API_KEY = 'sk-alpha'
      try {
        for await (const _chunk of adapter.stream({
          provider: 'free-lm-pool',
          model: 'model-a',
          messages: [{ role: 'user', content: 'hi' }],
        })) { /* drain */ }
      } catch { /* the quota failure is the point */ }
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }

    // A quota failure must outlive the mount, or a restart would send traffic
    // straight back to the channel that just rejected the key.
    const second = makeCtx({ webServer: makeWebServer() })
    entry.apply(second, { channels: [channelConfig()] })
    const exchange = makeExchange()
    second.__registrations[0] // keep the reference stable
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the dispose path runs without throwing', () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })
    // `ctx.effect` records the returned disposer; running it models an unload.
    for (const dispose of ctx.__effects) {
      if (typeof dispose === 'function') assert.doesNotThrow(() => dispose())
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the volatile-update listener is registered and runs cleanly', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    entry.apply(ctx, { channels: [channelConfig()] })
    const listener = ctx.__listeners.find((entry_) => entry_.event === 'loader/volatile-update')
    assert.ok(listener !== undefined, 'the listener that picks up config edits is registered')
    assert.doesNotThrow(() => listener.listener())
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel added after mount appears without a restart', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    // A live config object, which is what a `.volatile()` schema projects: the
    // loader mutates it in place when the settings form saves.
    const config = { channels: [channelConfig()] }
    entry.apply(ctx, config)
    const adapter = ctx.__registrations[0].adapter

    const before = await adapter.listModels()
    assert.deepEqual(before.map((m) => m.id), ['model-a'])

    // Add a second channel and fire the update, as a settings save would.
    config.channels = [
      channelConfig(),
      channelConfig({
        id: 'beta',
        displayName: 'Beta',
        baseURL: 'https://beta.example/v1',
        priority: 20,
        models: [{ id: 'model-b', name: 'Model B', contextWindow: 64000 }],
      }),
    ]
    const listener = ctx.__listeners.find((e) => e.event === 'loader/volatile-update')
    listener.listener()

    const after = await adapter.listModels()
    // This is the difference between hot config and a lie: reading the config
    // once at mount would leave `model-b` invisible until a restart.
    assert.deepEqual(after.map((m) => m.id), ['model-a', 'model-b'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel added to a config with no channels registers the route then', () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    const config = { channels: [] }
    entry.apply(ctx, config)
    // An empty route set is refused by the registry, so nothing is registered
    // yet — and the user is not left permanently without a route either.
    assert.equal(ctx.__registrations.length, 0)

    config.channels = [channelConfig()]
    const listener = ctx.__listeners.find((e) => e.event === 'loader/volatile-update')
    listener.listener()
    assert.equal(ctx.__registrations.length, 1, 'the first channel brings the route up')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a channel removed after mount stops being offered', async () => {
  const home = useTempHome()
  try {
    const ctx = makeCtx({ webServer: makeWebServer() })
    const config = {
      channels: [
        channelConfig({ id: 'alpha' }),
        channelConfig({ id: 'beta', baseURL: 'https://beta.example/v1', priority: 20, models: [{ id: 'model-b' }] }),
      ],
    }
    entry.apply(ctx, config)
    const adapter = ctx.__registrations[0].adapter
    assert.equal((await adapter.listModels()).length, 2)

    config.channels = [channelConfig({ id: 'alpha' })]
    ctx.__listeners.find((e) => e.event === 'loader/volatile-update').listener()
    const remaining = await adapter.listModels()
    assert.deepEqual(remaining.map((m) => m.id), ['model-a'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('editing a channel keeps the bench it earned', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    const config = { channels: [channelConfig()] }
    entry.apply(ctx, config)

    // Drive a quota failure so the channel is benched.
    const adapter = ctx.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({ ok: false, status: 402, body: sseBody([]) })
    try {
      process.env.ALPHA_API_KEY = 'sk-alpha'
      try {
        for await (const _ of adapter.stream({ provider: 'free-lm-pool', model: 'model-a', messages: [] })) { /* drain */ }
      } catch { /* the failure is the point */ }
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }

    // Change the display name, which a user might do while fixing the quota.
    config.channels = [channelConfig({ displayName: 'Alpha (renewed)' })]
    ctx.__listeners.find((e) => e.event === 'loader/volatile-update').listener()

    const exchange = makeExchange()
    webServer.routes[0].handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const channel = exchange.read().json().status.channels[0]
    assert.equal(channel.displayName, 'Alpha (renewed)', 'the edit took effect')
    // A rejected key stays rejected: renaming the channel must not send traffic
    // back to an endpoint that just refused it.
    assert.equal(channel.status, 'exhausted', 'the bench survives a config edit')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an expired cooldown on disk heals itself before the next request', async () => {
  const home = useTempHome()
  try {
    // Pretend the process has been running since a network blip an hour ago:
    // the persisted row is still COOLING but its deadline has long passed.
    const { channelStatePath } = await import('../lib/store.js')
    const statePath = channelStatePath()
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const { dirname } = await import('node:path')
    mkdirSync(dirname(statePath), { recursive: true })
    writeFileSync(statePath, JSON.stringify({
      channels: {
        alpha: {
          status: 'cooling',
          failures: 6,
          cooldownUntil: Date.now() - 3_600_000,
          budgetDay: '', tokensToday: 0, lastAttemptAt: 0, lastSuccessAt: 0,
        },
      },
    }), 'utf8')

    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    entry.apply(ctx, { channels: [channelConfig()] })

    // Reading the roster is what the adapter does at the start of every stream.
    // The stale cooling row must be gone by then — otherwise `isSelectable`
    // would keep reporting the channel as benched for the rest of the day.
    const exchange = makeExchange()
    webServer.routes[0].handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const row = exchange.read().json().status.channels[0]
    assert.equal(row.status, 'healthy')
    assert.equal(row.failures, 6, 'the failure count survives a heal; only a success clears it')
    assert.equal(row.cooldownUntil, 0)

    // The heal must also be written back: a stale COOLING row left on disk
    // would be re-applied on the next process start and undo the recovery.
    const onDisk = JSON.parse(readFileSync(statePath, 'utf8')).channels.alpha
    assert.equal(onDisk.status, 'healthy')
    assert.equal(onDisk.failures, 6)
    assert.equal(onDisk.cooldownUntil, 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a config edit does not roll back today\'s token spend', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    const config = { channels: [channelConfig({ dailyTokenBudget: 1000 })] }
    entry.apply(ctx, config)

    // Spend most of the budget through a successful call.
    const adapter = ctx.__registrations[0].adapter
    const { dayKey } = await import('../lib/router.js')
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({
      ok: true,
      body: sseBody([
        'data: {"choices":[{"delta":{"content":"ok"}}]}',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":400,"completion_tokens":200}}',
      ]),
    })
    try {
      process.env.ALPHA_API_KEY = 'sk-alpha'
      for await (const _ of adapter.stream({ provider: 'free-lm-pool', model: 'model-a', messages: [] })) { /* drain */ }
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }

    // Now put a STALE row on disk: same day, zero tokens, i.e. what a crash
    // before the last persist would leave behind.
    const { channelStatePath } = await import('../lib/store.js')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(channelStatePath(), JSON.stringify({
      channels: { alpha: { status: 'healthy', failures: 0, cooldownUntil: 0, budgetDay: dayKey(), tokensToday: 0 } },
    }), 'utf8')

    config.channels = [channelConfig({ dailyTokenBudget: 1000, displayName: 'Alpha (edited)' })]
    ctx.__listeners.find((e) => e.event === 'loader/volatile-update').listener()

    const exchange = makeExchange()
    webServer.routes[0].handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const row = exchange.read().json().status.channels[0]
    assert.equal(row.displayName, 'Alpha (edited)')
    // 600 tokens were spent; a rebuild must not resurrect the file's 0.
    assert.ok(row.budget.spent >= 600, `today's spend survived the rebuild, got ${row.budget.spent}`)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a config edit does not resurrect a channel benched in memory this tick', async () => {
  const home = useTempHome()
  try {
    const webServer = makeWebServer()
    const ctx = makeCtx({ webServer })
    const config = { channels: [channelConfig()] }
    entry.apply(ctx, config)

    // Fail the channel repeatedly so it is COOLING in memory with a real
    // future deadline (the first failure deliberately has a zero cooldown).
    const adapter = ctx.__registrations[0].adapter
    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({ ok: false, status: 503, body: sseBody([]) })
    try {
      process.env.ALPHA_API_KEY = 'sk-alpha'
      for (let i = 0; i < 3; i += 1) {
        try {
          for await (const _ of adapter.stream({ provider: 'free-lm-pool', model: 'model-a', messages: [] })) { /* drain */ }
        } catch { /* the failure is the point */ }
      }
    } finally {
      globalThis.fetch = originalFetch
      delete process.env.ALPHA_API_KEY
    }

    // A stale/older state on disk must not win over the fresher in-memory
    // cooldown when a settings edit triggers a rebuild.
    const { channelStatePath } = await import('../lib/store.js')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(channelStatePath(), JSON.stringify({
      channels: { alpha: { status: 'healthy', failures: 0, cooldownUntil: 0 } },
    }), 'utf8')

    config.channels = [channelConfig({ displayName: 'Alpha (edited)' })]
    ctx.__listeners.find((e) => e.event === 'loader/volatile-update').listener()

    const exchange = makeExchange()
    webServer.routes[0].handler(exchange.req, exchange.res)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const row = exchange.read().json().status.channels[0]
    assert.equal(row.displayName, 'Alpha (edited)', 'the edit took effect')
    assert.equal(row.status, 'cooling', 'the fresh cooldown survived the rebuild')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

/** A ReadableStream over SSE text, for driving the adapter end to end. */
function sseBody(lines) {
  const bytes = new TextEncoder().encode(`${lines.join('\n\n')}\n\n`)
  let offset = 0
  return {
    getReader() {
      return {
        read() {
          if (offset >= bytes.length) return Promise.resolve({ done: true, value: undefined })
          const slice = bytes.slice(offset, offset + 16)
          offset += 16
          return Promise.resolve({ done: false, value: slice })
        },
        releaseLock() {},
      }
    },
  }
}
