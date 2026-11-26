/**
 * Live smoke test against a real keyless endpoint.
 *
 * This is the only test that talks to the internet, and it is deliberately not
 * part of the default suite: `node test/run.mjs` must stay runnable offline.
 * Run it by hand to confirm the whole stack — adapter, wire translation, SSE
 * reader — works against a real provider:
 *
 *   node test/live-smoke.mjs
 *
 * It targets OVHcloud AI Endpoints because that endpoint is ANONYMOUS: it needs
 * no key and no registration, so this test needs no secret to prove the plugin
 * can carry a real request. Exit code 0 means a real model answered.
 */

import assert from 'node:assert/strict'
import { createAdapter, PROVIDER_ROUTE } from '../lib/llm-adapter.js'
import { normalizeChannel } from '../lib/router.js'

/** The endpoint under test, and a model it serves without a credential. */
const BASE_URL = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1'
const MODEL = 'Meta-Llama-3_3-70B-Instruct'

const channel = normalizeChannel({
  id: 'ovh-live',
  displayName: 'OVHcloud AI (live)',
  baseURL: BASE_URL,
  // No apiKeyEnv: the anonymous tier.
  priority: 10,
  timeoutMs: 60_000,
  models: [{ id: MODEL, name: 'Llama 3.3 70B', contextWindow: 131072 }],
})

// The anonymous tier is rate limited per model, so a 429 here is a scheduling
// accident rather than a defect. It is reported and skipped, not failed.
const anonymousRateLimit = (error) => error?.code === 'RATE_LIMIT'

const adapter = createAdapter({
  roster: () => ({ channels: [channel] }),
  // The whole point: no key is available, and the adapter must cope.
  resolveApiKey: async () => undefined,
  onUsage: () => {},
  onChannelEvent: () => {},
  log: { warn: () => {} },
})

console.log(`live smoke: POST ${BASE_URL}/chat/completions  model=${MODEL}`)

const chunks = []
try {
  for await (const chunk of adapter.stream({
    provider: PROVIDER_ROUTE,
    model: MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: SMOKE OK' }] }],
    maxTokens: 16,
  })) {
    chunks.push(chunk)
  }
} catch (error) {
  if (anonymousRateLimit(error)) {
    console.log(`SKIP  the anonymous tier is rate limiting this IP right now (${error.message})`)
    console.log('      it allows ~2 requests/minute per model; retry in a minute')
    process.exit(0)
  }
  console.log(`FAIL  the request failed: ${error.code} ${error.message}`)
  process.exit(1)
}

// The chunk sequence is a protocol, so assert on it rather than on the text.
const types = chunks.map((c) => c.type)
const finish = chunks[chunks.length - 1]
console.log(`ok    ${chunks.length} chunks: ${types.slice(0, 6).join(' -> ')}${types.length > 6 ? ' -> …' : ''}`)

assert.equal(finish.type, 'finish', 'the stream ends with a finish chunk')
assert.equal(types.filter((t) => t === 'finish').length, 1, 'exactly one finish')
assert.ok(types.includes('usage'), 'the provider reported usage')

const text = chunks
  .filter((c) => c.type === 'text-delta')
  .map((c) => c.text)
  .join('')
console.log(`ok    assembled text: ${JSON.stringify(text.slice(0, 120))}`)

const usage = chunks.find((c) => c.type === 'usage').usage
console.log(`ok    usage: ${JSON.stringify(usage)}`)

// The harness's own assembler is the real judge of our block boundaries.
const { BlockAssembler } = await import(
  'file:///C:/Users/lenovo/Documents/deepseek-harness/default-workspace/_tools/asar/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js'
).catch(() => ({ BlockAssembler: null }))

if (BlockAssembler !== null) {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) {
    if (chunk.type !== 'finish') assembler.push(chunk)
  }
  const blocks = assembler.blocks()
  console.log(`ok    the harness assembler built ${blocks.length} block(s): ${blocks.map((b) => b.type).join(', ')}`)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, 'text')
  assert.equal(blocks[0].text, text, 'the assembled block matches the deltas')
}

console.log('\nLIVE SMOKE OK — a real keyless model answered through the adapter')
