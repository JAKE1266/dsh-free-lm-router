/**
 * dsh-free-lm-router — the LLM adapter that turns free OpenAI-compatible
 * endpoints into first-class DSH models.
 *
 * Shape of the problem:
 *
 *   - `ctx.llm` only accepts calls for provider routes an adapter registered.
 *     One route is enough: `free-lm-pool`, with every channel's models offered
 *     under it. Model ids are unique across channels (a collision means one
 *     channel is permanently shadowed, which `apply` rejects), so the route can
 *     pick a channel per request instead of per registration.
 *
 *   - The route must survive configuration edits. `handle.replace()` swaps the
 *     route set atomically, so a channel added to `cordis.yml` shows up in the
 *     model selector without a restart.
 *
 *   - A dead channel must not fail the call. The adapter tries the next
 *     selectable channel in priority order and only surfaces a failure when
 *     every candidate is exhausted.
 *
 * The `LlmAdapter` base class is deliberately NOT extended. It ships no
 * protocol helper this adapter needs, and inheriting binds us to a base whose
 * shape may shift between releases. A plain object satisfying the same contract
 * is equivalent — `prepareRoutes` only calls the methods, it never inspects
 * the prototype — and it cannot be broken by an upstream base-class change.
 */

import { attributionHeaders } from './attribution.js'
import { buildChatCompletionRequest, hasImageContent } from './openai-wire.js'
import { readOpenAiStream } from './openai-stream.js'
import { BENCH_CODES, planForModel, recordFailure, recordSuccess } from './router.js'

/** The single provider route name this adapter owns. */
export const PROVIDER_ROUTE = 'free-lm-pool'

/**
 * Failure codes the harness defines and consumers route on.
 *
 * Only these spellings are used. A novel code is not merely unhelpful — the
 * harness's default retry policy (`retry-policy.js:16-22`) only retries the
 * five codes it names, so a private code silently opts a channel out of the
 * retry the caller would otherwise get, and non-`LlmError` throws are normalized
 * to `UNKNOWN` by `normalizeLlmFailure`, losing the distinction we need.
 */
const Code = {
  NO_ADAPTER: 'NO_ADAPTER',
  UNKNOWN_MODEL: 'UNKNOWN_MODEL',
  UNSUPPORTED_OPTION: 'UNSUPPORTED_OPTION',
  UNSUPPORTED_CONTENT: 'UNSUPPORTED_CONTENT',
  MISSING_CREDENTIAL: 'MISSING_CREDENTIAL',
  INVALID_CREDENTIAL: 'INVALID_CREDENTIAL',
  AUTH: 'AUTH',
  RATE_LIMIT: 'RATE_LIMIT',
  QUOTA: 'QUOTA',
  SERVER: 'SERVER',
  TIMEOUT: 'TIMEOUT',
  TRANSPORT: 'TRANSPORT',
  ABORTED: 'ABORTED',
  STREAM_CLOSED: 'STREAM_CLOSED',
  EMPTY_RESPONSE: 'EMPTY_RESPONSE',
}

/**
 * Codes that mean "this channel is benched, not merely cooled".
 *
 * A quota exhausted, a rejected key, and a key that was never stored are states
 * only a human can change, so the channel is taken out of rotation rather than
 * re-probed after a cooldown. It never stops the failover loop: every channel
 * owns its own key, so the next channel may well work.
 *
 * Re-exported from the router rather than redeclared here, so the health
 * vocabulary has exactly one owner.
 */
export { BENCH_CODES }

/** Map an upstream HTTP status onto the harness failure vocabulary. */
function codeForStatus(status) {
  if (status === 401 || status === 403 || status === 407) return Code.AUTH
  if (status === 402) return Code.QUOTA
  if (status === 429) return Code.RATE_LIMIT
  if (status >= 500) return Code.SERVER
  if (status === 408 || status === 504) return Code.TIMEOUT
  if (status === 400 || status === 404 || status === 405 || status === 422) return Code.INVALID_REQUEST
  return Code.TRANSPORT
}

/**
 * A local stand-in for the harness `LlmError`.
 *
 * The real class is exported by `@deepseek-ai/dsh-llm`, which this package does
 * not depend on at runtime — a dependency would only resolve when the consuming
 * profile happens to expose it, and a failed top-level import throws while the
 * module is being evaluated, before cordis calls `apply`.
 *
 * Getting the SHAPE right is not optional, and this was measured against the
 * real service rather than inferred. When an adapter throws, the service runs
 * the value through `normalizeLlmFailure`, whose rule is:
 *
 *   - a `HarnessError` instance keeps its `code`;
 *   - anything else is reduced to `{ message, code: 'UNKNOWN' }`;
 *   - EXCEPT that a FOREIGN error keeps its own `code` when it also carries an
 *     own-data `failure` property whose `code` is a non-empty string equal to
 *     that error's own `code`.
 *
 * Without the matching `failure` snapshot every error this adapter raises
 * arrives at the caller as `UNKNOWN` — so a quota failure, a rejected key and a
 * cancelled step would all look identical, and the caller could not switch on
 * any of them. `failure` is therefore built here, mirroring the real class's
 * frozen envelope (`{ message, code, status? }`).
 *
 * @param code - one of {@link Code}.
 */
export function llmError(message, code, options) {
  const error = new Error(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
  error.name = 'LlmError'
  error.code = code
  if (options?.status !== undefined) error.status = options.status
  // Own data properties, not accessors: the normalizer reads them with
  // `Object.getOwnPropertyDescriptor` and refuses anything it cannot detach.
  error.failure = Object.freeze({
    message,
    code,
    ...(options?.status !== undefined ? { status: options.status } : {}),
  })
  return error
}

/** The stable failure code off an error, whatever produced it. */
export function errorCodeOf(error) {
  const code = error?.code
  if (typeof code === 'string' && code.length > 0) return code
  return Code.TRANSPORT
}

/** A one-line description safe for logs and for a 500 response body. */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * The adapter object handed to `ctx.llm.registerAdapter`.
 *
 * Every method is synchronous except `listModels`; none of them touch the
 * network. The only I/O is inside `stream`, which is what keeps `resolveModel`
 * cheap enough for the settings UI to call per render.
 */
export function createAdapter({ roster, resolveApiKey, onUsage, onChannelEvent, log }) {
  /** The channel that owns `model`, resolved from the current roster. */
  const findOwner = (model) => {
    const owner = roster().channels.find((channel) => channel.models.some((m) => m.id === model))
    if (owner === undefined) {
      throw llmError(`free-lm-router owns no channel for model "${model}"`, Code.UNKNOWN_MODEL)
    }
    return owner
  }

  return {
    providerInfo(provider) {
      // `prepareRoutes` asserts `info.id === provider`; a mismatch here is a
      // hard load failure, so it is spelled out rather than derived.
      if (provider !== PROVIDER_ROUTE) {
        throw llmError(`free-lm-router does not own provider "${provider}"`, Code.NO_ADAPTER)
      }
      return { id: PROVIDER_ROUTE, name: 'Free LM Pool' }
    },

    /**
     * The provider-owned retry policy.
     *
     * `undefined` is returned deliberately: the adapter already fails over
     * between channels, which is strictly better than retrying the same dead
     * endpoint, and the service falls back to the normal default for anything
     * this route does not override.
     */
    providerRetryPolicy() {
      return undefined
    },

    /**
     * Image pricing is declared nowhere: every channel we support is text-only,
     * and the token meter's own heuristic is the right fallback for those.
     */
    imageRequestPricing() {
      return undefined
    },

    /**
     * The model catalog shown in the GUI.
     *
     * Every claimed model id is advertised, including ones whose channel is
     * currently benched — a bench is a temporary state, and hiding its models
     * from the selector would make the UI flicker on every transient failure.
     */
    listModels() {
      const models = []
      const seen = new Set()
      for (const channel of roster().channels) {
        for (const model of channel.models) {
          if (seen.has(model.id)) continue
          seen.add(model.id)
          models.push({
            provider: PROVIDER_ROUTE,
            id: model.id,
            name: model.name,
            inputModalities: ['text'],
          })
        }
      }
      return Promise.resolve(models)
    },

    /** Identity plus the context window the channel declared for this model. */
    resolveModel(provider, model, signal) {
      if (provider !== PROVIDER_ROUTE) {
        return Promise.reject(llmError(`free-lm-router does not own provider "${provider}"`, Code.NO_ADAPTER))
      }
      try {
        const owner = findOwner(model)
        const declared = owner.models.find((m) => m.id === model)
        return Promise.resolve({
          provider: PROVIDER_ROUTE,
          id: model,
          name: declared?.name ?? model,
          inputModalities: ['text'],
          // A missing context window is left absent rather than guessed: a wrong
          // window makes the compaction planner mis-size every request, and the
          // caller falls back to its own default.
          ...(declared?.contextWindow !== undefined ? { context: { contextWindow: declared.contextWindow } } : {}),
        })
      } catch (error) {
        return Promise.reject(error)
      }
    },

    /**
     * Bind metadata and dispatch to one adapter generation.
     *
     * `prepareCall` is the seam that stops a settings change mid-request from
     * pairing one generation's channel config with another's endpoint, so the
     * stream closure reads the roster as it is when the call actually runs.
     */
    prepareCall(provider, model, signal) {
      return this.resolveModel(provider, model, signal).then((resolved) => ({
        model: resolved,
        stream: (options) => this.stream(options),
      }))
    },

    /**
     * Run one model call, failing over between channels.
     *
     * The generator yields the harness `StreamChunk` vocabulary and ends with
     * exactly one terminal `finish` chunk, or throws `LlmError` — never both,
     * and never neither.
     */
    async *stream(options) {
      if (options.provider !== PROVIDER_ROUTE) {
        throw llmError(`free-lm-router does not own provider "${options.provider}"`, Code.NO_ADAPTER)
      }
      // `stop` is rejected rather than ignored: silently dropping a caller's
      // stop sequence would produce longer generations than asked for.
      if (options.stop !== undefined) {
        throw llmError('free-lm-router does not support GenerateOptions.stop', Code.UNSUPPORTED_OPTION)
      }
      // An image-bearing request is refused, not degraded. Sending the text and
      // dropping the image would produce a confident answer about a picture the
      // model never saw.
      if (hasImageMessage(options.messages)) {
        throw llmError(
          'free-lm-router serves text-only channels; the request carries an image',
          Code.UNSUPPORTED_CONTENT,
        )
      }

      const liveChannels = roster().channels
      const plan = planForModel(liveChannels, options.model)
      if (plan.selectable.length === 0) {
        // Two different operator problems, so two different codes: no channel
        // claims the model at all, versus every claimant is benched right now.
        const owned = plan.ordered.length > 0
        // Name each channel's state and, for a cooling one, how long is left.
        // "cooling, exhausted or disabled" without detail left the user unable
        // to tell a 5-second network blip from a key that needs replacing.
        const detail = owned
          ? plan.ordered.map((channel) => {
              const h = channel.health
              if (h.status === 'cooling') {
                const seconds = Math.max(0, Math.ceil((h.cooldownUntil - Date.now()) / 1000))
                return `${channel.id}=cooling(${seconds}s left)`
              }
              return `${channel.id}=${h.status}`
            }).join(', ')
          : ''
        throw llmError(
          owned
            ? `every channel for model "${options.model}" is unavailable: ${detail}. ` +
              `Cooling channels recover automatically; exhausted/disabled need a key or a manual enable in the Free LM settings.`
            : `free-lm-router owns no channel for model "${options.model}"`,
          owned ? Code.TRANSPORT : Code.UNKNOWN_MODEL,
        )
      }

      // `planForModel` returns CLONES so that inspecting the plan can never
      // mutate the live roster. That means the health updates below have to be
      // applied to the live channel, resolved by id — writing to the clone
      // would silently discard every cooldown and quota decision.
      const attempts = plan.selectable
      const failures = []
      for (let index = 0; index < attempts.length; index += 1) {
        const attempt = attempts[index]
        const channel = liveChannels.find((candidate) => candidate.id === attempt.id)
        if (channel === undefined) continue
        // A caller-supplied abort ends the whole loop, not just the in-flight
        // request — otherwise a cancelled step would keep burning channels.
        if (options.signal?.aborted === true) {
          throw llmError('the request was aborted', Code.ABORTED)
        }
        let delivered = false
        try {
          const chunks = this.streamChannel(attempt, options)
          for await (const chunk of chunks) {
            yield chunk
            if (chunk.type === 'finish') delivered = true
            if (chunk.type === 'usage') {
              recordSuccess(channel, (chunk.usage?.inputTokens ?? 0) + (chunk.usage?.outputTokens ?? 0))
              onUsage?.(channel, chunk.usage, options)
            }
          }
          if (!delivered) {
            // The channel reader returned without a terminal chunk. That is a
            // defect in our own translation, not a provider failure, and it
            // must not be mistaken for a successful call.
            throw llmError(`channel "${channel.id}" closed its stream without a finish chunk`, Code.STREAM_CLOSED)
          }
          persist()
          return
        } catch (error) {
          if (delivered) {
            // Chunks already reached the caller, and a terminal one among them:
            // the call succeeded. An error raised while the generator was being
            // finalized is not a reason to retry and duplicate the answer.
            log?.warn?.(`free-lm-router: channel "${channel.id}" failed after finishing`, error)
            recordSuccess(channel, 0)
            persist()
            return
          }
          const code = errorCodeOf(error)
          if (options.signal?.aborted === true) throw error
          recordFailure(channel, code)
          persist()
          onChannelEvent?.(channel, 'failure', code)
          failures.push({ channel: channel.id, code, message: errorMessage(error) })
          log?.warn?.(`free-lm-router: channel "${channel.id}" failed with ${code}`, error)
          // Every channel owns its OWN key, so one channel's quota or auth
          // failure says nothing about the next one. The loop therefore always
          // continues: aborting here would leave the user with a failure where
          // a working channel was one line away.
          //
          // What DOES stop the loop is the benching done by `recordFailure`:
          // a quota or key failure benches the channel outright rather than
          // cooling it, so it is skipped on the next request instead of being
          // probed again, and the settings page shows which key to fix.
        }
      }

      // A single-channel pool is the common case, and its failure is the whole
      // story: the caller needs "ALPHA_API_KEY is not set", not a summary that
      // re-names the channel they can already see. The original error is
      // therefore propagated verbatim when there was exactly one attempt, and
      // the summary is reserved for the multi-channel case where the caller
      // genuinely needs the list of what was tried.
      if (failures.length === 1 && attempts.length === 1) {
        throw llmError(
          failures[0].message,
          failures[0].code,
        )
      }

      throw llmError(
        `every channel for model "${options.model}" failed (${failures.map((f) => `${f.channel}: ${f.code}`).join('; ')})`,
        Code.TRANSPORT,
      )
    },

    /**
     * Stream one call against one channel.
     *
     * Split from `stream` so the failover loop stays readable, and so a test
     * can drive a single channel without constructing a whole plan.
     */
    async *streamChannel(channel, options) {
      // The credential is resolved BEFORE anything is armed: an unset key is a
      // configuration state, not a transport failure, and classifying it as one
      // would bench a channel that merely needs its key stored.
      const apiKey = await resolveApiKey(channel)
      const { url, body } = buildChatCompletionRequest(channel, options)
      const controller = new AbortController()
      // An IDLE timeout, not a total one: a channel that streams steadily for a
      // long answer is healthy, while one that goes quiet mid-answer is hung.
      // `setTimeout` is capped by the timer's own maximum delay, which is why
      // the value is clamped rather than trusted.
      const idleMs = Math.min(channel.timeoutMs, 2_147_483_647)
      const timer = setTimeout(() => {
        controller.abort(new Error(`channel "${channel.id}" stalled for ${idleMs}ms`))
      }, idleMs)
      // The caller's signal must win over our own timeout: a cancelled step
      // should end immediately, not at the channel's idle limit.
      const signal = options.signal === undefined
        ? controller.signal
        : (typeof AbortSignal.any === 'function'
          ? AbortSignal.any([controller.signal, options.signal])
          : controller.signal)
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            ...attributionHeaders(),
            'content-type': 'application/json',
            accept: 'text/event-stream',
            // An anonymous channel sends NO authorization header at all. Sending
            // `Bearer undefined` would be worse than nothing: some gateways
            // reject a malformed credential with 401 instead of serving the
            // anonymous tier, and the one endpoint class this matters for
            // (OVHcloud AI Endpoints) is documented to work unauthenticated.
            ...(apiKey === undefined ? {} : { authorization: `Bearer ${apiKey}` }),
            ...channel.headers,
          },
          body: JSON.stringify(body),
          signal,
          redirect: 'error',
        })
        if (!response.ok) {
          // The status is carried in the error so the router can bench the
          // channel on a quota without parsing the message.
          throw llmError(`channel "${channel.id}" returned HTTP ${response.status}`, codeForStatus(response.status), {
            status: response.status,
          })
        }
        if (response.body === null || response.body === undefined) {
          throw llmError(`channel "${channel.id}" returned no body`, Code.TRANSPORT)
        }
        yield* readOpenAiStream(response.body, { channelId: channel.id, idleTimeoutMs: idleMs })
      } catch (error) {
        throw classifyFetchError(error, channel, options)
      } finally {
        // Cleared on every path, including a throw, so an aborted request does
        // not leave a pending timeout holding the loop open.
        clearTimeout(timer)
      }
    },
  }

  /** Persist channel health after every attempt. */
  function persist() {
    roster().persist?.()
  }
}

/** Whether any message carries an image block this route cannot transmit. */
function hasImageMessage(messages) {
  for (const message of messages ?? []) {
    if (hasImageContent(message?.content)) return true
  }
  return false
}

/**
 * Normalize a `fetch`-level failure into the harness vocabulary.
 *
 * Priority order mirrors `dsh-llm-deepseek`: an aborted caller wins over
 * everything, an idle timeout is distinguishable from a transport error, and an
 * already-classified `LlmError` passes through untouched. Anything else becomes
 * `TRANSPORT` with the original as `cause`, so the debug log keeps the detail
 * the caller never sees.
 */
function classifyFetchError(error, channel, options) {
  if (options?.signal?.aborted === true) {
    return llmError('the request was aborted', Code.ABORTED, { cause: error })
  }
  if (typeof error?.code === 'string' && error.code.length > 0) return error
  const name = error?.name
  if (name === 'TimeoutError' || name === 'AbortError') {
    return llmError(`channel "${channel.id}" stalled`, Code.TIMEOUT, { cause: error })
  }
  return llmError(`channel "${channel.id}" request failed: ${errorMessage(error)}`, Code.TRANSPORT, { cause: error })
}
