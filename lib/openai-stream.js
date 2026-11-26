/**
 * dsh-free-lm-router — streaming SSE reader for OpenAI-compatible endpoints.
 *
 * Turns a `fetch` response body into the harness `StreamChunk` vocabulary.
 *
 * Two protocol facts drive the implementation:
 *
 *  1. SSE is `data:` lines terminated by a blank line, and the payload is
 *     `[DONE]` at the end. Nothing else carries meaning, so comments and lines
 *     without a `data:` prefix are skipped rather than parsed.
 *
 *  2. Content arrives incrementally, but the harness protocol needs blocks that
 *     open and close. A chunk carrying `delta.content` must be preceded by a
 *     `block-start` for that index and followed by a `block-end` — otherwise
 *     the `BlockAssembler` refuses to build the message. So this reader tracks
 *     which block indices are open and synthesizes those boundaries.
 *
 * The idle watchdog is an IDLE timeout, not a total timeout: a provider that
 * streams tokens steadily for ten minutes is healthy, while one that goes quiet
 * mid-answer is hung. This mirrors how `dsh-llm-deepseek` and `dsh-llm-pi-ai`
 * consume their upstreams.
 */

import { chunkToStreamChunks, normalizeFinishReason, normalizeUsage, parseSseData } from './openai-wire.js'

/** How long a channel may go without sending anything before it is hung. */
const DEFAULT_IDLE_TIMEOUT_MS = 300_000

/** A line the HTTP response body is split on. */
class LineBuffer {
  constructor() {
    this.pending = ''
  }
  /** Feed a decoded chunk, returning every complete line it completed. */
  push(text) {
    this.pending += text
    const lines = []
    let start = 0
    for (;;) {
      const breakAt = this.pending.indexOf('\n', start)
      if (breakAt === -1) break
      lines.push(this.pending.slice(start, breakAt))
      start = breakAt + 1
    }
    this.pending = this.pending.slice(start)
    return lines
  }
  /** The unterminated tail, if the stream ended without a final newline. */
  rest() {
    return this.pending
  }
}

/**
 * Read an OpenAI-compatible SSE body into harness chunks.
 *
 * @param body - the response body (a web `ReadableStream`).
 * @param options - `channelId` for diagnostics, `idleTimeoutMs`.
 * @returns an async generator of `StreamChunk`.
 */
export async function* readOpenAiStream(body, options = {}) {
  const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
    ? Math.min(options.idleTimeoutMs, 2_147_483_647)
    : DEFAULT_IDLE_TIMEOUT_MS

  // Open blocks, keyed by `<choice index>:<kind>` and carrying the harness
  // block index assigned to them. Keyed by kind because one payload can carry
  // two kinds for the same choice (see `emit`), and keyed by choice index
  // because a provider may number choices from anywhere.
  const openBlocks = new Map()
  const blockIndices = new Map()
  const blockSlots = new Set()
  // The content each open block has accumulated, so `block-end` can carry the
  // finished block rather than an empty shell. A provider that streams a whole
  // answer in one payload therefore produces one complete block, not a lossy
  // summary of it.
  const accumulators = new Map()
  let finishReason
  let usage
  let sawAnyChunk = false

  const decoder = new TextDecoder()
  const lines = new LineBuffer()

  /**
   * Yield the boundary chunks one parsed SSE payload implies.
   *
   * Returns true when the payload was the `[DONE]` terminator.
   */
  function* emit(payload) {
    if (payload === '[DONE]') return true
    const chunks = chunkToStreamChunks(payload)
    // A block is keyed by `index` AND `kind`, not by index alone. A single
    // payload can carry a reasoning delta and a content delta for the same
    // choice index — the provider's index counts choices, not blocks — so
    // keying on index alone would glue thinking and answer into one block and
    // the reasoning content would be silently dropped from the log.
    for (const chunk of chunks) {
      const slot = `${chunk.index}:${chunk.type.replace('-delta', '')}`
      if (blockSlots.has(slot)) continue
      blockSlots.add(slot)
      const blockIndex = blockSlots.size - 1
      const blockType = blockTypeFor(chunk)
      openBlocks.set(slot, blockType)
      blockIndices.set(slot, blockIndex)
      accumulators.set(slot, newAccumulator(blockType))
      // The harness numbers blocks by the adapter's own scheme, so the wire's
      // choice index is not forwarded: a channel starting its numbering at 1
      // would otherwise produce a gap the assembler rejects.
      yield { type: 'block-start', index: blockIndex, blockType }
    }
    for (const chunk of chunks) {
      const slot = `${chunk.index}:${chunk.type.replace('-delta', '')}`
      // Every delta is rewritten to the block index the reader assigned, so
      // downstream consumers only ever see the harness's own numbering.
      const blockIndex = blockIndices.get(slot)
      const rewritten = { ...chunk, index: blockIndex }
      accumulate(accumulators.get(slot), rewritten)
      yield rewritten
    }
    const choice = Array.isArray(payload.choices) ? payload.choices[0] : undefined
    const reason = choice?.finish_reason
    if (reason !== undefined && reason !== null) finishReason = normalizeFinishReason(reason)
    const reported = normalizeUsage(payload.usage)
    if (reported !== undefined) usage = reported
    return false
  }

  // The watchdog is armed on every received chunk and fires only when the
  // stream goes quiet. A `finally` clears it on every exit path, including a
  // throw or an early return from the consumer.
  let timer
  const watchdog = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`channel "${options.channelId ?? '?'}" stalled for ${idleTimeoutMs}ms`)), idleTimeoutMs)
  })
  try {
    const iterator = body.getReader()
    try {
      for (;;) {
        // Racing the watchdog against the read means a hung connection is
        // detected without a second timer that might outlive the stream.
        const result = await Promise.race([
          iterator.read(),
          watchdog,
        ])
        if (result.done === true) break
        sawAnyChunk = true
        const text = decoder.decode(result.value, { stream: true })
        for (const line of lines.push(text)) {
          const payload = parseSseData(line)
          if (payload === undefined) continue
          const done = (yield* emit(payload)) === true
          if (done) break
        }
      }
      // A final payload may arrive without a trailing newline; the decoder's
      // flush surfaces any truncated multi-byte sequence as a replacement char,
      // which is then parsed rather than silently dropped.
      const tail = decoder.decode()
      if (tail.length > 0) {
        for (const line of lines.push(tail)) {
          const payload = parseSseData(line)
          if (payload === undefined) continue
          const done = (yield* emit(payload)) === true
          if (done) break
        }
      }
      const rest = lines.rest()
      if (rest.length > 0) {
        const payload = parseSseData(rest)
        if (payload !== undefined) yield* emit(payload)
      }
    } finally {
      iterator.releaseLock?.()
    }
  } finally {
    clearTimeout(timer)
  }

  if (!sawAnyChunk) {
    // No bytes at all: the connection was refused or the stream was cut before
    // the first event. This is a transport failure, not an empty answer.
    throw new Error(`channel "${options.channelId ?? '?'}" closed before sending any data`)
  }

  // Close every open block. The `BlockAssembler` requires a `block-end` for
  // each `block-start`, so a block whose content already arrived is closed with
  // that content; one that was opened but never wrote is closed empty.
  for (const [slot, blockType] of openBlocks) {
    yield {
      type: 'block-end',
      index: blockIndices.get(slot),
      block: finishedBlockOf(accumulators.get(slot)) ?? emptyBlockOf(blockType),
    }
  }
  if (openBlocks.size === 0) {
    // A provider that reports only usage, with no content at all, has produced
    // an empty response — the harness turns this into `EMPTY_RESPONSE`.
    throw new Error(`channel "${options.channelId ?? '?'}" produced no content blocks`)
  }

  if (usage === undefined) {
    // No provider-reported usage: the token meter estimates it instead, and the
    // ledger records what it can. Zeroes are sent so the shape stays stable.
    usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
  }
  yield { type: 'usage', usage }
  yield {
    type: 'finish',
    reason: finishReason ?? { kind: 'stop' },
    // `replayState` is provider-private and optional. Leaving it undefined is
    // explicitly supported: the session log rebuilds the assistant turn from
    // the durable content blocks instead, which is correct for a text-only
    // channel that keeps no provider-side state.
  }
}

/** The harness block type one delta chunk belongs to. */
function blockTypeFor(chunk) {
  if (chunk === undefined) return 'text'
  if (chunk.type === 'reasoning-delta') return 'reasoning'
  if (chunk.type === 'tool-call-delta') return 'tool-call'
  return 'text'
}

/** A fresh accumulator for one block type. */
function newAccumulator(blockType) {
  if (blockType === 'reasoning') return { type: 'reasoning', text: '' }
  if (blockType === 'tool-call') return { type: 'tool-call', id: '', name: '', arguments: '' }
  return { type: 'text', text: '' }
}

/**
 * Fold one delta chunk into its block's accumulator.
 *
 * Tool-call identity arrives once, in the first delta for a call, and is
 * preserved from then on — a later delta that omits `id` must not blank it.
 */
function accumulate(acc, chunk) {
  if (acc === undefined) return
  if (acc.type === 'reasoning') {
    if (chunk.type === 'reasoning-delta') acc.text += chunk.text ?? ''
    return
  }
  if (acc.type === 'tool-call') {
    if (chunk.type === 'tool-call-delta') {
      // Identity is only ever set once: a provider that repeats the id on every
      // delta is describing the same call, not a new one.
      if (typeof chunk.id === 'string' && chunk.id.length > 0 && acc.id.length === 0) acc.id = chunk.id
      if (typeof chunk.name === 'string' && chunk.name.length > 0) acc.name += chunk.name
      if (typeof chunk.argumentsDelta === 'string') acc.arguments += chunk.argumentsDelta
    }
    return
  }
  if (chunk.type === 'text-delta') acc.text += chunk.text ?? ''
}

/**
 * The finished content block an accumulator carries, or `undefined` when it
 * never received a delta.
 *
 * A block that was opened but written to is closed with its content: the
 * `BlockAssembler` treats `block-end`'s block as the authoritative shape, so
 * returning an empty shell would silently discard a whole answer.
 */
function finishedBlockOf(acc) {
  if (acc === undefined) return undefined
  if (acc.type === 'reasoning') return acc.text.length > 0 ? acc : undefined
  if (acc.type === 'tool-call') return (acc.id.length > 0 || acc.name.length > 0 || acc.arguments.length > 0) ? acc : undefined
  return acc.text.length > 0 ? acc : undefined
}

/** An empty content block of the given type, used when nothing accumulated. */
function emptyBlockOf(blockType) {
  if (blockType === 'reasoning') return { type: 'reasoning', text: '' }
  if (blockType === 'tool-call') return { type: 'tool-call', id: '', name: '', arguments: '' }
  return { type: 'text', text: '' }
}
