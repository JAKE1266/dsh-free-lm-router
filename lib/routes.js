/**
 * dsh-free-lm-router — browser-facing HTTP routes.
 *
 * Three concerns, all read-only except the last:
 *
 *   GET  <prefix>/status      channel roster, health, today's token spend
 *   GET  <prefix>/usage       the ledger, summarized by day / channel / model
 *   POST <prefix>/channels/:id   enable or disable one channel
 *
 * Every route is fenced by the caller-supplied host check (see `makeHostFence`
 * in `lib/index.js`). That fence is the only thing standing between a page the
 * user visits and the local ledger, so a request that fails it is answered 403
 * and nothing else happens.
 *
 * Handlers never throw: an exception propagates into the webserver, which
 * answers 400 and logs a warning, but a half-written response cannot be
 * finished. So every handler is wrapped and a failure is answered 500 with a
 * stable code instead.
 */

import { join } from 'node:path'
import { ledgerRoot, listLedgerFiles, readLedgerFile } from './store.js'
import { setDisabled } from './router.js'

/** Route prefix owned by this plugin. Must not collide with any other bundle. */
export const API_PREFIX = '/free-lm-router/api'

/** Largest accepted request body. A channel toggle is a few dozen bytes. */
const MAX_BODY_BYTES = 64 * 1024

/** Sentinel for "the body exceeded the cap"; distinct from "invalid JSON". */
const PAYLOAD_TOO_LARGE = Symbol('payload-too-large')

/**
 * Register every route this plugin owns.
 *
 * @param webServer - the injected webserver service.
 * @param deps - `roster`, `resolveApiKey`, `isTrustedHost`, `log`, and the
 *               channel mutators `disableChannel` / `resetChannel`.
 * @returns a disposer that removes all of them at once.
 */
export function registerRoutes(webServer, deps) {
  const { roster, isTrustedHost, log } = deps
  const disposers = []

  const handler = async (req, res, segments) => {
    try {
      // The fence is checked before anything is parsed, so a rejected request
      // costs one header comparison rather than a body read.
      if (typeof isTrustedHost === 'function' && !isTrustedHost(req)) {
        writeJson(res, 403, { ok: false, error: 'forbidden' })
        return
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.writeHead(405, { allow: 'GET, POST', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'method-not-allowed' }))
        return
      }
      const [resource] = segments
      if (req.method === 'GET' && resource === 'status') {
        writeJson(res, 200, { ok: true, status: buildStatus(roster()) })
        return
      }
      if (req.method === 'GET' && resource === 'usage') {
        writeJson(res, 200, { ok: true, usage: buildUsage(queryOf(req)) })
        return
      }
      if (req.method === 'POST' && resource === 'channels') {
        const body = await readJsonBody(req)
        if (body === PAYLOAD_TOO_LARGE) {
          writeJson(res, 413, { ok: false, error: 'payload-too-large' })
          return
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          writeJson(res, 400, { ok: false, error: 'invalid-body' })
          return
        }
        const result = applyChannelCommand(segments[1], body, deps)
        writeJson(res, result.status, result.body)
        return
      }
      writeJson(res, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      log?.warn?.('free-lm-router: route failed', error)
      if (!res.headersSent) writeJson(res, 500, { ok: false, error: 'internal' })
    }
  }

  disposers.push(webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: (req, res) => {
      // The prefix is stripped so the handler sees only what follows it, which
      // is what makes the route table self-describing rather than
      // prefix-dependent.
      const url = safeUrl(req.url)
      const rest = url === undefined ? '' : url.pathname.slice(API_PREFIX.length)
      const segments = rest.split('/').filter((part) => part.length > 0)
      void handler(req, res, segments)
    },
  }))

  return () => {
    for (const dispose of disposers) dispose?.()
  }
}

/**
 * The channel roster plus health, for the settings page.
 *
 * The API key reference is reported but never its value, and no header a
 * channel carries is echoed either — a deployment header can carry a token.
 */
function buildStatus(rosterValue) {
  const now = Date.now()
  const channels = (rosterValue.channels ?? []).map((channel) => {
    const budget = channel.dailyTokenBudget > 0
      ? {
        limit: channel.dailyTokenBudget,
        spent: channel.health.tokensToday,
        // Reported as remaining rather than consumed so the UI can render a
        // bar without doing arithmetic on a value that is already stale.
        remaining: Math.max(0, channel.dailyTokenBudget - channel.health.tokensToday),
        exhausted: channel.health.tokensToday >= channel.dailyTokenBudget,
      }
      : null
    return {
      id: channel.id,
      displayName: channel.displayName,
      baseURL: channel.baseURL,
      priority: channel.priority,
      apiKeyEnv: channel.apiKeyEnv,
      timeoutMs: channel.timeoutMs,
      status: channel.health.status,
      failures: channel.health.failures,
      cooldownUntil: channel.health.cooldownUntil,
      coolingFor: Math.max(0, channel.health.cooldownUntil - now),
      lastSuccessAt: channel.health.lastSuccessAt,
      lastError: channel.health.lastError,
      models: channel.models.map((model) => ({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
      })),
      budget,
    }
  })
  return {
    provider: 'free-lm-pool',
    models: dedupeModels(rosterValue.channels ?? []),
    channels,
  }
}

/** The de-duplicated model catalog, as the adapter advertises it. */
function dedupeModels(channels) {
  const seen = new Set()
  const out = []
  for (const channel of channels) {
    for (const model of channel.models) {
      if (seen.has(model.id)) continue
      seen.add(model.id)
      out.push({
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        channel: channel.id,
        textOnly: true,
      })
    }
  }
  return out
}

/**
 * Summarize the usage ledger.
 *
 * Records are folded into three groupings at once — by day, by channel and by
 * model — because the page wants a chart, a channel breakdown and a model
 * ranking, and reading every file three times would triple the I/O for a
 * directory that is capped by retention.
 */
function buildUsage(query) {
  const files = listLedgerFiles()
  const records = []
  for (const file of files) records.push(...readLedgerFile(file))

  const limited = Number.isFinite(query.days) && query.days > 0
    ? filterByDays(records, Math.floor(query.days))
    : records

  const byDay = new Map()
  const byChannel = new Map()
  const byModel = new Map()
  const totals = { input: 0, output: 0, cached: 0, total: 0, calls: 0 }

  for (const record of limited) {
    const input = Number.isFinite(record.input) ? record.input : 0
    const output = Number.isFinite(record.output) ? record.output : 0
    const cached = Number.isFinite(record.cached) ? record.cached : 0
    const total = Number.isFinite(record.total) ? record.total : input + output
    const day = typeof record.day === 'string' ? record.day : 'unknown'
    const channel = typeof record.channel === 'string' ? record.channel : 'unknown'
    const model = typeof record.model === 'string' ? record.model : 'unknown'

    addTo(byDay, day, { input, output, cached, total, calls: 1 })
    addTo(byChannel, channel, { input, output, cached, total, calls: 1 })
    addTo(byModel, model, { input, output, cached, total, calls: 1 })
    totals.input += input
    totals.output += output
    totals.cached += cached
    totals.total += total
    totals.calls += 1
  }

  return {
    root: ledgerRoot(),
    files: files.length,
    records: limited.length,
    totals,
    byDay: sortedEntries(byDay),
    byChannel: sortedEntries(byChannel),
    byModel: sortedEntries(byModel),
  }
}

/** Add one record's counters into a grouping. */
function addTo(grouping, key, delta) {
  const entry = grouping.get(key) ?? { input: 0, output: 0, cached: 0, total: 0, calls: 0 }
  entry.input += delta.input
  entry.output += delta.output
  entry.cached += delta.cached
  entry.total += delta.total
  entry.calls += delta.calls
  grouping.set(key, entry)
}

/** Grouping entries as a sorted array, most-used first. */
function sortedEntries(grouping) {
  return [...grouping.entries()]
    .map(([key, value]) => ({ key, ...value }))
    .sort((left, right) => right.total - left.total)
}

/** Keep only records from the last N UTC days. */
function filterByDays(records, days) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000
  return records.filter((record) => Number.isFinite(record.ts) && record.ts >= cutoff)
}

/**
 * Apply a channel command: enable, disable, or reset health.
 *
 * The mutation goes through the roster the adapter holds, so a channel toggled
 * from the settings page takes effect on the very next request — no reload, and
 * no separate publish step.
 */
function applyChannelCommand(id, body, deps) {
  if (typeof id !== 'string' || id.length === 0) {
    return { status: 400, body: { ok: false, error: 'missing-channel-id' } }
  }
  const action = typeof body.action === 'string' ? body.action : ''
  const channels = deps.roster().channels ?? []
  const target = channels.find((channel) => channel.id === id)
  if (target === undefined) {
    return { status: 404, body: { ok: false, error: 'unknown-channel' } }
  }

  if (action === 'enable' || action === 'disable') {
    setDisabled(target, action === 'disable')
    deps.persistHealth?.()
    return {
      status: 200,
      body: { ok: true, channel: id, disabled: action === 'disable' },
    }
  }
  if (action === 'reset') {
    // A reset clears the failure ladder but keeps the channel's identity, so it
    // is the "try this again now" button rather than a re-enable.
    target.health = {
      ...target.health,
      status: 'healthy',
      failures: 0,
      cooldownUntil: 0,
      lastError: undefined,
    }
    deps.persistHealth?.()
    return { status: 200, body: { ok: true, channel: id, reset: true } }
  }
  return { status: 400, body: { ok: false, error: 'unknown-action' } }
}

/** Parse the query string of a request URL. */
function queryOf(req) {
  const url = safeUrl(req.url)
  if (url === undefined) return {}
  const out = {}
  for (const [key, value] of url.searchParams) {
    const numeric = Number(value)
    out[key] = Number.isFinite(numeric) ? numeric : value
  }
  return out
}

/** Parse a request URL, tolerating a host that hands us a relative path. */
function safeUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    return new URL(raw, 'http://localhost')
  } catch {
    return undefined
  }
}

/**
 * Read a JSON request body with a hard size cap.
 *
 * `Content-Length` is a hint, not a guarantee, so the cap is enforced against
 * the bytes actually received: a chunked body with no length header is bounded
 * by the same counter.
 *
 * @returns the parsed value, `null` when not valid JSON, or
 *          {@link PAYLOAD_TOO_LARGE} when the cap was hit.
 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        settled = true
        req.destroy()
        resolve(PAYLOAD_TOO_LARGE)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(JSON.parse(text.length > 0 ? text : '{}'))
      } catch {
        resolve(null)
      }
    })
    req.on('error', () => {
      if (settled) return
      settled = true
      resolve(null)
    })
  })
}

/** Write a JSON response. */
function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    // Per-machine, per-user state: a cached copy would outlive the ledger.
    'cache-control': 'no-store',
  })
  res.end(body)
}
