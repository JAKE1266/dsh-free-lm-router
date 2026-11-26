#!/usr/bin/env node
/**
 * One-shot verification of the plugin's two halves, runnable with plain node.
 *
 * Checks syntax, the loader contract, and the host API surface. Modelled on
 * the harness the sibling plugin `dsh-big-fat-fish` uses, because that one is
 * known to activate in a real DSH profile: the client half is executed inside
 * a `vm` context with a stubbed `window`, a stubbed React and a stubbed module
 * table, so a catastrophic failure in `apply` is caught here rather than as a
 * white screen in the browser.
 *
 * Run: node test/verify.mjs
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')

let failures = 0
const check = (label, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  if (!ok) failures++
}

// ── host half ───────────────────────────────────────────────────────────────

/**
 * Whether the module syntax is usable in this runtime.
 *
 * `vm.SourceTextModule` needs `--experimental-vm-modules`, which a plain
 * `node test/verify.mjs` does not pass. When it is missing the syntax cannot be
 * checked this way at all, so the module list is validated by dynamic import
 * instead — which is a stronger check anyway, because it evaluates the file.
 */
const canParseAsModule = typeof vm.SourceTextModule === 'function'

const hostModules = ['index.js', 'llm-adapter.js', 'openai-stream.js', 'openai-wire.js', 'router.js', 'routes.js', 'store.js', 'attribution.js']
for (const name of hostModules) {
  const file = join(pkg, 'lib', name)
  if (canParseAsModule) {
    try {
      new vm.SourceTextModule(readFileSync(file, 'utf8'), { identifier: name })
      check(`lib/${name} parses as a module`, true)
    } catch (e) {
      check(`lib/${name} parses as a module`, !/Unexpected|Invalid or unexpected/i.test(e.message), e.message)
    }
  } else {
    // Dynamic import evaluates the module, so a bad statement or a bad import
    // specifier fails here rather than at load time in a real profile.
    try {
      await import(`file://${file.replace(/\\/g, '/')}`)
      check(`lib/${name} imports and evaluates`, true)
    } catch (e) {
      check(`lib/${name} imports and evaluates`, false, e.message)
    }
  }
}

// ── client half ─────────────────────────────────────────────────────────────

const clientSrc = readFileSync(join(pkg, 'lib', 'client.js'), 'utf8')
try {
  new vm.Script(clientSrc, { filename: 'client.js' })
  check('client half parses', true)
} catch (e) {
  check('client half parses', false, e.message)
}

// The loader entry: exactly one `load()` call, carrying the plugin's own id.
const entries = []
const seeds = {}

const makeReact = () => ({
  createElement: (t, p, ...c) => ({ type: t, props: { ...(p || {}), children: c.length > 1 ? c : c[0] } }),
  jsx: (t, p) => ({ type: t, props: { ...(p || {}) } }),
  jsxs: (t, p) => ({ type: t, props: { ...(p || {}) } }),
  useState: (i) => [typeof i === 'function' ? i() : i, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
  useMemo: (f) => f(),
  useCallback: (f) => f,
})
const React = makeReact()
const win = {
  __ModuleLoader__: { load: (e) => entries.push(e) },
  localStorage: {
    getItem: () => null,
    setItem: () => {},
  },
  innerWidth: 1440,
  innerHeight: 900,
}
const sandbox = vm.createContext({
  window: win,
  console: { log: () => {}, warn: () => {}, error: () => {} },
  fetch: async (...args) => (sandbox.__fetch ? sandbox.__fetch(...args) : { ok: false, json: async () => ({}) }),
  URL, Symbol, Object, Array, JSON, Math, Date, Number, String, Boolean, Error, Promise, Map, Set, TextDecoder,
  performance,
  setTimeout, clearTimeout,
})
new vm.Script(clientSrc, { filename: 'client.js' }).runInContext(sandbox)

check('client bundle registers one loader entry', entries.length === 1)
const mod = entries[0]?.factory((n) => {
  if (n === 'react') return React
  if (n === 'react/jsx-runtime') return { jsx: React.jsx, jsxs: React.jsxs }
  if (n === 'styles') return { insert: () => () => {} }
  throw new Error('missed the module table: ' + n)
})
check('client exports name', mod?.name === 'dsh-free-lm-router', `got ${mod?.name}`)
check('client inject is a string array', Array.isArray(mod?.inject) && mod.inject.every((s) => typeof s === 'string'),
  JSON.stringify(mod?.inject))

// `apply` with a full slots service: every seat the plugin claims.
// The stub is declared before `ctx` so no reference is read before it exists.
const registered = []
const slotsStub = {
  register: (options, component) => {
    registered.push({ via: 'register', options, component })
    return () => {}
  },
  inject: (key, cb) => {
    registered.push({ via: 'inject', key })
    try { cb() } catch (e) { registered.push({ via: 'inject-error', key, error: e }) }
    return () => {}
  },
}
const ctx = {
  get: (name) => (name === 'slots' ? slotsStub : undefined),
  slots: slotsStub,
  effect: (fn) => { try { fn() } catch {} },
}
check('apply does not throw on a full seat set', (() => {
  try {
    mod.apply(ctx)
    return true
  } catch (e) {
    console.log('    ' + e.message)
    return false
  }
})())
check('at least one seat was registered', registered.length > 0, `${registered.length} registrations`)
const injectErrors = registered.filter((entry) => entry.via === 'inject-error')
check('no seat registration raised', injectErrors.length === 0,
  injectErrors.map((e) => `${e.key}: ${e.error?.message}`).join('; '))

// A seat host that offers nothing: the plugin must go quiet, not crash. A
// bundle with no seeds at all is refused during evaluation, which is the
// "stay invisible" path, so `apply` is never reached and the throw comes from
// the factory itself.
const bareCtx = { get: () => undefined, slots: undefined, effect: () => {} }
check('apply stays quiet without a slots service', (() => {
  try {
    // React is available here (the factory ran with seeds), so re-running the
    // factory with a slimmer seed table models a host that dropped the slots
    // module rather than one that has no UI at all.
    const m = entries[0].factory((n) => {
      if (n === 'react') return React
      if (n === 'react/jsx-runtime') return { jsx: React.jsx, jsxs: React.jsxs }
      throw new Error('missed the module table: ' + n)
    })
    m.apply(bareCtx)
    return true
  } catch (e) {
    console.log('    ' + e.message)
    return false
  }
})())

// ── package manifest ────────────────────────────────────────────────────────

const manifest = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
check('manifest declares the bundle patch', manifest?.dsh?.bundle?.patch === './cordis.patch.yml')
check('manifest declares a web client', manifest?.dsh?.client?.platform === 'web')
check('manifest main points at the host entry', manifest?.main === 'lib/index.js')
check('manifest exports a client subpath', manifest?.exports?.['./client'] === './lib/client.js')

const patch = readFileSync(join(pkg, 'cordis.patch.yml'), 'utf8')
check('patch declares an insert row', /- insert:/.test(patch) && /name: dsh-free-lm-router/.test(patch))
check('patch config carries a channels array', /channels:/.test(patch))

console.log(`\n${failures === 0 ? 'OK' : `${failures} FAILURES`}`)
if (failures > 0) process.exitCode = 1
