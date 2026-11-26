/**
 * dsh-free-lm-router — wire protocol tests.
 *
 * The request direction is where a silent corruption would occur: a message
 * translated wrongly produces a confident answer to the wrong question, with
 * nothing anywhere reporting an error. So these tests assert on the exact
 * request body, not on "it contains the text".
 */

import assert from 'node:assert/strict'
import { translateMessages, translateTools, buildChatCompletionRequest, flattenContent, chunkToStreamChunks, normalizeUsage, normalizeFinishReason, parseSseData } from '../lib/openai-wire.js'

/** A channel the request builder accepts. */
const channel = {
  id: 'alpha',
  baseURL: 'https://alpha.example/v1',
  timeoutMs: 120000,
  headers: {},
}

// ── request direction ──────────────────────────────────────────────────────

test('a text-only request flattens content blocks into strings', () => {
  const messages = translateMessages([
    { role: 'user', content: [{ type: 'text', text: 'first' }, { type: 'text', text: 'second' }] },
  ])
  assert.deepEqual(messages, [{ role: 'user', content: 'first\n\nsecond' }])
})

test('a string message passes through unchanged', () => {
  assert.deepEqual(translateMessages([{ role: 'user', content: 'plain' }]), [{ role: 'user', content: 'plain' }])
})

test('a message with no textual content is dropped, not sent empty', () => {
  // An image-only user message would otherwise reach the provider as an empty
  // turn, which several gateways reject outright.
  const messages = translateMessages([{ role: 'user', content: [{ type: 'image' }] }])
  assert.deepEqual(messages, [])
})

test('an assistant turn carries both its text and its tool calls', () => {
  // Dropping either side would leave the provider seeing a question with no
  // preceding tool round-trip, and it would re-ask what was already answered.
  const messages = translateMessages([{
    role: 'assistant',
    content: [
      { type: 'text', text: 'let me look' },
      { type: 'tool-call', id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    ],
  }])
  assert.deepEqual(messages, [{
    role: 'assistant',
    content: 'let me look',
    tool_calls: [{
      id: 'call_1',
      type: 'function',
      function: { name: 'lookup', arguments: '{"q":"x"}' },
    }],
  }])
})

test('tool arguments stay a JSON string, never a parsed object', () => {
  // The provider validates the wire shape, where `arguments` is a string. A
  // parsed object would be rejected, and re-stringifying it would corrupt any
  // member order the model chose.
  const messages = translateMessages([{
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'c', name: 'f', arguments: '{"b":1,"a":2}' }],
  }])
  assert.equal(messages[0].tool_calls[0].function.arguments, '{"b":1,"a":2}')
})

test('a tool result maps to the tool role with its call id', () => {
  const messages = translateMessages([
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'result' }] },
  ])
  assert.deepEqual(messages, [{ role: 'tool', tool_call_id: 'call_1', content: 'result' }])
})

test('a tool result with no call id is dropped rather than guessed', () => {
  const messages = translateMessages([{ role: 'tool', content: 'orphan' }])
  assert.deepEqual(messages, [])
})

test('an empty tool result is dropped, not sent blank', () => {
  const messages = translateMessages([
    { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '' }] },
  ])
  assert.deepEqual(messages, [])
})

test('a developer message folds into the system role', () => {
  const messages = translateMessages([{ role: 'developer', content: 'rules' }])
  assert.deepEqual(messages, [{ role: 'system', content: 'rules' }])
})

test('an unknown role is skipped rather than guessed at', () => {
  const messages = translateMessages([{ role: 'narrator', content: 'once upon a time' }])
  assert.deepEqual(messages, [])
})

test('the request body is built with stream always on and no trailing slash', () => {
  const { url, body } = buildChatCompletionRequest(channel, {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0.3,
    maxTokens: 256,
  })
  assert.equal(url, 'https://alpha.example/v1/chat/completions')
  assert.equal(body.model, 'm')
  assert.equal(body.stream, true)
  assert.equal(body.temperature, 0.3)
  assert.equal(body.max_tokens, 256)
  // `tools` is absent rather than empty: `tools: []` is rejected by some
  // gateways and accepted by others, so omission is the portable spelling.
  assert.equal('tools' in body, false)
})

test('tools are translated to function form with an empty schema when absent', () => {
  const translated = translateTools([
    { name: 'lookup', description: 'find it', parameters: { type: 'object' } },
    { name: 'noargs' },
  ])
  assert.equal(translated.length, 2)
  assert.equal(translated[0].type, 'function')
  assert.equal(translated[0].function.name, 'lookup')
  assert.deepEqual(translated[0].function.parameters, { type: 'object' })
  assert.deepEqual(translated[1].function.parameters, {})
})

test('an empty or unusable tool list yields undefined so the field is omitted', () => {
  assert.equal(translateTools([]), undefined)
  assert.equal(translateTools(undefined), undefined)
  assert.equal(translateTools([{ description: 'no name' }]), undefined)
})

test('flattenContent joins text blocks with a blank line', () => {
  assert.equal(flattenContent([{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]), 'a\n\nb')
  assert.equal(flattenContent('raw'), 'raw')
  assert.equal(flattenContent([{ type: 'image' }]), undefined)
  assert.equal(flattenContent(undefined), undefined)
})

// ── response direction ─────────────────────────────────────────────────────

test('a content delta becomes one text chunk', () => {
  assert.deepEqual(chunkToStreamChunks({ choices: [{ delta: { content: 'hi' } }] }), [
    { type: 'text-delta', index: 0, text: 'hi' },
  ])
})

test('reasoning and content in one payload both translate', () => {
  // A single payload carrying both is common, and keying blocks by choice index
  // alone would glue them together and lose the reasoning.
  const chunks = chunkToStreamChunks({ choices: [{ delta: { reasoning_content: 't', content: 'a' } }] })
  assert.deepEqual(chunks.map((c) => c.type), ['reasoning-delta', 'text-delta'])
})

test('a usage-only chunk yields no content chunks', () => {
  // Providers report usage in a trailing payload with an empty choices array.
  assert.deepEqual(chunkToStreamChunks({ choices: [], usage: { prompt_tokens: 1 } }), [])
})

test('a tool-call delta keeps its id, name and arguments', () => {
  const chunks = chunkToStreamChunks({
    choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a"' } }] } }],
  })
  assert.deepEqual(chunks, [{
    type: 'tool-call-delta',
    index: 0,
    id: 'c1',
    name: 'f',
    argumentsDelta: '{"a"',
  }])
})

test('every stream chunk satisfies the DSH assistant-stream contract', () => {
  // DSH's AssistantStreamAccumulator.push rejects a chunk when:
  //   * its JSON round-trip loses information (a literal `undefined` is the
  //     classic trap: JSON.stringify drops the key), or
  //   * a tool-call-delta's `id` is not a string, or
  //   * a tool-call-delta carries a `name` that is not a string, or
  //   * `argumentsDelta` is not a string.
  // Reasoning-heavy providers split one tool call across deltas (name first,
  // then arguments-only), which used to leave the id missing on later deltas.
  const payloads = [
    { choices: [{ delta: { content: 'OK' } }] },
    { choices: [{ delta: { reasoning_content: 'hmm' } }] },
    // first delta: name, but no id
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'f', arguments: '' } }] } }] },
    // later delta: arguments, but neither id nor name
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"a":1}' } }] } }] },
    // full first delta
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{}' } }] } }] },
    // empty-string provider id must not survive
    { choices: [{ delta: { tool_calls: [{ index: 2, id: '', function: { arguments: '{}' } }] } }] },
  ]
  for (const payload of payloads) {
    for (const chunk of chunkToStreamChunks(payload)) {
      const json = JSON.stringify(chunk)
      assert.deepEqual(JSON.parse(json), chunk, `chunk lost data in JSON round-trip: ${json}`)
      if (chunk.type === 'tool-call-delta') {
        assert.equal(typeof chunk.id, 'string', `tool-call-delta id must be a string: ${json}`)
        assert.ok(chunk.id.length > 0, `tool-call-delta id must be non-empty: ${json}`)
        if (Object.hasOwn(chunk, 'name')) assert.equal(typeof chunk.name, 'string', `tool-call-delta name must be a string: ${json}`)
        assert.equal(typeof chunk.argumentsDelta, 'string', `tool-call-delta argumentsDelta must be a string: ${json}`)
        assert.ok(Number.isSafeInteger(chunk.index) && chunk.index >= 0, `tool-call-delta index must be a non-negative safe integer: ${json}`)
      }
    }
  }
})

test('a tool-call delta without a provider id gets a stable synthesized id', () => {
  // The same logical call split across deltas must keep ONE id, so the
  // accumulator groups the deltas into a single tool call.
  const first = chunkToStreamChunks({
    choices: [{ delta: { tool_calls: [{ index: 3, function: { name: 'lookup', arguments: '' } }] } }],
  })
  const later = chunkToStreamChunks({
    choices: [{ delta: { tool_calls: [{ index: 3, function: { arguments: '{"q":"x"}' } }] } }],
  })
  assert.equal(first.length, 1)
  assert.equal(later.length, 1)
  assert.equal(first[0].id, 'call_3')
  assert.equal(later[0].id, 'call_3')
  assert.equal(first[0].name, 'lookup')
  assert.equal(Object.hasOwn(later[0], 'name'), false)
})

test('a tool-call delta with no id or arguments is dropped', () => {
  assert.deepEqual(chunkToStreamChunks({ choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }), [])
})

test('usage is normalized across the provider spellings', () => {
  assert.deepEqual(normalizeUsage({ prompt_tokens: 10, completion_tokens: 5 }), {
    inputTokens: 10,
    outputTokens: 5,
    totalTokens: 15,
  })
  // Cache fields use several spellings across gateways; all of them land in
  // the same harness field so the ledger does not depend on which one a
  // provider happened to send.
  assert.deepEqual(normalizeUsage({
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 3,
    cache_creation_input_tokens: 2,
  }), {
    inputTokens: 10,
    outputTokens: 5,
    cacheReadTokens: 3,
    cacheWriteTokens: 2,
    totalTokens: 15,
  })
})

test('a negative token count is refused rather than read as zero', () => {
  // A negative count would make the ledger's totals drift backwards, which is
  // how a reporting bug becomes "the user has unlimited tokens".
  assert.equal(normalizeUsage({ prompt_tokens: -5 }), undefined)
  assert.equal(normalizeUsage({ prompt_tokens: 10, completion_tokens: -1 }), undefined)
  // A genuinely zero count is still a count, and is kept.
  assert.equal(normalizeUsage({ completion_tokens: 0 }).outputTokens, 0)
  assert.equal(normalizeUsage(undefined), undefined)
  assert.equal(normalizeUsage('nonsense'), undefined)
})

test('a finish reason maps onto the harness vocabulary', () => {
  assert.deepEqual(normalizeFinishReason('stop'), { kind: 'stop' })
  assert.deepEqual(normalizeFinishReason('tool_calls'), { kind: 'tool-calls' })
  assert.deepEqual(normalizeFinishReason('function_call'), { kind: 'tool-calls' })
  assert.deepEqual(normalizeFinishReason('length'), { kind: 'max-tokens' })
  // An unrecognized reason is still a completion: treating it as a stop keeps
  // the call usable when a gateway adds a new spelling.
  assert.deepEqual(normalizeFinishReason('something-new'), { kind: 'stop' })
  assert.deepEqual(normalizeFinishReason(undefined), { kind: 'stop' })
})

test('sse parsing accepts payloads, skips noise, and reads the terminator', () => {
  assert.deepEqual(parseSseData('data: {"a":1}'), { a: 1 })
  assert.equal(parseSseData('data: [DONE]'), '[DONE]')
  // A comment, a blank line and a non-data line all carry no event.
  assert.equal(parseSseData(': keep-alive'), undefined)
  assert.equal(parseSseData('event: message'), undefined)
  assert.equal(parseSseData('data:'), undefined)
  assert.equal(parseSseData(''), undefined)
  // Malformed JSON is skipped rather than thrown on: one bad payload from a
  // gateway must not kill an otherwise healthy stream.
  assert.equal(parseSseData('data: {not json'), undefined)
})
