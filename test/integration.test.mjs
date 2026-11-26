/**
 * dsh-free-lm-router — integration test against the REAL harness.
 *
 * Every other test in this directory drives the plugin against hand-built
 * doubles. That proves the plugin is self-consistent, but it cannot prove the
 * plugin agrees with the harness — and the adapter contract is exactly the
 * surface where a disagreement is invisible: `registerAdapter` validates the
 * provider metadata, the registry captures the retry policy, and the assembler
 * consumes the chunk sequence. A wrong shape there produces a plugin that
 * mounts cleanly and then fails on the first request.
 *
 * This file loads the harness's OWN `@deepseek-ai/dsh-llm` and
 * `@deepseek-ai/cordis` from the installed application and exercises the real
 * path:
 *
 *   registerAdapter → listProviders → resolveModelInfo → prepareCall
 *                  → stream → BlockAssembler
 *
 * It skips itself (rather than failing) when the installed application cannot
 * be found, so the suite stays runnable in a checkout without DSH next to it.
 * Point `DSH_APP_NODE_MODULES` at a different `node_modules` to test another
 * build.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** Where the DSH application's own dependencies live, by default. */
const DEFAULT_APP_MODULES = join(
  process.env.DSH_WORKSPACE_ROOT ?? 'C:\\Users\\lenovo\\Documents\\deepseek-harness\\default-workspace',
  '_tools', 'asar', 'dsh', 'node_modules',
)

const appModules = process.env.DSH_APP_NODE_MODULES ?? DEFAULT_APP_MODULES
const scope = join(appModules, '@deepseek-ai')
const available = existsSync(join(scope, 'dsh-llm', 'lib', 'index.js'))
  && existsSync(join(scope, 'cordis', 'lib', 'index.js'))

/** Import a module from the installed application by absolute path. */
function fromApp(relative) {
  const file = join(scope, relative).replace(/\\/g, '/')
  return import(`file:///${file}`)
}

/** Import one of this plugin's own modules. */
function fromPlugin(relative) {
  return import(new URL(`../lib/${relative}`, import.meta.url).href)
}

if (!available) {
  test('SKIPPED: the installed DSH application was not found', () => {
    // A checkout without a DSH install beside it is a normal state, not a
    // failure; the doubles cover everything except the harness's own contract.
    assert.ok(true)
  })
} else {
  const { Context } = await fromApp('cordis/lib/index.js')
  const harness = await fromApp('dsh-llm/lib/index.js')
  const ours = await fromPlugin('llm-adapter.js')
  const { normalizeChannel } = await fromPlugin('router.js')

  /**
   * A live cordis context with the real LLM service mounted.
   *
   * The service activates on a later tick (its fiber goes 1 → 2), so the caller
   * must await a turn before `ctx.llm` exists. Awaiting a timer is the honest
   * way to wait for that: the harness itself is asynchronous here.
   */
  async function mountRealLlm() {
    const ctx = new Context()
    ctx.plugin(harness.default ?? harness)
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(typeof ctx.llm?.registerAdapter, 'function', 'the real llm service mounted')
    return ctx
  }

  /** A channel the adapter will accept. */
  function makeChannel(overrides = {}) {
    return normalizeChannel({
      id: overrides.id ?? 'alpha',
      baseURL: overrides.baseURL ?? 'https://alpha.example/v1',
      apiKeyEnv: 'ALPHA_API_KEY',
      priority: overrides.priority ?? 10,
      models: overrides.models ?? [{ id: 'model-a', name: 'Model A', contextWindow: 32000 }],
    })
  }

  /** A `fetch` double that streams one SSE answer, recording the request. */
  function stubFetch(lines, seen) {
    const bytes = new TextEncoder().encode(`${lines.join('\n\n')}\n\n`)
    let offset = 0
    globalThis.fetch = async (url, init) => {
      seen?.push({ url, init })
      return {
        ok: true,
        body: {
          getReader() {
            return {
              read() {
                if (offset >= bytes.length) return Promise.resolve({ done: true, value: undefined })
                const slice = bytes.slice(offset, offset + 24)
                offset += 24
                return Promise.resolve({ done: false, value: slice })
              },
              releaseLock() {},
            }
          },
        },
      }
    }
  }

  /** SSE text for one complete text answer. */
  function textAnswer(chunks) {
    const lines = chunks.map((c) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: c }] })}`)
    lines.push(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } })}`)
    lines.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`)
    lines.push('data: [DONE]')
    return lines
  }

  // ── the registry contract ─────────────────────────────────────────────────

  test('the real registry accepts our adapter and its provider metadata', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    // `prepareRoutes` validates `providerInfo` hard: a metadata mismatch throws
    // `INVALID_ADAPTER`, which is what this registers to prove does not happen.
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    const providers = ctx.llm.listProviders()
    assert.deepEqual(providers, [{ id: 'free-lm-pool', name: 'Free LM Pool' }])
  })

  test('the real registry refuses a second owner of the same route', async () => {
    const ctx = await mountRealLlm()
    const make = () => ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], make())
    // This is the failure the plugin's `apply` catches and logs rather than
    // throwing, so it is worth confirming the code is the one expected.
    assert.throws(
      () => ctx.llm.registerAdapter(['free-lm-pool'], make()),
      (error) => error.code === 'DUPLICATE_ADAPTER',
    )
  })

  test('the real registry rejects an empty route set', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [] }),
      resolveApiKey: async () => 'sk-test',
    })
    // This is exactly why `apply` refuses to register before a channel exists.
    assert.throws(
      () => ctx.llm.registerAdapter([], adapter),
      (error) => error.code === 'INVALID_ADAPTER',
    )
  })

  test('the real catalog lists our models in the shape the GUI reads', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    const models = await ctx.llm.listModels('free-lm-pool')
    assert.equal(models.length, 1)
    assert.deepEqual(models[0], {
      provider: 'free-lm-pool',
      id: 'model-a',
      name: 'Model A',
      inputModalities: ['text'],
    })
  })

  test('the real service resolves our declared context window', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    const info = await ctx.llm.resolveModelInfo('free-lm-pool', 'model-a')
    assert.equal(info.provider, 'free-lm-pool')
    assert.equal(info.name, 'Model A')
    assert.equal(info.context.contextWindow, 32000)
    assert.deepEqual(info.inputModalities, ['text'])
  })

  test('the real service propagates our UNKNOWN_MODEL code', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    // The code matters: callers switch on it, and a wrapped or renamed code
    // would break their handling.
    await assert.rejects(
      ctx.llm.resolveModelInfo('free-lm-pool', 'nobody-has-this'),
      (error) => error.code === 'UNKNOWN_MODEL',
    )
  })

  test('the real service answers NO_ADAPTER for a route we do not own', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    await assert.rejects(
      ctx.llm.resolveModelInfo('deepseek-official', 'anything'),
      (error) => error.code === 'NO_ADAPTER',
    )
  })

  // ── the request path ──────────────────────────────────────────────────────

  test('the real service drives prepareCall and our stream builds a message', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)

    const originalFetch = globalThis.fetch
    const seen = []
    stubFetch(textAnswer([{ content: 'Hello' }, { content: ' world' }]), seen)
    try {
      // The service's own `prepareCall` takes a config OBJECT, unlike the
      // adapter's positional signature, and returns `{ config, ... }` rather
      // than `{ model, ... }`. Driving it this way is what proves the two agree.
      const prepared = await ctx.llm.prepareCall({ provider: 'free-lm-pool', model: 'model-a' })
      assert.equal(prepared.config.provider, 'free-lm-pool')
      assert.equal(prepared.config.model, 'model-a')
      assert.equal(typeof prepared.stream, 'function')

      // A prepared call is ONE-SHOT and its options must equal the prepared
      // config, so the request is built from `prepared.config` plus the fields
      // the caller owns.
      const chunks = []
      for await (const chunk of prepared.stream({
        ...prepared.config,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)

      const types = chunks.map((c) => c.type)
      assert.equal(types[types.length - 1], 'finish', 'the stream ends with exactly one finish')
      assert.equal(types.filter((t) => t === 'finish').length, 1)
      assert.ok(types.indexOf('usage') < types.lastIndexOf('finish'), 'usage precedes finish')

      // The harness's OWN assembler is the real judge of the chunk sequence: if
      // our block boundaries were wrong this is where it would show.
      const assembler = new harness.BlockAssembler()
      for (const chunk of chunks) {
        if (chunk.type !== 'finish') assembler.push(chunk)
      }
      const blocks = assembler.blocks()
      assert.equal(blocks.length, 1, 'one content block')
      assert.equal(blocks[0].type, 'text')
      assert.equal(blocks[0].text, 'Hello world', 'the deltas assembled into the answer')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('our upstream request carries the attribution header and the key', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-real-key',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)

    const originalFetch = globalThis.fetch
    const seen = []
    stubFetch(textAnswer([{ content: 'ok' }]), seen)
    try {
      for await (const _chunk of ctx.llm.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* drain */ }
      assert.equal(seen.length, 1)
      assert.equal(seen[0].url, 'https://alpha.example/v1/chat/completions')
      // The platform requires every provider request to be attributed; the
      // real `attributionHeaders()` is what our module resolves.
      assert.match(seen[0].init.headers['user-agent'], /deepseek-harness/)
      assert.equal(seen[0].init.headers.authorization, 'Bearer sk-real-key')
      const body = JSON.parse(seen[0].init.body)
      assert.equal(body.stream, true)
      assert.deepEqual(body.messages, [{ role: 'user', content: 'hi' }])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('the real service routes a tool-calling answer into tool blocks', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)

    const originalFetch = globalThis.fetch
    stubFetch([
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"q":' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}`,
      'data: [DONE]',
    ], null)
    try {
      const chunks = []
      for await (const chunk of ctx.llm.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)

      const assembler = new harness.BlockAssembler()
      for (const chunk of chunks) {
        if (chunk.type !== 'finish') assembler.push(chunk)
      }
      const blocks = assembler.blocks()
      assert.equal(blocks.length, 1)
      assert.equal(blocks[0].type, 'tool-call')
      assert.equal(blocks[0].id, 'call_1')
      assert.equal(blocks[0].name, 'lookup')
      // The argument fragments must arrive concatenated, or the model's JSON
      // would be truncated and the tool call would fail to parse.
      assert.equal(blocks[0].arguments, '{"q":"x"}')
      const finish = chunks.find((c) => c.type === 'finish')
      assert.deepEqual(finish.reason, { kind: 'tool-calls' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('the real service surfaces our failure code on an upstream error', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)

    const originalFetch = globalThis.fetch
    globalThis.fetch = async () => ({ ok: false, status: 402, body: null })
    try {
      // The service converts an adapter THROW into a terminal `finish` chunk
      // with `reason.kind: 'error'` — it does not propagate the exception. So
      // the code has to survive `normalizeLlmFailure` and reach the caller
      // through `reason.failure.code`, which is what consumers switch on.
      const chunks = []
      for await (const chunk of ctx.llm.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)

      const finish = chunks[chunks.length - 1]
      assert.equal(finish.type, 'finish', 'the stream still ends with one finish')
      assert.equal(finish.reason.kind, 'error')
      assert.equal(finish.reason.failure.code, 'QUOTA', `got ${finish.reason.failure.code}`)
      assert.match(finish.reason.failure.message, /alpha/)
      // No partial content is left behind a failed call.
      assert.equal(chunks.filter((c) => c.type === 'text-delta').length, 0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('the real service accepts our unsupported-option refusal', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    const chunks = []
    for await (const chunk of ctx.llm.stream({
      provider: 'free-lm-pool',
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      stop: ['END'],
    })) chunks.push(chunk)
    const finish = chunks[chunks.length - 1]
    assert.equal(finish.reason.kind, 'error')
    assert.equal(finish.reason.failure.code, 'UNSUPPORTED_OPTION')
  })

  test('the real service turns an adapter throw into an aborted finish', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    const controller = new AbortController()
    controller.abort()
    const chunks = []
    for await (const chunk of ctx.llm.stream({
      provider: 'free-lm-pool',
      model: 'model-a',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      signal: controller.signal,
    })) chunks.push(chunk)
    const finish = chunks[chunks.length - 1]
    // A cancelled step must be reported as aborted, not as a provider error:
    // the two lead to different retry and UI behaviour.
    assert.equal(finish.reason.kind, 'aborted')
  })

  test('the real service preserves our credential failure code', async () => {
    const ctx = await mountRealLlm()
    // This drives the credential path through `apply`, which is the code that
    // actually raises it: a channel whose `apiKeyEnv` resolves to nothing. It
    // travels the same normalization as an upstream failure, so without the
    // `failure` envelope the caller would see UNKNOWN and could not tell the
    // user which variable to set.
    const entry = await fromPlugin('index.js')
    const originalHome = process.env.DSH_HOME
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const home = mkdtempSync(join(tmpdir(), 'flr-int-'))
    process.env.DSH_HOME = home
    const variable = 'FLR_INTEGRATION_ABSENT_KEY'
    delete process.env[variable]
    try {
      const webServer = {
        register: () => () => {},
      }
      const ctxDouble = {
        fiber: {},
        logger: { warn: () => {} },
        get: (name) => {
          if (name === 'llm') return ctx.llm
          if (name === 'webServer') return webServer
          return undefined
        },
        llm: ctx.llm,
        on: () => () => {},
        effect: (fn) => fn(),
        inject: () => {},
      }
      entry.apply(ctxDouble, {
        channels: [{
          id: 'alpha',
          baseURL: 'https://alpha.example/v1',
          apiKeyEnv: variable,
          models: [{ id: 'model-a', name: 'Model A', contextWindow: 32000 }],
        }],
      })

      const chunks = []
      for await (const chunk of ctx.llm.stream({
        provider: 'free-lm-pool',
        model: 'model-a',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) chunks.push(chunk)
      const finish = chunks[chunks.length - 1]
      assert.equal(finish.reason.kind, 'error')
      assert.equal(finish.reason.failure.code, 'MISSING_CREDENTIAL', `got ${finish.reason.failure.code}`)
      assert.match(finish.reason.failure.message, new RegExp(variable))
      // The message names the VARIABLE, never a value — there is no value.
      assert.equal(JSON.stringify(finish.reason.failure).includes('sk-'), false)
    } finally {
      if (originalHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = originalHome
      rmSync(home, { recursive: true, force: true })
    }
  })

  test('the real schemastery builds our Config and validates a channel', async () => {
    const entry = await fromPlugin('index.js')
    // `Config` is built by resolving schemastery at module load. That resolution
    // only succeeds where schemastery is reachable — inside the installed
    // profile — so this test asserts the builder was found THERE, and skips the
    // assertion when the suite runs from a bare checkout that has no such
    // `node_modules`. The companion test below drives the same config through
    // `normalizeConfig`, which holds in either environment.
    if (entry.Config === undefined) {
      // Not a silent pass: report the state that made the assertion impossible.
      assert.equal(process.env.DSH_APP_NODE_MODULES === undefined, true,
        'DSH_APP_NODE_MODULES was set, so the builder should have resolved')
      return
    }
    assert.equal(typeof entry.Config, 'function')

    // A realistic channel as the patch writes it.
    const configured = entry.Config({
      channels: [{
        id: 'zhipu',
        displayName: '智谱 GLM',
        baseURL: 'https://open.bigmodel.cn/api/paas/v4',
        apiKeyEnv: 'ZHIPU_API_KEY',
        priority: 10,
        models: [{ id: 'glm-4.7-flash', name: 'GLM 4.7 Flash', contextWindow: 200000 }],
      }],
      ledger: { enabled: true, retentionDays: 90 },
      routes: { enabled: true },
    })

    // The projected value is the shape `apply` receives, so this asserts the
    // contract between the schema and the entry point, not just that a schema
    // object exists.
    const normalized = entry.normalizeConfig(configured)
    assert.equal(normalized.channels.length, 1, 'one channel survives projection')
    assert.equal(normalized.channels[0].id, 'zhipu')
    assert.equal(normalized.channels[0].baseURL, 'https://open.bigmodel.cn/api/paas/v4')
    assert.equal(normalized.channels[0].models[0].contextWindow, 200000)
    assert.equal(normalized.ledger.enabled, true)
  })

  test('the real schema applies its defaults to a minimal config', async () => {
    const entry = await fromPlugin('index.js')
    if (entry.Config === undefined) return
    const normalized = entry.normalizeConfig(entry.Config({ channels: [] }))
    assert.equal(normalized.ledger.enabled, true, 'the ledger defaults on')
    assert.equal(normalized.ledger.retentionDays, 90, 'the retention default applies')
    assert.equal(normalized.routes.enabled, true, 'the routes default on')
    assert.deepEqual(normalized.channels, [])
  })

  test('the real schema rejects a channel with no baseURL', async () => {
    const entry = await fromPlugin('index.js')
    if (entry.Config === undefined) return
    // `baseURL` is `.required()`: a channel without an endpoint is a mistake
    // worth catching at save time rather than at request time.
    assert.throws(() => entry.Config({ channels: [{ id: 'broken', models: [{ id: 'm' }] }] }))
  })

  test('a volatile wrapper is the shape apply must unwrap', async () => {
    const entry = await fromPlugin('index.js')
    // This holds whether or not the schema builder resolved: a `.volatile()`
    // schema projects its value as `{ get }`, and reading `.channels` off that
    // wrapper yields undefined — which would leave the plugin with zero
    // channels while still mounting successfully.
    const wrapped = { get: () => ({ channels: [{ id: 'a', baseURL: 'https://a.example/v1', models: [{ id: 'm' }] }] }) }
    const normalized = entry.normalizeConfig(wrapped)
    assert.equal(normalized.channels.length, 1)
    assert.equal(normalized.channels[0].id, 'a')
  })

  test('disposing the registration removes the route from the real registry', async () => {
    const ctx = await mountRealLlm()
    const adapter = ours.createAdapter({
      roster: () => ({ channels: [makeChannel()] }),
      resolveApiKey: async () => 'sk-test',
    })
    const handle = ctx.llm.registerAdapter(['free-lm-pool'], adapter)
    assert.equal(ctx.llm.listProviders().length, 1)
    // `apply`'s dispose path calls exactly this; an unload must not leave a
    // dangling route that then fails every request.
    handle()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(ctx.llm.listProviders(), [])
  })
}
