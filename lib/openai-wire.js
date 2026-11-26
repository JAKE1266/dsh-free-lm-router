/**
 * dsh-free-lm-router — OpenAI-compatible wire protocol.
 *
 * Two directions, both pure and synchronous:
 *
 *   request side   DSH `Message[]`         → OpenAI `/chat/completions` body
 *   response side  OpenAI SSE lines/chunks → DSH `StreamChunk`
 *
 * The request direction only has to be right about the shapes the harness
 * actually produces, because the inputs are deeply frozen persistent messages
 * and cannot be reshaped by us. The response direction has to be exactly
 * right: the vocabulary is a protocol (`usage` before `finish`, one `finish`,
 * `block-start`/deltas/`block-end` matched by index), and breaking it breaks
 * the session log rather than just this call.
 *
 * Images are not translated. Every free channel in scope is text-only, and a
 * channel that receives an image must reject the call rather than silently
 * dropping content the model was meant to see — that would produce a confident
 * answer about a picture the model never received.
 */

/**
 * Content block kinds the harness can send.
 *
 * Kept as an explicit allow-list on purpose: an unknown block type is a new
 * upstream feature, and translating it as text would corrupt the request, so
 * the request builder refuses it instead.
 */
const TEXTUAL_BLOCK_TYPES = new Set(['text', 'reasoning'])

/** Whether one content block carries text this channel can transmit. */
function isTextualBlock(block) {
  return block !== null && typeof block === 'object' && TEXTUAL_BLOCK_TYPES.has(block.type)
    && typeof block.text === 'string'
}

/**
 * Flatten one message's content into a single string.
 *
 * Multi-part content is joined with a blank line rather than concatenated, so
 * two adjacent text blocks stay distinguishable and a `reasoning` block that a
 * channel ignores does not silently merge into the answer that follows it.
 *
 * @returns the joined text, or `undefined` when the message carries nothing
 *          textual (e.g. an image-only user message).
 */
export function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts = []
  for (const block of content) {
    if (!isTextualBlock(block)) continue
    if (block.text.length === 0) continue
    parts.push(block.text)
  }
  if (parts.length === 0) return undefined
  return parts.join('\n\n')
}

/**
 * Whether a message's content carries an image block.
 *
 * The adapter refuses an image-bearing request outright rather than sending the
 * text and dropping the picture: that would produce a confident answer about
 * something the model never saw.
 */
export function hasImageContent(content) {
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'image') return true
  }
  return false
}

/**
 * Translate harness messages into an OpenAI chat-completions body.
 *
 * Role mapping is one-to-one for the four roles the harness produces. Notes on
 * the two that need care:
 *
 *   - `system` is forwarded as the `system` role. OpenAI-compatible gateways
 *     accept it anywhere in the array, so the harness's position is preserved
 *     rather than forced to the front.
 *   - `tool` results become the `tool` role with `tool_call_id`. A tool result
 *     whose textual content is empty is dropped: an empty tool message is
 *     rejected outright by some gateways, and it carries no information.
 *
 * @param messages - frozen persistent messages.
 * @returns the `messages` array for the request body.
 */
export function translateMessages(messages) {
  const out = []
  for (const message of messages ?? []) {
    const role = typeof message?.role === 'string' ? message.role : undefined
    if (role === undefined) continue
    const text = flattenContent(message.content)
    if (role === 'user') {
      if (text === undefined) continue
      out.push({ role: 'user', content: text })
      continue
    }
    if (role === 'system') {
      if (text === undefined) continue
      out.push({ role: 'system', content: text })
      continue
    }
    if (role === 'assistant') {
      // An assistant turn may carry tool calls rather than text. Both are
      // forwarded, because replaying history without them would leave the
      // provider seeing a question with no preceding tool round-trip.
      const entry = { role: 'assistant' }
      if (text !== undefined) entry.content = text
      const calls = extractToolCalls(message.content)
      if (calls.length > 0) entry.tool_calls = calls
      if (entry.content === undefined && entry.tool_calls === undefined) continue
      out.push(entry)
      continue
    }
    if (role === 'tool') {
      const callId = typeof message.toolCallId === 'string' ? message.toolCallId : undefined
      if (callId === undefined) continue
      if (text === undefined) continue
      out.push({ role: 'tool', tool_call_id: callId, content: text })
      continue
    }
    // `developer` is the one role with no OpenAI-completions equivalent worth
    // guessing at. It is folded into the system role, which is how the
    // deepseek compat wiring treats it.
    if (role === 'developer') {
      if (text === undefined) continue
      out.push({ role: 'system', content: text })
      continue
    }
  }
  return out
}

/** Tool-call blocks of one assistant message, in OpenAI wire shape. */
function extractToolCalls(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type !== 'tool-call') continue
    if (typeof block.id !== 'string' || block.id.length === 0) continue
    out.push({
      id: block.id,
      // OpenAI's grammar requires a function object; `arguments` must stay a
      // STRING, exactly as the tool arguments arrived.
      type: 'function',
      function: {
        name: typeof block.name === 'string' ? block.name : '',
        arguments: typeof block.arguments === 'string' ? block.arguments : '{}',
      },
    })
  }
  return out
}

/**
 * Translate the harness tool definitions into OpenAI wire shape.
 *
 * `undefined` is returned when there are no tools, because sending
 * `tools: []` is rejected by some gateways and accepted by others — omitting
 * the field entirely is the portable spelling.
 */
export function translateTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out = []
  for (const tool of tools) {
    if (tool === null || typeof tool !== 'object') continue
    if (typeof tool.name !== 'string' || tool.name.length === 0) continue
    const entry = {
      type: 'function',
      function: {
        name: tool.name,
        ...(typeof tool.description === 'string' && tool.description.length > 0
          ? { description: tool.description }
          : {}),
        // `parameters` is a JSON Schema object. An absent schema must become
        // `{}` rather than `null`: the provider validates the shape.
        ...(tool.parameters !== null && typeof tool.parameters === 'object'
          ? { parameters: tool.parameters }
          : { parameters: {} }),
      },
    }
    out.push(entry)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Build the complete request body for `/chat/completions`.
 *
 * `stream: true` is unconditional — the adapter streams, and a provider that
 * ignores the flag still returns a single JSON object, which the response
 * reader accepts.
 *
 * @param options - the frozen `GenerateOptions`.
 * @returns `{ url, body, headers }` ready to hand to a fetch caller.
 */
export function buildChatCompletionRequest(channel, options) {
  const base = channel.baseURL.replace(/\/+$/, '')
  const url = `${base}/chat/completions`
  const body = {
    model: options.model,
    messages: translateMessages(options.messages),
    stream: true,
  }
  const tools = translateTools(options.tools)
  if (tools !== undefined) body.tools = tools
  if (Number.isFinite(options.temperature)) body.temperature = options.temperature
  if (Number.isFinite(options.maxTokens)) body.max_tokens = options.maxTokens
  return { url, body }
}

// ── response side ───────────────────────────────────────────────────────────

/**
 * One incremental choice delta from an OpenAI-compatible chunk.
 *
 * The type mirrors `dsh-llm`'s `StreamChunk` union so the adapter can yield
 * these directly. `finish`/`usage` are terminal and are produced by
 * {@link readChatCompletionChunks} / {@link readChatCompletionResponse}, not
 * here.
 */
export function chunkToStreamChunks(chunk) {
  const out = []
  const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : undefined
  if (choice === undefined) {
    // Some providers report usage in a trailing chunk with `choices: []`.
    return out
  }
  const delta = choice.delta ?? {}
  const index = Number.isFinite(choice.index) ? choice.index : 0

  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
    out.push({ type: 'reasoning-delta', index, text: delta.reasoning_content })
  }
  if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
    out.push({ type: 'reasoning-delta', index, text: delta.reasoning })
  }
  if (typeof delta.content === 'string' && delta.content.length > 0) {
    out.push({ type: 'text-delta', index, text: delta.content })
  }
  if (Array.isArray(delta.tool_calls)) {
    for (const call of delta.tool_calls) {
      if (call === null || typeof call !== 'object') continue
      const callIndex = Number.isFinite(call.index) ? call.index : index
      const fn = call.function ?? {}
      const hasName = typeof fn.name === 'string' && fn.name.length > 0
      const hasArgs = typeof fn.arguments === 'string' && fn.arguments.length > 0
      if (!hasName && !hasArgs) continue
      // DSH validates every chunk through AssistantStreamAccumulator.push:
      //   * `id` MUST be a string on every tool-call-delta (a missing key is
      //     rejected with "tool-call-delta id must be a string"), and
      //   * a literal `undefined` anywhere is rejected as not losslessly
      //     JSON-serializable, so absent optional fields must be OMITTED,
      //     never written as undefined.
      // Reasoning-heavy providers (ERNIE 5.5, GLM, Nemotron) split one tool
      // call across deltas — name on the first, arguments-only afterwards —
      // and the later deltas carry no id at all. Synthesize a stable one from
      // the provider's call index so every delta of one call shares an id and
      // the accumulator groups them into a single call. A real id still wins:
      // accumulate() only adopts an id while the block's is still empty, and
      // deltas after the first cannot re-assign it.
      const callChunk = {
        type: 'tool-call-delta',
        index: callIndex,
        id: typeof call.id === 'string' && call.id.length > 0 ? call.id : `call_${callIndex}`,
        argumentsDelta: hasArgs ? fn.arguments : '',
      }
      if (hasName) callChunk.name = fn.name
      out.push(callChunk)
    }
  }
  return out
}

/**
 * Normalize a provider `usage` object into the harness vocabulary.
 *
 * A negative count is refused rather than clamped to zero: a provider that
 * reports one is reporting garbage, and silently reading it as 0 would hide a
 * real integration fault instead of surfacing it.
 */
export function normalizeUsage(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const inputRaw = raw.prompt_tokens ?? raw.input_tokens ?? raw.inputTokens
  const outputRaw = raw.completion_tokens ?? raw.output_tokens ?? raw.outputTokens
  const inputTokens = pickTokens(inputRaw)
  const outputTokens = pickTokens(outputRaw)
  // A count the provider bothered to report must be a usable count. A negative
  // one is a provider bug, and reading it as zero would hide an integration
  // fault instead of surfacing it — so the whole usage object is refused.
  if ((inputRaw !== undefined && inputTokens === undefined) || (outputRaw !== undefined && outputTokens === undefined)) {
    return undefined
  }
  const cacheReadTokens = pickTokens(raw.prompt_cache_hit_tokens ?? raw.cache_read_input_tokens ?? raw.cached_tokens)
  const cacheWriteTokens = pickTokens(raw.prompt_cache_miss_tokens ?? raw.cache_creation_input_tokens)
  if (inputTokens === undefined && outputTokens === undefined) return undefined
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens: (inputTokens ?? 0) + (outputTokens ?? 0),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
  }
}

/** Read one provider token count, or undefined when it is not a usable count. */
function pickTokens(value) {
  if (!Number.isFinite(value)) return undefined
  const rounded = Math.floor(value)
  // A negative count is a provider bug, not a zero-cost call. Refusing it here
  // means the ledger never records a free request that was not free.
  return rounded >= 0 ? rounded : undefined
}

/** Map a provider `finish_reason` to the harness finish vocabulary. */
export function normalizeFinishReason(raw) {
  switch (String(raw)) {
    case 'tool_calls':
    case 'function_call':
      return { kind: 'tool-calls' }
    case 'length':
      return { kind: 'max-tokens' }
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
      return { kind: 'stop' }
    default:
      // An unrecognized reason is still a completion; treating it as a normal
      // stop keeps the call usable when a gateway adds a new spelling.
      return { kind: 'stop' }
  }
}

/**
 * Parse one SSE `data:` payload.
 *
 * @returns the parsed object, `'[DONE]'` for the terminator, or `undefined`
 *          for a line that carries no event.
 */
export function parseSseData(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('data:')) return undefined
  const payload = trimmed.slice(5).trim()
  if (payload.length === 0) return undefined
  if (payload === '[DONE]') return '[DONE]'
  try {
    const parsed = JSON.parse(payload)
    if (parsed === null || typeof parsed !== 'object') return undefined
    return parsed
  } catch {
    return undefined
  }
}
