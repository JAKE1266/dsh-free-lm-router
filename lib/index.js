/**
 * dsh-free-lm-router — host half.
 *
 * Responsibilities, in order of importance:
 *
 *   1. Be a well-behaved cordis plugin: export `name` / `inject` / `Config` /
 *      `apply`, touch nothing it does not own, and never throw out of `apply`.
 *      One throwing entry factory takes down the entire web shell.
 *
 *   2. Register ONE LLM provider route (`free-lm-pool`) that serves every
 *      configured free channel. The route name never changes, so adding or
 *      removing a channel in `cordis.yml` is a `listModels` change rather than
 *      a re-registration — the model selector updates without a restart.
 *
 *   3. Own the channel health state. Which channel is cooling, exhausted or
 *      disabled is durable, because it must survive a restart: a channel that
 *      burned its daily quota an hour ago must still be benched now.
 *
 *   4. Own the usage ledger. One JSONL file per day under the harness home,
 *      appended to after every successful call.
 *
 * The plugin ships no runtime dependencies. Every optional platform seam
 * (`@deepseek-ai/dsh-llm`, `schemastery`) is resolved lazily and degrades, for
 * the reason documented in `lib/store.js`: a top-level import that does not
 * resolve throws while the module is being evaluated, before `apply` ever runs,
 * and the plugin then fails silently.
 */

import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { channelStatePath, ensureStateRoot, ledgerRoot, readJsonOrEmpty, writeJsonAtomic, appendJsonl, listLedgerFiles, readLedgerFile, pruneLedger } from './store.js'
import { dayKey, normalizeChannel, applyHealth, serializeHealth, healExpiredCooldown } from './router.js'
import { createAdapter, llmError, PROVIDER_ROUTE } from './llm-adapter.js'
import { registerRoutes } from './routes.js'

/** Plugin identity for cordis.yml rows; must match the patch entry id. */
export const name = 'dsh-free-lm-router'

/**
 * Hard dependencies.
 *
 * Only `llm` is required: it is the service the provider route registers on,
 * and without it there is nothing for this plugin to do.
 *
 * `webServer` and `credentials` are read opportunistically through `ctx.get`
 * rather than injected. Treating them as hard dependencies would leave the
 * entry permanently pending on a composition that omits either one — and cordis
 * never calls `apply` for a pending entry, so there is no runtime fallback once
 * they are declared here.
 */
export const inject = ['llm']

/**
 * Plugin configuration, projected from the loader patch entry.
 *
 * Built lazily through {@link buildConfig} so that a missing schemastery
 * builder costs us the settings form, not the whole plugin: `apply` then
 * receives whatever raw object the patch carried, and normalizes every field
 * itself.
 */
export const Config = buildConfig()

/**
 * Resolve a Schemastery builder without a static import.
 *
 * See the note at the top of this file: a missing builder must degrade to "no
 * settings form", never to "plugin did not load". Both spellings are tried
 * because the package has been published under each.
 *
 * WHERE the search starts matters more than it looks, and this was measured
 * against a real `link:` install rather than assumed. Node resolves a symlink to
 * its REALPATH before evaluating a module, so for a plugin installed as
 * `link:<source dir>` the module's `import.meta.url` is the SOURCE directory —
 * not the profile's `node_modules`. A `createRequire` anchored only there finds
 * nothing, because the source checkout has no `node_modules` of its own, and the
 * builder silently goes missing. The symptom is not an error: the plugin mounts
 * and serves models, and only the settings form is quietly absent.
 *
 * So several anchors are tried, most specific first:
 *
 *   1. this module's own URL — correct for an ordinary installed package;
 *   2. the current working directory — the profile root, which is where the
 *      harness actually runs from;
 *   3. every ancestor of the source directory — which is how a `link:` install
 *      reaches the profile's store through the junction it was launched from.
 *
 * The readiness check accepts a builder that is a FUNCTION or an object: the
 * installed package exports a callable namespace whose `typeof` is 'function',
 * so an object-only guard rejects the real package too.
 */
function loadSchemastery() {
  for (const base of requireAnchors()) {
    let require
    try {
      require = createRequire(base)
    } catch {
      continue
    }
    for (const spec of ['@deepseek-ai/schemastery', 'schemastery']) {
      try {
        const loaded = require(spec)
        // `default` first: an ESM interop wrapper may park the namespace there.
        for (const candidate of [loaded?.default, loaded]) {
          if (candidate === null || candidate === undefined) continue
          const kind = typeof candidate
          if ((kind === 'object' || kind === 'function') && typeof candidate.object === 'function') {
            return candidate
          }
        }
      } catch {
        // Try the next spelling, then the next anchor.
      }
    }
  }
  return null
}

/**
 * Candidate bases for `createRequire`, most specific first.
 *
 * Duplicates are dropped so the search does not walk the same directory twice.
 * A failure to compute any of them is not fatal: the remaining anchors still
 * get their turn, and an empty list simply means "no schema".
 */
function requireAnchors() {
  const bases = []
  const add = (value) => {
    if (typeof value === 'string' && value.length > 0 && !bases.includes(value)) bases.push(value)
  }
  add(import.meta.url)
  try {
    // The process CWD is the profile root in a real launch, which is where the
    // harness's own dependencies are resolvable from.
    add(`${pathToFileURL(`${process.cwd()}/`).href}`)
  } catch {
    // No usable CWD: the remaining anchors decide.
  }
  try {
    // Walk up from this module's directory. A `link:` install puts us inside
    // the source checkout, whose ancestors are not the profile — but an
    // ordinary install puts us inside `node_modules`, whose ancestors are.
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let depth = 0; depth < 8; depth += 1) {
      add(`${pathToFileURL(`${dir}/`).href}`)
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch {
    // A non-file URL: only the earlier anchors apply.
  }
  return bases
}

/** Build the plugin configuration schema, or `undefined` when unavailable. */
function buildConfig() {
  const z = loadSchemastery()
  if (z === null) return undefined

  const model = z.object({
    id: z.string().required(),
    name: z.string(),
    contextWindow: z.number().step(1).min(1024),
  })
  const channel = z.object({
    id: z.string().required(),
    displayName: z.string(),
    baseURL: z.string().required(),
    // Marked as a credential reference so the settings form renders it as a
    // reference name rather than a free-text field that invites pasting a key.
    apiKeyEnv: z.string().role('credential-ref'),
    headers: z.dict(z.string()),
    priority: z.number().step(1).min(0).max(1000000),
    dailyTokenBudget: z.natural(),
    timeoutMs: z.natural(),
    models: z.array(model),
  })
  return z.object({
    channels: z.array(channel),
    ledger: z.object({
      enabled: z.boolean().default(true),
      retentionDays: z.natural().default(90),
    }),
    routes: z.object({
      enabled: z.boolean().default(true),
    }),
  }).volatile()
}

// ── durable state ───────────────────────────────────────────────────────────

/**
 * Persist channel health.
 *
 * Only health is written here: the channels themselves (endpoints, models,
 * key references) live in `cordis.yml` and remain the single source of truth, so
 * this file never grows stale about what the user configured.
 */
function persistHealthToDisk(channels) {
  writeJsonAtomic(channelStatePath(), { channels: serializeHealth(channels) })
}

// ── plugin entry ────────────────────────────────────────────────────────────

/**
 * Mount the plugin.
 *
 * @param ctx - host cordis context, with `llm` injected and `webServer` /
 *              `credentials` read opportunistically.
 * @param config - the validated {@link Config} value.
 */
export function apply(ctx, config) {
  // ── NOTHING here may hold the fiber open ────────────────────────────────────
  //
  // This entry point must reach ACTIVE synchronously. A cordis fiber that never
  // settles is reported as a failed entry, and the desktop shell then refuses to
  // start at all ("应用无法启动或已意外停止") — so anything that could keep the
  // fiber open is a liability out of all proportion to what it buys.
  //
  // A `ctx.inject(['settings'], …)` call was REMOVED here after a real boot
  // failure. It started a child fiber that stays pending until a `settings`
  // service appears, and keeping this plugin's settings out of the global `auto`
  // aggregate is far too small a benefit to risk the application refusing to
  // start. The plugin now owns no injected child at all; `settings` is not read
  // anywhere in this file.
  //
  // Every optional service below is probed with `ctx.get`, and the whole body is
  // synchronous. `resolveApiKey` is async but runs at REQUEST time, long after
  // activation has settled.

  /**
   * Read the configuration as it stands NOW.
   *
   * The loader hands `apply` a projected config object, and for a `.volatile()`
   * schema each field is a live wrapper: calling `get()` after a settings edit
   * yields the edited value. Reading once and caching the result — which is the
   * obvious implementation — makes `loader/volatile-update` a no-op, because
   * rebuilding would replay the original channels forever. That is the
   * difference between "adding a channel takes effect immediately" and "adding a
   * channel silently does nothing until a restart".
   *
   * A host generation that hands us a plain frozen object still works: the value
   * simply never changes, and the rebuild is idempotent.
   */
  const currentConfig = () => {
    try {
      return config ?? {}
    } catch {
      return {}
    }
  }

  const resolved = normalizeConfig(currentConfig())

  // The live channel roster. It is rebuilt from the CURRENT configuration on
  // every read, so a configuration edit reaches the next request without any
  // reload — but the health rows are carried over by channel id, so an edit
  // does not resurrect a channel that is cooling, exhausted or disabled.
  let channels = []

  /**
   * Clear expired cooldowns on the live channel objects, in place.
   *
   * This runs on every roster read, so a transient network blip heals itself
   * while the process is still running instead of requiring an app restart.
   * The rule itself lives in `router.js` (`healExpiredCooldown`) so it is a
   * unit-testable pure function shared with the settings page; mutating in
   * place matters because the adapter writes `recordFailure` onto these same
   * objects mid-request — replacing the array would silently drop that state.
   *
   * A heal is written back to disk immediately. Otherwise the stale COOLING
   * row would survive in `state.json` and be re-applied on the next process
   * start, undoing the recovery we just performed. The write is best-effort:
   * a read-only home must never break a model call.
   *
   * DISABLED / EXHAUSTED are never touched: those need a human.
   */
  const healExpiredCooldowns = (list) => {
    const now = Date.now()
    let healed = false
    for (const channel of list) {
      if (healExpiredCooldown(channel, now)) healed = true
    }
    if (healed) {
      try {
        persistHealthToDisk(list)
      } catch {
        // A ledger write is never a reason to fail a request.
      }
    }
    return list
  }

  const rebuild = () => {
    const next = normalizeConfig(currentConfig())
    // Seed from the FILE so an operator editing state.json by hand is honoured
    // without a restart. Then carry over the in-memory state the file may not
    // have caught up with yet. The whole health block is carried, not just the
    // status: `tokensToday` and `budgetDay` drive the daily budget, so copying
    // only the cooldown fields would silently roll back yesterday's spend and
    // let a budgeted channel serve past its cap.
    const disk = readHealth()
    const liveById = new Map(channels.map((c) => [c.id, c]))
    channels = next.channels.map((channel, index) => {
      const built = applyHealth(normalizeChannel(channel, index), disk)
      const live = liveById.get(built.id)
      if (live !== undefined) {
        const lh = live.health
        const bh = built.health
        // A human/hard-failure bench always wins over a config edit.
        const benchWins = lh.status === 'disabled' || lh.status === 'exhausted'
        // A cooldown recorded this tick is newer than the file's.
        const fresherCooldown = lh.status === 'cooling' && lh.cooldownUntil > bh.cooldownUntil
        // Today's token spend only ever grows within a day; take the larger so
        // a budget cannot be dodged by editing the config.
        const sameDay = lh.budgetDay === bh.budgetDay
        const tokens = sameDay ? Math.max(lh.tokensToday, bh.tokensToday) : bh.tokensToday
        bh.tokensToday = tokens
        if (benchWins || fresherCooldown) {
          bh.status = lh.status
          bh.failures = lh.failures
          bh.cooldownUntil = lh.cooldownUntil
        }
        if (lh.lastSuccessAt > bh.lastSuccessAt) {
          bh.lastSuccessAt = lh.lastSuccessAt
          bh.lastError = lh.lastError
        }
      }
      return built
    })
    return healExpiredCooldowns(channels)
  }
  rebuild()

  const persistHealth = () => {
    persistHealthToDisk(channels)
  }

  /**
   * The roster handed to the adapter.
   *
   * Returns the SAME channel objects each call, because the adapter writes
   * `recordFailure()` / `recordSuccess()` directly onto them and expects those
   * mutations to persist into the next request. Replacing the array here would
   * silently discard a failure the adapter just recorded.
   *
   * Expired cooldowns are healed in place on every read, so a transient network
   * blip cannot keep a channel benched for the rest of the process's life.
   */
  const roster = () => {
    healExpiredCooldowns(channels)
    return {
      channels,
      persist: persistHealth,
    }
  }

  // Seed the ledger directory once. A failure here is not fatal: the ledger is
  // best-effort, and losing a usage record must never fail a model call.
  ensureStateRoot()
  pruneLedger(resolved.ledger.retentionDays)
  /**
   * Resolve one channel's API key.
   *
   * Mirrors the harness's own adapters: the credentials seam first, then the
   * launch environment, and never the configuration. An unset reference is a
   * `MISSING_CREDENTIAL`, which fails that channel (and lets the failover move
   * on) rather than the whole request.
   *
   * A channel with NO `apiKeyEnv` is a DIFFERENT case and is deliberately
   * allowed to proceed with no key: some endpoints are anonymous by design
   * (OVHcloud AI Endpoints serves 2 requests/minute/IP/model with no credential
   * at all). Refusing those would exclude the one class of channel that works
   * without any signup — the most immediately useful kind. The adapter sends no
   * `authorization` header for such a channel.
   *
   * @returns the key to send, or `undefined` for an anonymous channel.
   */
  /**
   * 读取一个本插件没有 `inject` 声明的可选服务。
   *
   * cordis 的 `ctx.get(name)` 在未声明 inject 时**直接抛错**（`cannot get property
   * "x" without inject`），所以「用 ctx.get 探测可选服务」这个写法在任何组合里都会
   * 走进 catch 并拿到 undefined —— 结果就是路由、凭据、webRuntime 三个可选能力在
   * 0.2.x 上全部静默失效：面板报「host half is not running」，带 key 的渠道也拿不
   * 到 key。
   *
   * `ctx.reflect.get(name, true)` 是 cordis 自带的「不要求 inject 的读取」，且
   * strict=true 时只返回已 ACTIVE 的实现，语义正好是这里要的。旧版 cordis 没有
   * reflect 时退回 `ctx.get`。
   */
  const softGet = (name) => {
    try {
      const reflect = ctx.reflect
      if (reflect !== undefined && reflect !== null && typeof reflect.get === 'function') {
        const value = reflect.get(name, true)
        if (value !== undefined) return value
      }
    } catch { /* 落到下面的兜底 */ }
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }

  const resolveApiKey = async (channel) => {
    const ref = channel.apiKeyEnv
    // No reference configured: an anonymous channel, not an error.
    if (ref === undefined || ref.length === 0) return undefined
    // A missing credential store must fall through to the launch environment,
    // not abort the request.
    const credentials = softGet('credentials')
    const hit = credentials !== undefined && credentials !== null && typeof credentials.resolve === 'function'
      ? (await credentials.resolve(ref))?.value
      : readEnv(ref)
    if (typeof hit === 'string' && hit.length > 0) {
      const trimmed = hit.trim()
      if (trimmed.length === 0) {
        throw makeError(`channel "${channel.id}": ${ref} resolved to a blank key`, 'INVALID_CREDENTIAL')
      }
      // The key must survive an HTTP header verbatim: anything outside
      // printable ASCII would be refused by `fetch` with an opaque error.
      if (!/^[\x21-\x7E]+$/.test(trimmed)) {
        throw makeError(`channel "${channel.id}": ${ref} contains characters no HTTP header can carry`, 'INVALID_CREDENTIAL')
      }
      return trimmed
    }
    throw makeError(
      `channel "${channel.id}": ${ref} is not set — store it through the credentials service or export it`,
      'MISSING_CREDENTIAL',
    )
  }

  /** Record one completed call in the usage ledger. */
  const onUsage = (channel, usage, options) => {
    // Read the switch live, not from the mount-time snapshot: turning the
    // ledger off in the settings form must stop the writes immediately.
    if (!normalizeConfig(currentConfig()).ledger.enabled) return
    const record = {
      ts: Date.now(),
      day: dayKey(),
      channel: channel.id,
      model: options?.model ?? '',
      provider: PROVIDER_ROUTE,
      input: usage?.inputTokens ?? 0,
      output: usage?.outputTokens ?? 0,
      cached: usage?.cacheReadTokens ?? 0,
      total: usage?.totalTokens ?? ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0)),
    }
    // Append-only by design: a record already reported must never be rewritten,
    // or a crash mid-write would silently bill the user twice.
    appendJsonl(join(ledgerRoot(), `${record.day}.jsonl`), record)
  }

  const log = {
    warn: (message, error) => {
      try {
        if (error !== undefined) ctx.logger?.warn?.(message, error)
        else ctx.logger?.warn?.(message)
      } catch {
        // A logger that throws must not take the call down with it.
      }
    },
  }

  const adapter = createAdapter({
    roster,
    resolveApiKey,
    onUsage,
    onChannelEvent: (channel, kind, code) => {
      log.warn(`free-lm-router: channel "${channel.id}" ${kind} with ${code}`)
    },
    log,
  })

  // Register the single provider route. A failure here means another adapter
  // already owns `free-lm-pool`, which is a composition error worth surfacing —
  // but it is logged rather than thrown, so a conflicting plugin cannot stop the
  // entire web shell from booting.
  let registration
  const ensureRegistration = () => {
    try {
      rebuild()
      if (registration === undefined) {
        // An empty route set is rejected by the registry
        // (`INVALID_ADAPTER`), so the route is only registered once at least one
        // channel exists. Configuration that adds the first channel then picks
        // it up through the `volatile-update` listener below.
        if (channels.length === 0) return
        registration = ctx.llm.registerAdapter([PROVIDER_ROUTE], adapter)
        return
      }
      // The route name is constant, so there is nothing to replace — but the
      // call is kept to surface a conflict the same way in both branches.
      registration.replace([PROVIDER_ROUTE])
    } catch (error) {
      log.warn('free-lm-router: could not register its provider route', error)
    }
  }
  ensureRegistration()

  // Configuration changes arrive as a volatile update. Rebuilding the roster
  // here is what makes a channel added to `cordis.yml` appear in the model
  // selector without a restart.
  const offVolatile = ctx.on('loader/volatile-update', () => {
    try {
      ensureRegistration()
    } catch (error) {
      log.warn('free-lm-router: configuration update failed', error)
    }
  })

  // The browser-facing routes: channel status, ledger queries, and the
  // enable/disable toggles the settings page drives.
  //
  // 为什么要用 `ctx.inject(['webServer'], …)` 起子 fiber，而不是 `ctx.get`：
  //
  //   - cordis 的 `ctx.get('webServer')` 在**没有声明 inject** 时直接抛错
  //     （`cannot get property "webServer" without inject`），所以「用 ctx.get
  //     探测可选服务」这个写法在任何组合里都会走进 catch 并拿到 undefined。
  //     这正是面板报「host half of this plugin is not running」、接口 404 的原因。
  //   - `ctx.reflect.get('webServer')` 也拿不到：它按 isolate key 查 store，而
  //     webServer 是别的 fiber 提供的，查不到。
  //
  // 子 fiber 的好处是它只影响自己：webServer 存在时子 fiber 激活并挂路由，不存在
  // 时子 fiber 停在 pending —— 父 fiber 仍然同步到达 ACTIVE，启动审计只看顶层
  // entry，不会因此判定失败。官方插件 dsh-wtq-pool 用的就是这个模式。
  let disposeRoutes
  if (resolved.routes.enabled) {
    ctx.inject(['webServer'], (webCtx) => {
      const webServer = webCtx.webServer
      if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') return
      try {
        disposeRoutes = registerRoutes(webServer, {
          roster,
          resolveApiKey,
          isTrustedHost: makeHostFence(webCtx),
          persistHealth,
          log,
        })
      } catch (error) {
        log.warn('free-lm-router: could not register its HTTP routes', error)
      }
    })
  }

  ctx.effect(() => () => {
    offVolatile?.()
    disposeRoutes?.()
    registration?.()
    persistHealth()
  })
}

/**
 * The HTTP host fence.
 *
 * This is a DNS-rebinding and cross-site defence, not authentication. It stops
 * a page the user happens to visit from reaching the local state file by
 * pointing an attacker-controlled hostname at 127.0.0.1: DNS rebinding needs a
 * name, while an IP-literal Host is safe on any port. A present `Origin` must
 * match, so the `no-cors` shapes a cross-site page can send cannot mutate state.
 */
function makeHostFence(ctx) {
  const trustedHosts = (() => {
    try {
      // `ctx.get` throws without an `inject` declaration; `ctx.reflect.get` is the
      // cordis-sanctioned read for a service this plugin does not depend on.
      const runtime = ctx.reflect !== undefined && ctx.reflect !== null && typeof ctx.reflect.get === 'function'
        ? ctx.reflect.get('webRuntime', true)
        : ctx.get('webRuntime')
      const value = runtime?.trustedHosts
      return Array.isArray(value) ? value : []
    } catch {
      // A host generation that renamed the field must degrade to loopback-only,
      // never to "trust everything".
      return []
    }
  })()
  const loopback = new Set(['127.0.0.1', 'localhost', '::1'])
  const allowed = new Set(loopback)
  for (const entry of trustedHosts) {
    if (typeof entry === 'string' && entry.length > 0) allowed.add(stripPort(entry))
  }
  return (req) => {
    const host = req?.headers?.host
    if (typeof host !== 'string' || host.length === 0) return false
    const hostname = stripPort(host)
    if (hostname === undefined || hostname.length === 0 || !allowed.has(hostname)) return false
    // A cross-site form POST carries `sec-fetch-site: cross-site`, which the
    // browser sets itself and a page cannot forge.
    if (req.headers['sec-fetch-site'] === 'cross-site') return false
    // Absent Origin (curl, a same-origin navigation, tests) is allowed: the
    // Host check above is what keeps remote attackers out. A present Origin
    // must match.
    const origin = req.headers.origin
    if (origin === undefined || origin === null || origin === 'null') return true
    try {
      return allowed.has(stripPort(new URL(origin).host))
    } catch {
      return false
    }
  }
}

/** Strip the port from a Host header value, keeping IPv6 brackets intact. */
function stripPort(authority) {
  const value = String(authority)
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    return close === -1 ? undefined : value.slice(1, close)
  }
  const colon = value.lastIndexOf(':')
  return colon === -1 ? value : value.slice(0, colon)
}

/** Read an environment variable, tolerating a host without `process.env`. */
function readEnv(name) {
  try {
    const value = process.env?.[name]
    return typeof value === 'string' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Build an `LlmError`-shaped error for the credential path.
 *
 * Delegates to the adapter's `llmError` rather than re-implementing it: the
 * frozen `failure` envelope it attaches is what keeps the code from degrading
 * to `UNKNOWN` when the service normalizes a thrown adapter error, and a second
 * copy of that shape would be a second chance to get it wrong.
 */
function makeError(message, code) {
  return llmError(message, code)
}

/** Read the persisted health rows; a missing or corrupt file degrades to `{}`. */
function readHealth() {
  const raw = readJsonOrEmpty(channelStatePath())
  const rows = {}
  for (const [id, row] of Object.entries(raw?.channels ?? {})) {
    if (row !== null && typeof row === 'object') rows[id] = row
  }
  return rows
}

/**
 * Unwrap a Schemastery volatile field.
 *
 * A `.volatile()` field does not project as its value: the loader hands it over
 * as a wrapper exposing `get()`, so the live value can be re-read after a
 * settings edit without the plugin re-mounting.
 *
 * Two shapes have to be handled, and the outer one was measured against the real
 * loader rather than guessed:
 *
 *   - `.volatile()` on the OBJECT schema makes the WHOLE config one wrapper:
 *     `config` itself has `{ get }` and no `channels` property at all. Reading
 *     `config.channels` then yields `undefined`, `Array.isArray` is false, and
 *     the plugin silently ends up with ZERO channels — it mounts, registers
 *     nothing, and serves nothing.
 *   - `.volatile()` on a FIELD makes each field a wrapper, so the unwrap has to
 *     happen per field as well.
 *
 * Anything that is not a wrapper is returned unchanged, so a plain object config
 * (the no-schemastery path, and every unit test) behaves exactly as before.
 */
function unwrapField(value) {
  if (value === null || value === undefined) return value
  if (typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * Normalize the projected configuration into a shape `apply` can rely on.
 *
 * Every field is re-validated here, because the configuration is hand-editable
 * and a typo must not become a crash. `Config` being absent (no schemastery)
 * lands in the same path, so both spellings converge.
 *
 * The config object is unwrapped FIRST (see {@link unwrapField}) and each field
 * again afterwards, because either level may be the volatile one.
 */
export function normalizeConfig(config) {
  const source = unwrapField(config) ?? {}
  const rawChannels = unwrapField(source.channels)
  const channels = []
  const seenIds = new Set()
  const list = Array.isArray(rawChannels) ? rawChannels : []
  for (let index = 0; index < list.length; index += 1) {
    let channel
    try {
      channel = normalizeChannel(list[index], index)
    } catch {
      continue
    }
    // A duplicate id would make the two channels share one health row, so the
    // second one is dropped rather than silently aliasing the first.
    if (seenIds.has(channel.id)) continue
    // A duplicate model id across channels means one channel is permanently
    // shadowed — the failover always picks the higher-priority one. That is a
    // configuration mistake worth refusing, because the user believes both
    // channels are serving traffic.
    const clash = channels.find((existing) => existing.models.some((m) => channel.models.some((c) => c.id === m.id)))
    if (clash !== undefined) continue
    seenIds.add(channel.id)
    channels.push(channel)
  }

  const ledger = unwrapField(source.ledger) ?? {}
  const routes = unwrapField(source.routes) ?? {}
  return {
    channels,
    ledger: {
      enabled: ledger.enabled !== false,
      retentionDays: Number.isFinite(ledger.retentionDays) && ledger.retentionDays > 0
        ? Math.floor(ledger.retentionDays)
        : 90,
    },
    routes: { enabled: routes.enabled !== false },
  }
}

/**
 * Re-exported for the routes module and for tests.
 *
 * The channel toggles live in `lib/routes.js`, which owns the mutations the
 * settings page drives; exposing a second implementation here would give the
 * plugin two sources of truth for the same state.
 */
export { ledgerRoot, listLedgerFiles, readLedgerFile, channelStatePath, dayKey }

