/**
 * dsh-free-lm-router — adapter tests.
 *
 * These drive the real adapter object against a stubbed `fetch` and a stubbed
 * roster, because the failover loop is where a subtle bug costs the user a
 * dropped answer rather than a failed assertion. Every test asserts on the
 * chunk sequence the adapter yields, since that sequence is a protocol: one
 * terminal `finish`, `usage` before it, `block-start` matched with `block-end`.
 *
 * The roster is a plain object the adapter is handed, so no cordis context is
 * needed and nothing here touches the network or the filesystem.
 */

import assert from 'node:assert/strict'
import { createAdapter, PROVIDER_ROUTE, errorCodeOf } from '../lib/llm-adapter.js'
import { normalizeChannel, recordFailure } from '../lib/router.js'

/**
 * Build a channel the adapter will accept.
 *
 * `id`, `displayName`, `models`, `headers`, `priority` and `baseURL` are
 * forwarded; the rest of the channel fields are fixed here so every test starts
 * from the same baseline. Fields are forwarded individually rather than with a
 * spread so an unknown override cannot silently redefine `baseURL` and make two
 * channels collide on one endpoint.
 */
function makeChannel(overrides = {}) {
  return normalizeChannel({
    id: overrides.id ?? 'alpha',
    displayName: overrides.displayName ?? 'Alpha',
    // A per-id endpoint: two channels sharing a baseURL would make a failover
    // test silently hit the same stub, which is exactly the bug these tests
    // exist to catch.
    baseURL: overrides.baseURL ?? `https://${overrides.id ?? 'alpha'}.example/v1`,
    apiKeyEnv: 'ALPHA_API_KEY',
    priority: overrides.priority ?? 10,
    ...(overrides.headers !== undefined ? { headers: overrides.headers } : {}),
    models: overrides.models ?? [{ id: 'model-a', name: 'Model A', contextWindow: 32000 }],
  })
}

/**
 * A web `ReadableStream` over SSE text, standing in for a fetch response body.
 *
 * Hand-rolled rather than pulled from a library because the adapter only ever
 * calls `getReader()` and `read()`, and a stub that ignores the chunk boundaries
 * cannot reproduce the line-fragmentation case the reader has to survive.
 */
function sseBody(text) {
  const encoder = new TextEncoder()
  const bytes = encoder.encode(text)
  let offset = 0
  return {
    getReader() {
      return {
        read() {
          if (offset >= bytes.length) return Promise.resolve({ done: true, value: undefined })
          // Five bytes at a time: small enough to split `data:` lines and
          // multi-byte characters across chunks, which is what a real socket
          // does.
          const slice = bytes.slice(offset, offset + 5)
          offset += 5
          return Promise.resolve({ done: false, value: slice })
        },
        releaseLock() {},
      }
    },
  }
}

/** Build an SSE stream body for one text answer. */
function textAnswer(chunks, { finish = 'stop', usage } = {}) {
  const lines = []
  for (const chunk of chunks) {
    lines.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: chunk }] })}`)
  }
  if (usage !== undefined) {
    lines.push(`data: ${JSON.stringify({ choices: [], usage })}`)
  }
  lines.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finish }] })}`)
  lines.push('data: [DONE]')
  return sseBody(`${lines.join('\n\n')}\n\n`)
}

/** The options a caller hands `stream()`. */
function makeOptions(overrides = {}) {
  return {
    provider: PROVIDER_ROUTE,
    model: 'model-a',
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  }
}

/**
 * Collect every chunk a generator yields.
 *
 * A thrown error is returned as `{ error }` rather than propagating, because
 * most of these tests assert on the failure the adapter chose.
 */
async function drain(generator) {
  const chunks = []
  try {
    for await (const chunk of generator) chunks.push(chunk)
  } catch (error) {
    return { chunks, error }
  }
  return { chunks }
}

/** Assert the protocol invariants every successful stream must satisfy. */
function assertProtocol(chunks) {
  const finishes = chunks.filter((chunk) => chunk.type === 'finish')
  assert.equal(finishes.length, 1, 'exactly one terminal chunk')
  assert.equal(chunks[chunks.length - 1].type, 'finish', 'finish is last')
  const usageAt = chunks.findIndex((chunk) => chunk.type === 'usage')
  const finishAt = chunks.findIndex((chunk) => chunk.type === 'finish')
  if (usageAt !== -1) assert.ok(usageAt < finishAt, 'usage precedes finish')
  for (const chunk of chunks) {
    if (chunk.type !== 'block-end') continue
    const starts = chunks.filter((c) => c.type === 'block-start' && c.index === chunk.index)
    assert.equal(starts.length, 1, `block ${chunk.index} opened exactly once`)
  }
}

// ── providerInfo / catalog ──────────────────────────────────────────────────

test('providerInfo names the route it was registered for', () => {
  const adapter = createAdapter({ roster: () => ({ channels: [makeChannel()] }), resolveApiKey: async () => 'k' })
  assert.deepEqual(adapter.providerInfo(PROVIDER_ROUTE), { id: PROVIDER_ROUTE, name: 'Free LM Pool' })
  assert.throws(() => adapter.providerInfo('someone-elses-route'), /does not own provider/)
})

test('providerInfo is rejected for a foreign route rather than aliasing it', () => {
  const adapter = createAdapter({ roster: () => ({ channels: [] }), resolveApiKey: async () => 'k' })
  try {
    adapter.providerInfo('deepseek-official')
    assert.fail('should have thrown')
  } catch (error) {
    assert.equal(error.code, 'NO_ADAPTER')
  }
})

test('listModels de-duplicates model ids across channels', async () => {
  const a = makeChannel({ id: 'a', models: [{ id: 'shared' }, { id: 'only-a' }] })
  const b = makeChannel({ id: 'b', priority: 5, models: [{ id: 'shared' }] })
  const adapter = createAdapter({ roster: () => ({ channels: [a, b] }), resolveApiKey: async () => 'k' })
  const models = await adapter.listModels()
  assert.deepEqual(models.map((m) => m.id), ['shared', 'only-a'])
  assert.ok(models.every((m) => m.provider === PROVIDER_ROUTE))
  assert.deepEqual(models[0].inputModalities, ['text'])
})

test('resolveModel reports the context window the channel declared', async () => {
  const adapter = createAdapter({
    roster: () => ({ channels: [makeChannel()] }),
    resolveApiKey: async () => 'k',
  })
  const info = await adapter.resolveModel(PROVIDER_ROUTE, 'model-a')
  assert.equal(info.context.contextWindow, 32000)
  assert.equal(info.inputModalities[0], 'text')
})

test('resolveModel omits context entirely when none was declared', async () => {
  const channel = makeChannel({ models: [{ id: 'model-a' }] })
  const adapter = createAdapter({ roster: () => ({ channels: [channel] }), resolveApiKey: async () => 'k' })
  const info = await adapter.resolveModel(PROVIDER_ROUTE, 'model-a')
  assert.equal(info.context, undefined, 'an absent capacity is not guessed')
})

// ── the happy path ──────────────────────────────────────────────────────────

test('a text answer yields a well-formed chunk sequence', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    body: textAnswer([{ content: 'Hello, ' }, { content: 'world.' }], { usage: { prompt_tokens: 11, completion_tokens: 3 } }),
  })
  try {
    const adapter = createAdapter({ roster: () => ({ channels: [makeChannel()] }), resolveApiKey: async () => 'k' })
    const { chunks, error } = await drain(adapter.stream(makeOptions()))
    assert.equal(error, undefined)
    assertProtocol(chunks)
    // One block: the deltas are folded into it and it closes with the full text.
    const starts = chunks.filter((c) => c.type === 'block-start')
    assert.equal(starts.length, 1)
    assert.equal(starts[0].blockType, 'text')
    const end = chunks.find((c) => c.type === 'block-end')
    assert.equal(end.block.text, 'Hello, world.')
    assert.deepEqual(chunks.find((c) => c.type === 'usage').usage, {
      inputTokens: 11,
      outputTokens: 3,
      totalTokens: 14,
    })
    assert.deepEqual(chunks.find((c) => c.type === 'finish').reason, { kind: 'stop' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a reasoning channel emits a reasoning block ahead of the text', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    body: textAnswer([{ reasoning_content: 'thinking' }, { content: 'answer' }]),
  })
  try {
    const adapter = createAdapter({ roster: () => ({ channels: [makeChannel()] }), resolveApiKey: async () => 'k' })
    const { chunks } = await drain(adapter.stream(makeOptions()))
    assertProtocol(chunks)
    const types = chunks.filter((c) => c.type === 'block-start').map((c) => c.blockType)
    assert.deepEqual(types, ['reasoning', 'text'])
    const ends = chunks.filter((c) => c.type === 'block-end')
    assert.equal(ends[0].block.type, 'reasoning')
    assert.equal(ends[0].block.text, 'thinking')
    assert.equal(ends[1].block.text, 'answer')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('the upstream request carries the attribution header and the key', async () => {
  const originalFetch = globalThis.fetch
  let seen
  globalThis.fetch = async (url, init) => {
    seen = { url, init }
    return { ok: true, body: textAnswer([{ content: 'ok' }]) }
  }
  try {
    const adapter = createAdapter({
      roster: () => ({ channels: [makeChannel({ headers: { 'x-deployment': 'abc' } })] }),
      resolveApiKey: async () => 'sk-test',
    })
    await drain(adapter.stream(makeOptions()))
    assert.equal(seen.url, 'https://alpha.example/v1/chat/completions')
    const headers = seen.init.headers
    assert.match(headers['user-agent'], /deepseek-harness/, 'attribution is mandatory')
    assert.equal(headers.authorization, 'Bearer sk-test')
    assert.equal(headers['x-deployment'], 'abc', 'deployment headers ride along')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('tool calls are forwarded as tool-call blocks with a stable id', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: true,
    body: textAnswer(
      [{ tool_calls: [{ index: 0, id: 'call_1', function: { name: 'lookup', arguments: '{"q":' } }] }],
      { finish: 'tool_calls' },
    ),
  })
  try {
    const adapter = createAdapter({ roster: () => ({ channels: [makeChannel()] }), resolveApiKey: async () => 'k' })
    const { chunks } = await drain(adapter.stream(makeOptions()))
    assertProtocol(chunks)
    assert.equal(chunks.find((c) => c.type === 'block-start').blockType, 'tool-call')
    const end = chunks.find((c) => c.type === 'block-end')
    assert.equal(end.block.id, 'call_1')
    assert.equal(end.block.name, 'lookup')
    assert.equal(end.block.arguments, '{"q":')
    assert.deepEqual(chunks.find((c) => c.type === 'finish').reason, { kind: 'tool-calls' })
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ── refusals ────────────────────────────────────────────────────────────────

test('an unknown model is refused before any request is made', async () => {
  let called = false
  const adapter = createAdapter({
    roster: () => ({ channels: [makeChannel()] }),
    resolveApiKey: async () => 'k',
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { called = true; return { ok: true, body: textAnswer([]) } }
  try {
    const { error } = await drain(adapter.stream(makeOptions({ model: 'nobody-has-it' })))
    assert.equal(error.code, 'UNKNOWN_MODEL')
    assert.equal(called, false, 'no request is wasted on a model nobody serves')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('stop is refused rather than silently ignored', async () => {
  const adapter = createAdapter({ roster: () => ({ channels: [makeChannel()] }), resolveApiKey: async () => 'k' })
  const { error } = await drain(adapter.stream(makeOptions({ stop: ['END'] })))
  assert.equal(error.code, 'UNSUPPORTED_OPTION')
})

test('an image-bearing request is refused, not degraded', async () => {
  let called = false
  const adapter = createAdapter({ roster: () => ({ channels: [makeChannel()] }), resolveApiKey: async () => 'k' })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { called = true; return { ok: true, body: textAnswer([]) } }
  try {
    const { error } = await drain(adapter.stream(makeOptions({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image' }] }],
    })))
    assert.equal(error.code, 'UNSUPPORTED_CONTENT')
    assert.equal(called, false, 'the picture is never sent as text-only')
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ── failover ────────────────────────────────────────────────────────────────

test('a failing channel hands the call to the next one', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url) => {
    calls += 1
    if (url.includes('alpha.example')) return { ok: false, status: 503, body: textAnswer([]) }
    return { ok: true, body: textAnswer([{ content: 'from beta' }]) }
  }
  try {
    const alpha = makeChannel({ id: 'alpha', priority: 10 })
    const beta = makeChannel({ id: 'beta', displayName: 'Beta', priority: 20 })
    const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
    const { chunks, error } = await drain(adapter.stream(makeOptions()))
    assert.equal(error, undefined, 'the caller never sees the first failure')
    assert.equal(calls, 2, 'the dead channel was tried, then the next one')
    assert.equal(chunks.find((c) => c.type === 'block-end').block.text, 'from beta')
    assert.equal(alpha.health.status, 'cooling', 'the dead channel is benched')
    assert.equal(beta.health.status, 'healthy')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('a quota failure benches the channel but lets a healthy one answer', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url) => {
    calls += 1
    // alpha reports a dead quota; beta is healthy. Both are visited: each
    // channel owns its own key, so alpha's quota says nothing about beta's.
    if (url.includes('alpha')) return { ok: false, status: 402, body: textAnswer([]) }
    return { ok: true, body: textAnswer([{ content: 'beta answer' }]) }
  }
  try {
    const alpha = makeChannel({ id: 'alpha', priority: 10 })
    const beta = makeChannel({ id: 'beta', priority: 20 })
    const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
    const { chunks, error } = await drain(adapter.stream(makeOptions()))
    assert.equal(error, undefined, 'the caller gets the answer, not the failure')
    assert.equal(calls, 2, 'the dead channel is tried, then the healthy one')
    assert.equal(chunks.find((c) => c.type === 'block-end').block.text, 'beta answer')
    assert.equal(alpha.health.status, 'exhausted', 'the channel is benched, not merely cooled')
    // A benched channel is out of rotation, so the very NEXT request skips it.
    const next = await drain(adapter.stream(makeOptions()))
    assert.equal(next.error, undefined)
    assert.equal(next.chunks.find((c) => c.type === 'block-end').block.text, 'beta answer')
    assert.equal(beta.health.status, 'healthy')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('every channel failing reports each of their codes', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => ({ ok: false, status: url.includes('alpha') ? 500 : 503, body: textAnswer([]) })
  try {
    const alpha = makeChannel({ id: 'alpha', priority: 10 })
    const beta = makeChannel({ id: 'beta', priority: 20 })
    const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
    const { error } = await drain(adapter.stream(makeOptions()))
    assert.match(error.message, /alpha: SERVER/)
    assert.match(error.message, /beta: SERVER/, 'both channels are reported, not just the first')
    assert.equal(alpha.health.status, 'cooling', 'a server error only cools the channel')
    assert.equal(beta.health.status, 'cooling')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('an auth failure benches its channel while another channel still serves', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url) => {
    calls += 1
    // alpha rejects the key. beta would work, and it is used — but alpha is
    // benched, so the second request never touches it again.
    if (url.includes('alpha')) return { ok: false, status: 401, body: textAnswer([]) }
    return { ok: true, body: textAnswer([{ content: 'beta answer' }]) }
  }
  try {
    const alpha = makeChannel({ id: 'alpha', priority: 10 })
    const beta = makeChannel({ id: 'beta', priority: 20 })
    const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
    const { chunks, error } = await drain(adapter.stream(makeOptions()))
    assert.equal(error, undefined)
    assert.equal(chunks.find((c) => c.type === 'block-end').block.text, 'beta answer')
    assert.equal(alpha.health.status, 'exhausted', 'the bad key benches that channel')

    calls = 0
    const second = await drain(adapter.stream(makeOptions()))
    assert.equal(second.error, undefined)
    assert.equal(calls, 1, 'only the healthy channel is contacted the second time')
    assert.equal(beta.health.status, 'healthy')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('all channels benched is reported instead of a bare unknown-model', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, body: textAnswer([{ content: 'ok' }]) })
  try {
    const alpha = makeChannel({ id: 'alpha' })
    const beta = makeChannel({ id: 'beta', priority: 20 })
    alpha.health.status = 'exhausted'
    beta.health.status = 'disabled'
    const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
    const { error } = await drain(adapter.stream(makeOptions()))
    assert.equal(error.code, 'TRANSPORT', 'not UNKNOWN_MODEL: the model exists, the channels do not')
    assert.match(error.message, /unavailable/)
    // The message must name each channel's state so a user can tell a short
    // network cooldown from a key that needs replacing.
    assert.match(error.message, /alpha=exhausted/)
    assert.match(error.message, /beta=disabled/)
    assert.match(error.message, /Cooling channels recover automatically/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('an all-cooling failure reports the remaining cooldown in seconds', async () => {
  const alpha = makeChannel({ id: 'alpha' })
  const beta = makeChannel({ id: 'beta', priority: 20 })
  recordFailure(alpha, 'TRANSPORT', Date.now())
  recordFailure(alpha, 'TRANSPORT', Date.now())
  recordFailure(beta, 'TRANSPORT', Date.now())
  recordFailure(beta, 'TRANSPORT', Date.now())
  const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
  const { error } = await drain(adapter.stream(makeOptions()))
  assert.equal(error.code, 'TRANSPORT')
  assert.match(error.message, /alpha=cooling\(\d+s left\)/)
  assert.match(error.message, /beta=cooling\(\d+s left\)/, 'both channels are named')
})

// ── abort ───────────────────────────────────────────────────────────────────

test('a caller abort stops the loop rather than trying every channel', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  let calls = 0
  globalThis.fetch = async (url, init) => {
    calls += 1
    controller.abort()
    // The adapter awaits `fetch`, which is where the abort surfaces.
    return { ok: false, status: 503, body: textAnswer([]) }
  }
  try {
    const alpha = makeChannel({ id: 'alpha', priority: 10 })
    const beta = makeChannel({ id: 'beta', priority: 20 })
    const adapter = createAdapter({ roster: () => ({ channels: [alpha, beta] }), resolveApiKey: async () => 'k' })
    const { chunks, error } = await drain(adapter.stream(makeOptions({ signal: controller.signal })))
    assert.equal(chunks.length, 0, 'nothing is delivered for an aborted step')
    assert.equal(errorCodeOf(error), 'ABORTED')
    assert.equal(calls, 1, 'the second channel is not tried after an abort')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('an aborted signal before the loop starts is still an abort', async () => {
  const originalFetch = globalThis.fetch
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  globalThis.fetch = async () => { calls += 1; return { ok: true, body: textAnswer([{ content: 'x' }]) } }
  try {
    const alpha = makeChannel()
    const adapter = createAdapter({ roster: () => ({ channels: [alpha] }), resolveApiKey: async () => 'k' })
    const { error } = await drain(adapter.stream(makeOptions({ signal: controller.signal })))
    assert.equal(error.code, 'ABORTED')
    assert.equal(calls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

// ── credentials ─────────────────────────────────────────────────────────────

test('a missing key fails the channel, not the whole call', async () => {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => {
    calls += 1
    return { ok: true, body: textAnswer([{ content: 'beta answer' }]) }
  }
  try {
    const alpha = makeChannel({ id: 'alpha', priority: 10 })
    const beta = makeChannel({ id: 'beta', priority: 20 })
    const adapter = createAdapter({
      roster: () => ({ channels: [alpha, beta] }),
      resolveApiKey: async (channel) => {
        if (channel.id === 'alpha') throw Object.assign(new Error('not set'), { code: 'MISSING_CREDENTIAL' })
        return 'sk-beta'
      },
    })
    const { chunks, error } = await drain(adapter.stream(makeOptions()))
    assert.equal(error, undefined)
    assert.equal(chunks.find((c) => c.type === 'block-end').block.text, 'beta answer')
    assert.equal(calls, 1, 'the unconfigured channel is never called over HTTP')
    assert.equal(alpha.health.status, 'exhausted', 'a missing key benches the channel')
  } finally {
    globalThis.fetch = originalFetch
  }
})
