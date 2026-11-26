/**
 * dsh-free-lm-router — router unit tests.
 *
 * Plain assertions, run in-process by `test/run.mjs`. The `test` helper is
 * installed as a global by the runner, because `node --test` cannot spawn here
 * (see the note in `run.mjs`); importing `node:test` directly would defeat it.
 *
 * Every test drives the router as a pure function over a frozen clock, because
 * the cooldown ladder and the daily budget roll are the two places where a
 * subtle bug would waste real quota rather than merely look wrong.
 */

import assert from 'node:assert/strict'
import {
  normalizeChannel,
  normalizeHealth,
  rollBudget,
  isSelectable,
  isExhausted,
  planForModel,
  channelsForModel,
  recordSuccess,
  recordFailure,
  setDisabled,
  cooldownFor,
  healExpiredCooldown,
  dayKey,
  ChannelHealth,
} from '../lib/router.js'

/** A well-formed channel, used as the base for every test. */
function makeChannel(overrides = {}) {
  return normalizeChannel({
    id: 'alpha',
    displayName: 'Alpha',
    baseURL: 'https://alpha.example/v1',
    apiKeyEnv: 'ALPHA_API_KEY',
    priority: 10,
    models: [
      { id: 'model-a', name: 'Model A', contextWindow: 32000 },
      { id: 'model-b', name: 'Model B', contextWindow: 64000 },
    ],
    ...overrides,
  })
}

// ── normalization ───────────────────────────────────────────────────────────

test('normalizeChannel fills every field and types them', () => {
  const channel = makeChannel()
  assert.equal(channel.id, 'alpha')
  assert.equal(channel.displayName, 'Alpha')
  assert.equal(channel.baseURL, 'https://alpha.example/v1')
  assert.equal(channel.priority, 10)
  assert.equal(channel.health.status, ChannelHealth.HEALTHY)
  assert.equal(channel.models.length, 2)
  assert.deepEqual(channel.headers, {})
})

test('normalizeChannel drops unusable models instead of keeping them', () => {
  const channel = normalizeChannel({
    id: 'x',
    baseURL: 'https://x.example',
    models: [
      { id: 'ok' },
      { name: 'no id' },
      null,
      'nonsense',
      { id: 'also-ok', contextWindow: 1 },
    ],
  })
  assert.deepEqual(channel.models.map((m) => m.id), ['ok', 'also-ok'])
})

test('normalizeChannel rejects a non-object entry rather than throwing', () => {
  for (const bad of [null, undefined, 'string', 42, []]) {
    const channel = normalizeChannel(bad, 3)
    assert.equal(channel.baseURL, '')
    assert.equal(channel.models.length, 0)
    assert.equal(channel.priority, 40, 'index becomes the default priority')
  }
})

test('normalizeChannel keeps extra headers but drops non-string values', () => {
  const channel = makeChannel({ headers: { 'x-ok': '1', 'x-bad': 5 } })
  assert.deepEqual(channel.headers, { 'x-ok': '1' })
})

test('normalizeHealth rejects an unknown status', () => {
  assert.equal(normalizeHealth({ status: 'melting' }).status, ChannelHealth.HEALTHY)
  assert.equal(normalizeHealth({ status: 'cooling', cooldownUntil: 5 }).status, ChannelHealth.COOLING)
})

// ── cooldown ladder ─────────────────────────────────────────────────────────

test('the cooldown ladder starts at zero and caps at one minute', () => {
  assert.equal(cooldownFor(0), 0)
  assert.equal(cooldownFor(1), 0, 'the first failure is a free retry')
  assert.equal(cooldownFor(2), 5_000)
  assert.equal(cooldownFor(3), 15_000)
  assert.equal(cooldownFor(4), 30_000)
  assert.equal(cooldownFor(6), 60_000, 'the ladder caps at 60s, not 15min')
  assert.equal(cooldownFor(99), 60_000)
  assert.equal(cooldownFor(-3), 0)
  assert.equal(cooldownFor(NaN), 0)
})

// ── expired cooldown self-healing ───────────────────────────────────────────
// This is the rule that stopped "one network blip at 12:09 = unusable until
// the app is restarted". Before it existed, `status: cooling` was never
// rewritten, so the stale row was written back to disk on every request.

test('an expired cooldown heals in place and keeps the failure ladder', () => {
  const now = Date.parse('2026-11-11T12:00:00Z')
  const channel = makeChannel()
  recordFailure(channel, 'TRANSPORT', now)
  recordFailure(channel, 'TRANSPORT', now)
  assert.equal(channel.health.status, ChannelHealth.COOLING)
  assert.equal(channel.health.failures, 2)

  const afterDeadline = channel.health.cooldownUntil + 1
  assert.equal(healExpiredCooldown(channel, afterDeadline), true)
  assert.equal(channel.health.status, ChannelHealth.HEALTHY)
  // The COUNT survives a heal. Clearing it here would reset every failure to
  // "the first one", whose cooldown is zero, so the ladder could never grow —
  // a channel that failed 6 times in a row would never back off.
  assert.equal(channel.health.failures, 2, 'the ladder survives the heal')
  assert.equal(channel.health.cooldownUntil, 0)
  assert.equal(isSelectable(channel, afterDeadline), true)
  // And it is idempotent: a second call does nothing.
  assert.equal(healExpiredCooldown(channel, afterDeadline), false)
  // Only a real success clears the count.
  recordSuccess(channel, 0, afterDeadline)
  assert.equal(channel.health.failures, 0, 'a success clears the ladder')
})

test('an unexpired cooldown is left alone', () => {
  const now = Date.parse('2026-11-11T12:00:00Z')
  const channel = makeChannel()
  recordFailure(channel, 'TRANSPORT', now)
  recordFailure(channel, 'TRANSPORT', now)
  const before = { ...channel.health }
  assert.equal(healExpiredCooldown(channel, channel.health.cooldownUntil - 1), false)
  assert.deepEqual(channel.health, before)
})

test('human and hard-failure benches are never healed', () => {
  const now = Date.now()
  for (const status of [ChannelHealth.DISABLED, ChannelHealth.EXHAUSTED]) {
    const channel = makeChannel()
    channel.health.status = status
    channel.health.failures = 6
    channel.health.cooldownUntil = now - 60_000 // long expired
    assert.equal(healExpiredCooldown(channel, now), false, `${status} must survive`)
    assert.equal(channel.health.status, status)
    assert.equal(channel.health.failures, 6)
  }
})

test('a healthy channel and a zero deadline are left alone', () => {
  const now = Date.now()
  const healthy = makeChannel()
  assert.equal(healExpiredCooldown(healthy, now), false)
  const zero = makeChannel()
  zero.health.status = ChannelHealth.COOLING
  zero.health.cooldownUntil = 0
  assert.equal(healExpiredCooldown(zero, now), false, 'a zero deadline is not an expired bench')
})

// ── daily budget ────────────────────────────────────────────────────────────

test('a daily budget exhausts only on its own day', () => {
  const monday = Date.parse('2026-10-05T10:00:00Z')
  const channel = makeChannel({ dailyTokenBudget: 1000 })
  assert.equal(isExhausted(channel, monday), false, 'nothing spent yet')
  recordSuccess(channel, 999, monday)
  assert.equal(isExhausted(channel, monday), false)
  assert.equal(channel.health.status, ChannelHealth.HEALTHY)
  recordSuccess(channel, 1, monday)
  assert.equal(isExhausted(channel, monday), true, 'the budget is now spent')
  // The next day the counter resets, so the channel is usable again.
  assert.equal(isExhausted(channel, monday + 86_400_000), false)
})

test('a success that crosses the budget benches the channel immediately', () => {
  const at = Date.parse('2026-10-05T10:00:00Z')
  const channel = makeChannel({ dailyTokenBudget: 100 })
  recordSuccess(channel, 250, at)
  assert.equal(channel.health.status, ChannelHealth.EXHAUSTED)
  assert.equal(isSelectable(channel, at), false)
})

test('rollBudget revives a budget exhaustion but not a quota failure', () => {
  const yesterday = Date.parse('2026-10-05T23:00:00Z')
  const today = Date.parse('2026-10-06T01:00:00Z')

  // Budget exhaustion: the day's own spend caused it, so a new day revives it.
  const budgeted = makeChannel({ dailyTokenBudget: 10 })
  recordSuccess(budgeted, 10, yesterday)
  assert.equal(budgeted.health.status, ChannelHealth.EXHAUSTED)
  rollBudget(budgeted, today)
  assert.equal(budgeted.health.budgetDay, dayKey(today))
  assert.equal(budgeted.health.tokensToday, 0)
  assert.equal(budgeted.health.status, ChannelHealth.HEALTHY, "yesterday's budget roll resets it")

  // Quota failure: the provider rejected the key, which no new day fixes.
  const quotaed = makeChannel({ id: 'q', dailyTokenBudget: 10 })
  recordFailure(quotaed, 'QUOTA', yesterday)
  assert.equal(quotaed.health.status, ChannelHealth.EXHAUSTED)
  rollBudget(quotaed, today)
  assert.equal(quotaed.health.tokensToday, 0, 'the counter still rolls')
  assert.equal(quotaed.health.status, ChannelHealth.EXHAUSTED, 'but the bench survives the day')
})

test('dayKey renders a UTC date regardless of local timezone', () => {
  assert.equal(dayKey(Date.parse('2026-10-05T23:30:00Z')), '2026-10-05')
  assert.equal(dayKey(Date.parse('2026-10-06T00:30:00Z')), '2026-10-06')
})

test('a success clears the failure ladder', () => {
  const at = Date.parse('2026-10-05T10:00:00Z')
  const channel = makeChannel()
  recordFailure(channel, 'SERVER', at)
  recordFailure(channel, 'SERVER', at)
  assert.equal(channel.health.failures, 2)
  assert.equal(channel.health.cooldownUntil, at + 5_000)
  recordSuccess(channel, 0, at)
  assert.equal(channel.health.failures, 0)
  assert.equal(channel.health.cooldownUntil, 0)
  assert.equal(channel.health.lastError, undefined)
})

// ── failure recording ───────────────────────────────────────────────────────

test('a transient failure cools the channel for the ladder duration', () => {
  const at = Date.parse('2026-10-05T10:00:00Z')
  const channel = makeChannel()
  recordFailure(channel, 'RATE_LIMIT', at)
  assert.equal(channel.health.failures, 1)
  assert.equal(channel.health.status, ChannelHealth.COOLING)
  assert.equal(channel.health.cooldownUntil, at, 'the ladder starts at zero')
  assert.equal(isSelectable(channel, at), true, 'one blip costs nothing')

  recordFailure(channel, 'RATE_LIMIT', at)
  assert.equal(channel.health.cooldownUntil, at + 5_000)
  assert.equal(isSelectable(channel, at), false)
  assert.equal(isSelectable(channel, at + 5_000), true, 'the cooldown expires')
})

test('a quota failure benches the channel outright', () => {
  const at = Date.parse('2026-10-05T10:00:00Z')
  for (const code of ['QUOTA', 'AUTH', 'INVALID_CREDENTIAL']) {
    const channel = makeChannel()
    recordFailure(channel, code, at)
    assert.equal(channel.health.status, ChannelHealth.EXHAUSTED, code)
    assert.equal(channel.health.cooldownUntil, 0, 'no point re-probing a quota')
    assert.equal(isSelectable(channel, at), false)
    // ...and a later timestamp does not revive it either.
    assert.equal(isSelectable(channel, at + 86_400_000), false)
  }
})

test('a success clears the failure ladder', () => {
  const at = Date.parse('2026-10-05T10:00:00Z')
  const channel = makeChannel()
  recordFailure(channel, 'SERVER', at)
  recordFailure(channel, 'SERVER', at)
  assert.equal(channel.health.failures, 2)
  // Two failures: the first is free, the second is the ladder's first rung.
  assert.equal(channel.health.cooldownUntil, at + 5_000)
  recordSuccess(channel, 0, at)
  assert.equal(channel.health.failures, 0)
  assert.equal(channel.health.cooldownUntil, 0)
  assert.equal(channel.health.lastError, undefined)
})

// ── selection ───────────────────────────────────────────────────────────────

test('channelsForModel returns only claimants, in priority order', () => {
  const a = makeChannel({ id: 'a', priority: 10, models: [{ id: 'shared' }] })
  const b = makeChannel({ id: 'b', priority: 5, models: [{ id: 'shared' }, { id: 'other' }] })
  const c = makeChannel({ id: 'c', priority: 1, models: [{ id: 'unrelated' }] })
  const ordered = channelsForModel([a, b, c], 'shared')
  assert.deepEqual(ordered.map((ch) => ch.id), ['b', 'a'], 'priority wins, non-claimants drop out')
})

test('planForModel separates "no claimant" from "all benched"', () => {
  const a = makeChannel({ id: 'a', models: [{ id: 'm' }] })
  const b = makeChannel({ id: 'b', models: [{ id: 'm' }] })
  setDisabled(a, true)
  recordFailure(b, 'QUOTA')

  const plan = planForModel([a, b], 'm')
  assert.equal(plan.ordered.length, 2, 'both claim the model')
  assert.equal(plan.selectable.length, 0, 'neither can serve it now')

  const missing = planForModel([a, b], 'nobody-has-this')
  assert.equal(missing.ordered.length, 0, 'this is the other operator problem')
})

test('planForModel rolls the budget before deciding', () => {
  const yesterday = Date.parse('2026-10-05T23:00:00Z')
  const today = Date.parse('2026-10-06T01:00:00Z')
  const a = makeChannel({ id: 'a', dailyTokenBudget: 5 })
  recordSuccess(a, 5, yesterday)
  assert.equal(a.health.status, ChannelHealth.EXHAUSTED)

  const plan = planForModel([a], 'model-a', today)
  assert.equal(plan.selectable.length, 1, "yesterday's budget roll makes it selectable")
  const stale = planForModel([a], 'model-a', yesterday)
  assert.equal(stale.selectable.length, 0, 'on its own day it is still benched')
})

test('a channel with no baseURL is never selectable', () => {
  const channel = makeChannel({ baseURL: '' })
  assert.equal(isSelectable(channel), false)
})

test('an explicitly disabled channel stays disabled across a day roll', () => {
  const yesterday = Date.parse('2026-10-05T23:00:00Z')
  const today = Date.parse('2026-10-06T01:00:00Z')
  const channel = makeChannel({ dailyTokenBudget: 5 })
  setDisabled(channel, true)
  recordSuccess(channel, 5, yesterday)
  const plan = planForModel([channel], 'model-a', today)
  assert.equal(plan.selectable.length, 0, 'an explicit disable outranks the roll')
  assert.equal(channel.health.status, ChannelHealth.DISABLED, 'and the roll did not revive it')
})

test('re-enabling clears the failure ladder', () => {
  const at = Date.parse('2026-10-05T10:00:00Z')
  const channel = makeChannel()
  recordFailure(channel, 'SERVER', at)
  recordFailure(channel, 'SERVER', at)
  setDisabled(channel, true)
  setDisabled(channel, false)
  assert.equal(channel.health.failures, 0)
  assert.equal(channel.health.cooldownUntil, 0)
  assert.equal(isSelectable(channel, at), true)
})
