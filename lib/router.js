/**
 * dsh-free-lm-router — channel health and selection.
 *
 * The router answers one question: for this model, which channel should carry
 * the request right now? Everything here is pure and synchronous so that the
 * decision is deterministic and testable without a server.
 *
 * Design constraints that shaped it:
 *
 *   - A channel that just failed must not be retried immediately, or one dead
 *     endpoint makes every request pay the full connect timeout.
 *   - A channel that hit its daily token budget must stop for the DAY, not for
 *     a short cool-down — the budget is a quota, not a symptom of illness.
 *   - Cooldown grows with consecutive failures (exponential, capped) so a
 *     channel that is down for real backs off instead of being probed forever,
 *     but one transient blip costs almost nothing.
 *   - The whole thing is wall-clock dependent only through the two timestamps
 *     it is handed, so tests freeze time by passing values in.
 */

/** Health of one channel, as persisted between requests. */
export const ChannelHealth = {
  HEALTHY: 'healthy',
  COOLING: 'cooling',
  EXHAUSTED: 'exhausted',
  DISABLED: 'disabled',
}

/**
 * Codes that mean a channel is BENCHED, not merely cooled.
 *
 * A quota exhausted, a rejected key, and a key that was never stored are all
 * states only a human can change, so the channel leaves rotation instead of
 * being re-probed after a cooldown. Exported so the adapter and the settings UI
 * agree on the set; the router remains its owner.
 */
export const BENCH_CODES = new Set(['QUOTA', 'AUTH', 'INVALID_CREDENTIAL', 'MISSING_CREDENTIAL'])

/** Cooldown after the Nth consecutive failure, in milliseconds.
 *
 * Capped at 60 seconds. A free gateway can be unreachable for a minute or two
 * (ISP blip, upstream restart); a longer bench keeps otherwise-good keyless
 * channels out of rotation for a quarter of an hour, which for an interactive
 * agent is indistinguishable from "the model is broken". The long benches are
 * reserved for BENCH_CODES (quota / auth), which are permanent until a human
 * fixes them and never use this ladder.
 */
const COOLDOWN_LADDER_MS = [
  0,        // first failure: usable again immediately
  5_000,
  15_000,
  30_000,
  60_000,
  60_000,  // cap: 1 minute
]

/**
 * The cooldown for a given consecutive-failure count.
 *
 * `failures` is the count AFTER the failure that triggered this cooldown, so
 * the first failure maps to index 0. The ladder deliberately starts at zero:
 * one transient blip should cost nothing, or a single network hiccup would
 * bench a healthy channel for five seconds for no reason.
 */
export function cooldownFor(failures) {
  if (!Number.isFinite(failures) || failures <= 0) return 0
  const index = Math.min(Math.floor(failures) - 1, COOLDOWN_LADDER_MS.length - 1)
  return COOLDOWN_LADDER_MS[Math.max(0, index)]
}

/** Clamp a number into a range, passing NaN through unchanged. */
function clampNumber(value, lo, hi) {
  if (!Number.isFinite(value)) return value
  return Math.min(hi, Math.max(lo, value))
}

/**
 * Normalize one persisted channel entry into a live one.
 *
 * Every field is re-validated on the way in: the file is hand-editable, so a
 * typo must not become a crash. Unknown keys are dropped.
 *
 * @param raw - the stored channel object.
 * @param index - its position, used as the default priority.
 * @returns a channel with every field present and typed.
 */
export function normalizeChannel(raw, index = 0) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const models = Array.isArray(source.models)
    ? source.models
      .filter((m) => m !== null && typeof m === 'object' && typeof m.id === 'string' && m.id.length > 0)
      .map((m) => ({
        id: m.id,
        name: typeof m.name === 'string' && m.name.length > 0 ? m.name : m.id,
        contextWindow: Number.isFinite(m.contextWindow) && m.contextWindow > 0
          ? Math.floor(m.contextWindow)
          : undefined,
      }))
    : []

  return {
    /** Stable id used in the ledger and health file. Must be unique. */
    id: typeof source.id === 'string' && source.id.length > 0 ? source.id : `channel-${index}`,
    /** Label shown in the settings UI. */
    displayName: typeof source.displayName === 'string' && source.displayName.length > 0
      ? source.displayName
      : (typeof source.id === 'string' ? source.id : `channel-${index}`),
    /** OpenAI-compatible base URL. Empty means the channel is unusable. */
    baseURL: typeof source.baseURL === 'string' ? source.baseURL.trim() : '',
    /** Name of the credential reference holding the API key. */
    apiKeyEnv: typeof source.apiKeyEnv === 'string' && source.apiKeyEnv.length > 0
      ? source.apiKeyEnv
      : undefined,
    /** Extra headers merged into every upstream request. */
    headers: source.headers !== null && typeof source.headers === 'object' && !Array.isArray(source.headers)
      ? Object.fromEntries(
        Object.entries(source.headers)
          .filter(([k, v]) => typeof k === 'string' && k.length > 0 && typeof v === 'string'),
      )
      : {},
    /** Lower wins. Ties keep declaration order, so it is a stable sort. */
    priority: Number.isFinite(source.priority) ? clampNumber(source.priority, 0, 1_000_000) : (index + 1) * 10,
    /** 0 means "no daily budget". */
    dailyTokenBudget: Number.isFinite(source.dailyTokenBudget) && source.dailyTokenBudget > 0
      ? Math.floor(source.dailyTokenBudget)
      : 0,
    /** Per-request timeout in milliseconds. */
    timeoutMs: Number.isFinite(source.timeoutMs) && source.timeoutMs > 0
      ? Math.min(600_000, Math.floor(source.timeoutMs))
      : 120_000,
    /** Models this channel advertises to the model selector. */
    models,
    /** Persisted health, refreshed on every success/failure. */
    health: normalizeHealth(source.health),
  }
}

/** Normalize the persisted health block of one channel. */
export function normalizeHealth(raw) {
  const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const status = typeof source.status === 'string' && ChannelHealth[source.status.toUpperCase()] !== undefined
    ? ChannelHealth[source.status.toUpperCase()]
    : ChannelHealth.HEALTHY
  return {
    status,
    /** Consecutive failures, drives the cooldown ladder. */
    failures: Number.isFinite(source.failures) && source.failures > 0 ? Math.floor(source.failures) : 0,
    /** Epoch ms when the current cooldown ends; 0 when not cooling. */
    cooldownUntil: Number.isFinite(source.cooldownUntil) && source.cooldownUntil > 0 ? source.cooldownUntil : 0,
    /** UTC day key (`YYYY-MM-DD`) the token counter belongs to. */
    budgetDay: typeof source.budgetDay === 'string' ? source.budgetDay : '',
    /** Tokens spent today. */
    tokensToday: Number.isFinite(source.tokensToday) && source.tokensToday > 0 ? Math.floor(source.tokensToday) : 0,
    /** Epoch ms of the last request that reached this channel. */
    lastAttemptAt: Number.isFinite(source.lastAttemptAt) ? source.lastAttemptAt : 0,
    /** Epoch ms of the last request this channel completed successfully. */
    lastSuccessAt: Number.isFinite(source.lastSuccessAt) ? source.lastSuccessAt : 0,
    /** Last failure code, for the settings UI diagnostic. */
    lastError: typeof source.lastError === 'string' && source.lastError.length > 0 ? source.lastError : undefined,
  }
}

/** The UTC day key for a timestamp; the budget resets on this boundary. */
export function dayKey(at = Date.now()) {
  return new Date(at).toISOString().slice(0, 10)
}

/**
 * Roll the daily budget counter forward for one channel.
 *
 * Called before every attempt so a channel that exhausted its own daily budget
 * yesterday is healthy again today without any background timer. Mutates and
 * returns the channel.
 *
 * The revival is deliberately narrow: only an exhaustion caused by the BUDGET is
 * undone. A channel exhausted by a quota or auth failure keeps its status across
 * the day roll, because that failure has nothing to do with the day's spend and
 * retrying the same rejected key tomorrow cannot succeed either.
 *
 * The distinguishing fact is the spent counter itself, NOT `lastError`:
 * `recordSuccess` clears that field on every healthy request, so using it here
 * would make the very next success look like a hard failure and freeze the
 * channel forever. A budget exhaustion is the only exhaustion where
 * `tokensToday` reached `dailyTokenBudget`; a quota or auth failure leaves the
 * counter below it.
 */
export function rollBudget(channel, now = Date.now()) {
  const today = dayKey(now)
  if (channel.health.budgetDay !== today) {
    const wasBudgetExhausted = channel.health.status === ChannelHealth.EXHAUSTED
      && channel.dailyTokenBudget > 0
      && channel.health.tokensToday >= channel.dailyTokenBudget
    channel.health.budgetDay = today
    channel.health.tokensToday = 0
    if (wasBudgetExhausted) {
      channel.health.status = ChannelHealth.HEALTHY
      channel.health.failures = 0
      channel.health.cooldownUntil = 0
    }
  }
  return channel
}

/** Whether a channel is past its cooldown at `now`. */
export function isCooling(channel, now = Date.now()) {
  return channel.health.status === ChannelHealth.COOLING && channel.health.cooldownUntil > now
}

/**
 * Clear a cooldown whose deadline has passed, IN PLACE on the live channel.
 *
 * A transient failure leaves `status: cooling` with a `cooldownUntil` in the
 * future. `isSelectable` already stops consulting that row once the deadline
 * passes, but nothing ever rewrote the status itself: the stale row stayed in
 * memory for the life of the process, and `persistHealth` kept writing it back
 * to disk on every request. One minute of network trouble at 12:09 therefore
 * made the channel look benched for the rest of the day, and the failure count
 * stayed high so the very next blip jumped straight back to the cooldown cap.
 *
 * Mutation in place is required: the adapter holds references to these channel
 * objects across the request and writes `recordFailure` onto them. Replacing
 * the object (or the roster array) would discard those fresh decisions.
 *
 * DISABLED and EXHAUSTED are never touched. They are deliberate human/hard
 * failure states, not deadlines, and only a human or a new day reverses them.
 *
 * @returns `true` when the channel was healed.
 */
export function healExpiredCooldown(channel, now = Date.now()) {
  const h = channel.health
  if (h.status !== ChannelHealth.COOLING) return false
  if (!(h.cooldownUntil > 0) || h.cooldownUntil > now) return false
  h.status = ChannelHealth.HEALTHY
  // Keep `failures`. Only a real success (`recordSuccess`) clears the ladder.
  // The first failure has a deliberately ZERO cooldown (`cooldownFor(1) === 0`),
  // so clearing the count here would make every consecutive blip look like the
  // first one again and the cooldown could never escalate past zero.
  h.cooldownUntil = 0
  return true
}

/** Whether a channel has spent its daily token budget. */
export function isExhausted(channel, now = Date.now()) {
  if (channel.dailyTokenBudget <= 0) return false
  if (channel.health.budgetDay !== dayKey(now)) return false
  return channel.health.tokensToday >= channel.dailyTokenBudget
}

/**
 * Whether a channel can carry a request right now.
 *
 * The status is checked as an explicit enum, NOT inferred from the timestamps.
 * Two states must survive independent of any deadline:
 *
 *   - DISABLED is a human's decision and only a human reverses it.
 *   - EXHAUSTED from a hard failure (quota, auth) does not recover on its own,
 *     and a channel without a `dailyTokenBudget` has no day roll to save it —
 *     checking only the budget would make such a channel selectable forever.
 *
 * Cooling is the one state that expires on its own, so it is the only one read
 * from the clock.
 */
export function isSelectable(channel, now = Date.now()) {
  if (channel.health.status === ChannelHealth.DISABLED) return false
  if (channel.baseURL.length === 0) return false
  if (channel.health.status === ChannelHealth.EXHAUSTED) return false
  if (isCooling(channel, now)) return false
  if (isExhausted(channel, now)) return false
  return true
}

/** Channels that advertise `modelId`, in priority order. */
export function channelsForModel(channels, modelId) {
  return channels
    .filter((channel) => channel.models.some((model) => model.id === modelId))
    .sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority
      return 0
    })
}

/**
 * The ordered candidate list for one model: every channel that claims it and
 * is not currently benched.
 *
 * Deliberately returns benched channels too, so the caller can report "all
 * three are benched" instead of "no channel has this model" — those are
 * different operator problems, and `selectable` already separates them.
 *
 * The roll is applied to CLONES, not to the caller's channels. `rollBudget`
 * mutates, and applying it in place would mean asking about yesterday after a
 * call about today silently rewrote the very budget being asked about. The
 * live roster is only ever mutated by `recordSuccess` / `recordFailure`, which
 * are the operations that actually completed a request.
 *
 * @returns `{ model, ordered, selectable, all }`.
 */
export function planForModel(channels, modelId, now = Date.now()) {
  const rolled = channels.map((channel) => rollBudget(cloneChannel(channel), now))
  const ordered = channelsForModel(rolled, modelId)
  return {
    model: modelId,
    ordered,
    selectable: ordered.filter((channel) => isSelectable(channel, now)),
    all: rolled,
  }
}

/**
 * A shallow clone whose health block is also copied.
 *
 * Deep enough that the plan's roll cannot reach the live channel, shallow
 * enough that the model descriptors (which are immutable by construction) stay
 * shared.
 */
function cloneChannel(channel) {
  return { ...channel, health: { ...channel.health } }
}

/**
 * Record a successful request against a channel.
 *
 * Clears the failure ladder and adds the tokens to today's counter, which is
 * what makes a daily budget bite even when the channel never fails.
 *
 * A DISABLED channel keeps its status for the same reason a failure does not
 * revive it: the counters are the operator's evidence, and a success on a
 * channel nobody asked for is still not a request.
 */
export function recordSuccess(channel, tokens = 0, now = Date.now()) {
  rollBudget(channel, now)
  const wasDisabled = channel.health.status === ChannelHealth.DISABLED
  channel.health.failures = 0
  channel.health.cooldownUntil = 0
  channel.health.lastSuccessAt = now
  channel.health.lastError = undefined
  if (!wasDisabled) channel.health.status = ChannelHealth.HEALTHY
  if (Number.isFinite(tokens) && tokens > 0) {
    channel.health.tokensToday += Math.floor(tokens)
    // A success can push a channel over its own budget; mark it immediately so
    // the very next request routes elsewhere instead of discovering it after
    // the fact.
    if (!wasDisabled && isExhausted(channel, now)) channel.health.status = ChannelHealth.EXHAUSTED
  }
  return channel
}

/**
 * Record a failed request against a channel.
 *
 * `code` is the stable LLM failure code (`RATE_LIMIT`, `AUTH`, …). A quota,
 * auth or missing-credential failure exhausts the channel outright — retrying
 * the same rejected or absent key cannot succeed, so the channel is benched
 * rather than cooled — while a rate limit or a server error is illness and gets
 * the cooldown ladder instead.
 *
 * Benching is per channel and never stops the failover loop: every channel owns
 * its own key, so a bad key on one says nothing about the next.
 *
 * A DISABLED channel keeps its status: the counter still advances, so the
 * operator can see that a channel they took out of rotation is also failing,
 * but the failure must not silently re-enable it or mask the disable as an
 * exhaustion a human would then have to undo.
 */
export function recordFailure(channel, code, now = Date.now()) {
  rollBudget(channel, now)
  channel.health.failures += 1
  channel.health.lastError = code
  if (channel.health.status === ChannelHealth.DISABLED) return channel
  if (BENCH_CODES.has(code)) {
    // Not illness: a hard stop that only a human can fix.
    channel.health.status = ChannelHealth.EXHAUSTED
    channel.health.cooldownUntil = 0
  } else {
    const wait = cooldownFor(channel.health.failures)
    channel.health.status = ChannelHealth.COOLING
    channel.health.cooldownUntil = now + wait
  }
  return channel
}

/** Toggle a channel's explicit disable. */
export function setDisabled(channel, disabled) {
  channel.health.status = disabled ? ChannelHealth.DISABLED : ChannelHealth.HEALTHY
  if (!disabled) {
    channel.health.failures = 0
    channel.health.cooldownUntil = 0
  }
  return channel
}

/**
 * Serialize the channel roster for the health file.
 *
 * Only channel ids and health are written; the channels themselves live in
 * `cordis.yml` and are the single source of truth for endpoints, models and
 * keys. Consequence worth naming: editing a channel in configuration does not
 * resurrect a disabled one — the health row keeps its status until re-enabled
 * or the day rolls.
 */
export function serializeHealth(channels) {
  const out = {}
  for (const channel of channels) {
    out[channel.id] = {
      status: channel.health.status,
      failures: channel.health.failures,
      cooldownUntil: channel.health.cooldownUntil,
      budgetDay: channel.health.budgetDay,
      tokensToday: channel.health.tokensToday,
      lastAttemptAt: channel.health.lastAttemptAt,
      lastSuccessAt: channel.health.lastSuccessAt,
      lastError: channel.health.lastError,
    }
  }
  return out
}

/** Apply a persisted health row onto a channel, if one exists. */
export function applyHealth(channel, persisted) {
  const row = persisted?.[channel.id]
  if (row === undefined) return channel
  channel.health = normalizeHealth(row)
  return channel
}
