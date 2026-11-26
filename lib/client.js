/**
 * dsh-free-lm-router — browser half (client plugin bundle).
 *
 * Loaded by dsh-client-modules through the vendored cordis Loader's lazy CJS
 * module table (`window.__ModuleLoader__.load`). The factory body is plain CJS
 * whose `require` resolves against the shell's module table, so only platform
 * seeds and registered client bundles may be required.
 *
 * Shape of the thing:
 *
 *   - a settings section under the harness's own settings page, listing every
 *     channel with its live health, today's token spend, and the enable /
 *     disable toggles;
 *   - a usage panel over the ledger, charted by day and broken down by channel
 *     and model;
 *   - no input at all — this plugin reads local state and writes nothing it
 *     does not own, so there is no form, no key field, and no secret handling.
 *
 * Defensive posture: `apply` must never throw. One throwing entry factory
 * aggregates into "Failed to load plugins" and takes the whole web shell down,
 * so every platform seed is probed inside a try and every optional service is
 * read through `ctx.get` with an undefined check.
 */

window.__ModuleLoader__.load({
  id: 'dsh-free-lm-router',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const PLUGIN_ID = 'dsh-free-lm-router'
    const API_PATH = '/free-lm-router/api'

    // ── platform seeds ──────────────────────────────────────────────────────
    // Probed, never assumed: a seed rename upstream must degrade to an invisible
    // plugin, not a white screen.
    const seedProbe = { lastError: null }
    const requireSeed = (name) => {
      try {
        return require(name)
      } catch (err) {
        seedProbe.lastError = err
        return null
      }
    }

    const React = requireSeed('react')
    const jsxRuntime = requireSeed('react/jsx-runtime')
    // `h` mirrors React.createElement. The two JSX runtimes differ in a way
    // that matters: `jsx(type, props)` takes ONE child, `jsxs(type, props)` takes
    // an ARRAY. Passing an array to `jsx` silently renders nothing.
    const h = (type, props, ...children) => {
      if (jsxRuntime && typeof jsxRuntime.jsxs === 'function' && typeof jsxRuntime.jsx === 'function') {
        return children.length > 1
          ? jsxRuntime.jsxs(type, { ...(props || {}), children })
          : jsxRuntime.jsx(type, { ...(props || {}), children: children[0] })
      }
      return React.createElement(type, props, ...children)
    }

    if (React === null || typeof React.createElement !== 'function') {
      // No React: stay invisible rather than break the shell.
      try { console.warn(`[${PLUGIN_ID}] react seed unavailable; plugin disabled`) } catch {}
      exports.name = PLUGIN_ID
      exports.inject = []
      exports.apply = () => {}
      return module.exports
    }
    const { useState, useEffect, useCallback, useRef } = React

    /** The CSS class namespace, so no rule here can reach the rest of the UI. */
    const CSS_SCOPE = 'flr-root'

    const styles = (() => {
      try { return requireSeed('styles') } catch { return null }
    })()
    const removeStyles = styles && typeof styles.insert === 'function'
      ? styles.insert(`.${CSS_SCOPE}{font:inherit;color:inherit}`)
      : () => {}

    // ── persistence ─────────────────────────────────────────────────────────
    // The host half owns the durable copy. localStorage is only a UI seed,
    // because DSH Desktop rebinds its web port each launch and the origin
    // (hence the storage scope) changes with it.
    const SEED_KEY = `${PLUGIN_ID}.seed`

    const readSeed = () => {
      try {
        const raw = window.localStorage.getItem(SEED_KEY)
        if (raw === null) return null
        const parsed = JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' ? parsed : null
      } catch {
        return null
      }
    }
    const writeSeed = (state) => {
      try {
        window.localStorage.setItem(SEED_KEY, JSON.stringify(state))
      } catch {
        // Quota or a privacy mode: the host copy is still authoritative.
      }
    }

    /** Fetch the durable status; resolves null on any failure. */
    const fetchStatus = async () => {
      try {
        const res = await fetch(`${API_PATH}/status`, { headers: { accept: 'application/json' } })
        if (!res.ok) return null
        const body = await res.json()
        if (!body || body.ok !== true || typeof body.status !== 'object') return null
        return body.status
      } catch {
        return null
      }
    }

    /** Fetch the ledger summary; resolves null on any failure. */
    const fetchUsage = async () => {
      try {
        const res = await fetch(`${API_PATH}/usage`, { headers: { accept: 'application/json' } })
        if (!res.ok) return null
        const body = await res.json()
        if (!body || body.ok !== true || typeof body.usage !== 'object') return null
        return body.usage
      } catch {
        return null
      }
    }

    /** Post a channel command; resolves true on success. */
    const sendCommand = async (channelId, action) => {
      try {
        const res = await fetch(`${API_PATH}/channels/${encodeURIComponent(channelId)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action }),
        })
        return res.ok
      } catch {
        return false
      }
    }

    /** Poll every `ms` while mounted; the returned disposer stops it. */
    const usePolling = (load, ms, deps) => {
      const [value, setValue] = useState(null)
      const [error, setError] = useState(null)
      const alive = useRef(true)
      useEffect(() => {
        alive.current = true
        let timer
        const tick = async () => {
          const next = await load()
          if (!alive.current) return
          setValue(next)
          setError(next === null ? new Error('unavailable') : null)
          timer = setTimeout(tick, ms)
        }
        void tick()
        return () => {
          alive.current = false
          clearTimeout(timer)
        }
      }, deps)
      return { value, error }
    }

    // ── rendering ───────────────────────────────────────────────────────────

    const StatusDot = ({ status }) => h('span', {
      className: `flr-dot flr-dot-${status}`,
      title: status,
    })

    /**
     * One channel row.
     *
     * The key reference is shown because the user must know WHICH variable to
     * set; the key itself is never fetched, so it cannot be displayed.
     */
    const ChannelRow = ({ channel, onToggle, busy }) => {
      // No budget configured is a distinct state from "budget exhausted", and
      // printing a dash for it would read as missing data.
      const spend = channel.budget === null || channel.budget === undefined
        ? 'no daily budget'
        : `${formatCount(channel.budget.spent)} / ${formatCount(channel.budget.limit)} tokens today`
      const disabled = channel.status === 'disabled'
      return h('div', { className: 'flr-row', key: channel.id },
        h(StatusDot, { status: channel.status }),
        h('div', { className: 'flr-row-main' },
          h('div', { className: 'flr-row-title' }, channel.displayName || channel.id),
          h('div', { className: 'flr-row-sub' },
            channel.models.map((m) => m.id).join(', ') || 'no models',
          ),
          h('div', { className: 'flr-row-sub faint' },
            channel.apiKeyEnv ? `key: ${channel.apiKeyEnv}` : 'no key configured',
            ' · ',
            `priority ${channel.priority}`,
            ' · ',
            spend,
          ),
          channel.lastError ? h('div', { className: 'flr-row-sub warn' }, `last error: ${channel.lastError}`) : null,
        ),
        h('button', {
          className: 'flr-btn',
          disabled: busy === true,
          onClick: () => onToggle(channel.id, !disabled),
        }, disabled ? 'Enable' : 'Disable'),
      )
    }

    /** The channel list with its live status. */
    const ChannelsPanel = () => {
      const { value, error } = usePolling(fetchStatus, 15_000, [])
      const [busy, setBusy] = useState(null)
      const onToggle = useCallback(async (id, disabled) => {
        setBusy(id)
        try {
          await sendCommand(id, disabled ? 'disable' : 'enable')
          // The next poll picks the new state up; nothing is cached locally.
          setTimeout(() => setBusy(null), 300)
        } finally {
          setTimeout(() => setBusy(null), 300)
        }
      }, [])
      if (value === null) {
        return h('div', { className: 'flr-empty' },
          error === null ? 'loading…' : 'the host half of this plugin is not running')
      }
      if (value.channels.length === 0) {
        return h('div', { className: 'flr-empty' },
          'no channels configured — add them under "Channels" in cordis.yml')
      }
      return h('div', { className: 'flr-list' },
        value.channels
          .slice()
          .sort((a, b) => a.priority - b.priority)
          .map((channel) => h(ChannelRow, { channel, onToggle, busy })),
      )
    }

    /** A tiny horizontal bar chart sized to the tallest value. */
    const Sparkbars = ({ rows, unit }) => {
      if (rows.length === 0) return h('div', { className: 'flr-empty' }, 'no usage recorded yet')
      const peak = Math.max(...rows.map((r) => r.total), 1)
      return h('div', { className: 'flr-bars' }, rows.map((row) => h('div', {
        className: 'flr-bar-wrap',
        key: row.key,
        title: `${row.key}: ${formatCount(row.total)}${unit ? ` ${unit}` : ''} · ${row.calls} calls`,
      },
        h('div', { className: 'flr-bar', style: { height: `${Math.max(2, (row.total / peak) * 100)}%` } }),
        h('div', { className: 'flr-bar-label' }, row.key.slice(5)),
      )))
    }

    /** A ranked table of one grouping. */
    const Breakdown = ({ title, rows, unit }) => {
      if (rows.length === 0) return null
      return h('div', { className: 'flr-breakdown' },
        h('h4', null, title),
        h('table', { className: 'flr-table' },
          h('thead', null, h('tr', null,
            h('th', null, 'name'),
            h('th', { className: 'num' }, 'in'),
            h('th', { className: 'num' }, 'out'),
            h('th', { className: 'num' }, 'calls'),
          )),
          h('tbody', null, rows.map((row) => h('tr', { key: row.key },
            h('td', null, row.key),
            h('td', { className: 'num' }, formatCount(row.input)),
            h('td', { className: 'num' }, formatCount(row.output)),
            h('td', { className: 'num' }, formatCount(row.calls)),
          ))),
        ),
      )
    }

    /** The ledger view: totals, a day chart, and two breakdowns. */
    const UsagePanel = () => {
      const { value } = usePolling(fetchUsage, 30_000, [])
      if (value === null) return h('div', { className: 'flr-empty' }, 'no usage data')
      return h('div', { className: 'flr-usage' },
        h('div', { className: 'flr-totals' },
          h('span', null, `${formatCount(value.totals.total)} tokens total`),
          h('span', { className: 'faint' }, `across ${formatCount(value.totals.calls)} calls`),
          h('span', { className: 'faint' }, `kept for ${value.files} days`),
        ),
        h(Sparkbars, { rows: value.byDay }),
        h(Breakdown, { title: 'By channel', rows: value.byChannel }),
        h(Breakdown, { title: 'By model', rows: value.byModel }),
      )
    }

    /** Thousands-separator formatting, shared by every number on screen. */
    function formatCount(n) {
      if (!Number.isFinite(n)) return '—'
      const rounded = Math.round(n)
      return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    // ── mounting ────────────────────────────────────────────────────────────

    /**
     * 客户端 `layout` 服务，由 apply 填进来。
     *
     * 主区域面板会整块替换会话区，所以面板自己必须提供「返回会话」的入口 ——
     * `layout.selectPanel(null)` 就是官方做法（activePanelId 置空即回到会话）。
     * 没有这个按钮，用户进了面板就只剩「点侧栏里的某个会话」这一条退路。
     */
    let layoutService = null
    const backToConversation = () => {
      try {
        layoutService?.selectPanel(null)
      } catch { /* 布局服务不在时静默：侧栏会话列表仍可退出 */ }
    }

    /**
     * The panel shown when the user picks this plugin in the sidebar.
     *
     * Two tabs in one panel rather than two sidebar entries: channels and usage
     * are the halves of one story (what is serving, and what it has cost), and
     * a second sidebar button would add a duplicate "Free LM Router" row.
     */
    const RouterPanel = () => {
      const [tab, setTab] = useState('channels')
      return h('div', { className: CSS_SCOPE },
        h('div', {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '4px 0 8px',
          },
        },
          h('button', {
            type: 'button',
            title: '返回会话',
            'aria-label': '返回会话',
            onClick: backToConversation,
            style: {
              border: 'none',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              fontSize: '16px',
              lineHeight: 1,
              padding: '2px 6px',
              borderRadius: '6px',
            },
          }, '←'),
          h('span', { style: { fontSize: '13px', opacity: 0.7 } }, 'Free LM Router'),
        ),
        h('div', { className: 'flr-tabs' },
          h('button', {
            className: tab === 'channels' ? 'flr-tab active' : 'flr-tab',
            onClick: () => setTab('channels'),
          }, 'Channels'),
          h('button', {
            className: tab === 'usage' ? 'flr-tab active' : 'flr-tab',
            onClick: () => setTab('usage'),
          }, 'Usage'),
        ),
        tab === 'channels' ? h(ChannelsPanel) : h(UsagePanel),
      )
    }

    /**
     * `apply(ctx)`.
     *
     * Mounts into three seats, each of which may or may not exist in this
     * composition. A missing seat is a normal state — a profile without the
     * settings bundle simply gets a less visible plugin — so every registration
     * is wrapped and never throws.
     */
    exports.name = PLUGIN_ID
    // `slots` 用来挂 UI，`layout` 用来「返回会话」（selectPanel(null)）。
    // 两者都是 web 组合里的核心服务，缺任何一个这个插件本来也失去意义。
    exports.inject = ['slots', 'layout']
    exports.apply = (ctx) => {
      // `ctx.get(name)` THROWS for a service this composition does not mount; it
      // does not return `undefined`. An unguarded call here aborted the client
      // plugin's `apply()`, leaving the boot audit with no fiber for this entry
      // and the shell reporting "web boot: 1 entry did not activate
      // dsh-free-lm-router: failed". The panel is optional by design, so a
      // missing `slots` must degrade to an invisible plugin.
      let slots
      try {
        slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined)
      } catch {
        slots = undefined
      }
      // 0.2.2 起 ctx.get('slots') 不再返回槽位服务，回退到 ctx.slots
      if (slots === undefined || slots === null) {
        try { slots = ctx.slots } catch { slots = undefined }
      }
      try { layoutService = ctx.layout } catch { layoutService = null }
      if (slots === undefined || slots === null || typeof slots.inject !== 'function') {
        try { console.warn(`[${PLUGIN_ID}] slots service unavailable; plugin disabled`) } catch {}
        // 必须返回 undefined。cordis 把 `apply` 的非函数返回值当成 Disposable
        // 处理，返回 `{}` 会让 fiber 在 apply 成功返回之后被判成 FAILED，进而
        // 触发 `web boot: 1 entry did not activate` 把整个 web 壳拖死。
        return undefined
      }

      const disposers = []
      const tryRegister = (fn) => {
        try {
          const dispose = fn()
          if (typeof dispose === 'function') disposers.push(dispose)
          return true
        } catch (error) {
          // One seat refusing us must not stop the others.
          try { console.warn(`[${PLUGIN_ID}] seat registration failed`, error) } catch {}
          return false
        }
      }

      // 1. 左侧栏入口：一行带图标的导航项。`sidebar.panellist` 是 list 槽，
      //    行的 id 就是 panel id（ui-sidebar 用 options.id 建面板表）。
      tryRegister(() => slots.inject('sidebar.panellist', () => slots.register({
        name: 'sidebar.panellist',
        id: PLUGIN_ID,
        order: 90,
        label: () => 'Free LM',
      }, (props) => h('span', {
        className: 'flr-sidebar-icon',
        title: 'Free LM Router',
        style: { fontSize: (props && props.size ? props.size : 18) + 'px', lineHeight: 1 },
      }, '⇄'))))

      // 2. 主区域页面。`main` 是 keyed 槽，由 ui-layout 的 AppFrame 声明；
      //    必须先用 slots.inject('main', …) 声明父槽依赖，再在里面 register，
      //    否则会报 `slot "main" is not declared`。key 必须等于上面那行的 id，
      //    侧栏点击时 selectPanel(id) 才找得到这个面板。
      tryRegister(() => slots.inject('main', () => slots.register({
        name: 'main',
        key: PLUGIN_ID,
      }, RouterPanel)))

      // 2. A settings section, where the channel list is genuinely most useful.
      tryRegister(() => slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: PLUGIN_ID,
        order: 90,
        label: () => 'Free LM Router',
      }, () => h('div', { className: CSS_SCOPE }, h(ChannelsPanel)))))

      ctx.effect(() => () => {
        for (const dispose of disposers) dispose?.()
        removeStyles()
      })

      // The seed is only a first-paint cache; nothing here is authoritative.
      try {
        const seeded = readSeed()
        if (seeded !== null) writeSeed({ ...seeded, mountedAt: Date.now() })
      } catch { /* localStorage 不可用时静默 */ }

      // 同上：`apply` 只能返回 undefined 或 disposer 函数，绝不能返回对象。
      return undefined
    }

    return module.exports
  },
})
