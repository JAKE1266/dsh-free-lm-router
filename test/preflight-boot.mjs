#!/usr/bin/env node
/**
 * Pre-flight boot check.
 *
 * Installs nothing and touches no profile. It boots a THROWAWAY profile that
 * contains this plugin, using a temporary `DSH_HOME`, and confirms the app
 * reaches its serving state. Run this BEFORE pointing a real profile at the
 * plugin.
 *
 * Why this exists: a plugin that never settles its fiber is reported as a failed
 * entry, and DSH then refuses to start at all — the user's whole harness is dead
 * until they disable the plugin by hand. That happened once during development.
 * A plugin author can trivially avoid repeating it by booting a disposable
 * profile first, which is what this script automates.
 *
 * Usage:
 *   node test/preflight-boot.mjs            # boot the web app for real
 *   node test/preflight-boot.mjs --dump     # compose the tree without mounting
 *
 * Exit codes: 0 when the app booted (or composed), 1 otherwise.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')

/** The launcher shipped with the desktop application. */
const LAUNCHER = process.env.DSH_LAUNCHER
  ?? 'C:/Users/lenovo/AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin/dsh.cmd'

const dumpOnly = process.argv.includes('--dump')
/** How long to wait before deciding the app failed to come up. */
const BOOT_TIMEOUT_MS = Number(process.env.DSH_PREFLIGHT_TIMEOUT_MS ?? 120_000)

if (!existsSync(LAUNCHER)) {
  console.log(`SKIP  no launcher at ${LAUNCHER}`)
  console.log('      set DSH_LAUNCHER to the dsh.cmd of an installed DSH, or use --dump elsewhere')
  process.exit(0)
}

/** A throwaway harness home, so no real profile is read or written. */
const home = mkdtempSync(join(tmpdir(), 'dsh-preflight-'))
const profile = 'preflight'

/**
 * Stop a launcher and everything it started.
 *
 * `child.kill()` is not enough on Windows: the launcher is a `.cmd` that starts
 * the real application as a grandchild, so killing the shell leaves an orphaned
 * server holding the output pipe — which hangs this script forever. `taskkill
 * /T` walks the tree. On POSIX the child is a plain process and `kill` suffices.
 */
function stopTree(child) {
  if (child === undefined || child.killed) return
  if (process.platform === 'win32' && child.pid !== undefined) {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    return
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // Already gone.
  }
}

/**
 * Run the launcher, resolving once it settles.
 *
 * `stdio: 'pipe'` cannot be captured under some sandboxes, so output is
 * inherited and the child is judged by its exit code and lifetime instead.
 *
 * The launcher is a `.cmd` on Windows whose path contains spaces (the
 * application installs under "DeepSeek Harness"). `cmd.exe /c "…"` cannot take
 * a quoted program as its first token without `call`, so the command line is
 * composed by hand as `call "<path>" <args>`.
 */
function run(args, { timeoutMs }) {
  return new Promise((resolve) => {
    const isWindows = process.platform === 'win32'
    // Every argument is quoted: the plugin path is a `link:` spec that contains
    // spaces too.
    const commandLine = `call "${LAUNCHER}" ${args.map((a) => `"${a}"`).join(' ')}`
    const child = spawn(isWindows ? commandLine : LAUNCHER, isWindows ? [] : args, {
      env: { ...process.env, DSH_HOME: home },
      // A .cmd needs a shell; the command line is pre-quoted above.
      shell: isWindows,
      windowsVerbatimArguments: isWindows,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    // A booted server never exits, so "still alive at the deadline" is success —
    // but the whole tree is torn down first, or the orphan outlives this script.
    const timer = setTimeout(() => {
      stopTree(child)
      finish({ ok: true, reason: 'still running (the app booted and kept serving)' })
    }, timeoutMs)
    child.on('exit', (code) => {
      // `rescue` boots then blocks, so any exit with 0 is also a success.
      finish({ ok: code === 0, reason: `exited with code ${code}` })
    })
    child.on('error', (error) => {
      finish({ ok: false, reason: `could not launch: ${error.message}` })
    })
  })
}

console.log(`preflight: DSH_HOME=${home}`)
console.log(`preflight: launcher=${LAUNCHER}`)

try {
  // 1. Create the profile from the shipped web template.
  console.log('\npreflight: creating a throwaway profile from the shipped web template')
  const created = await run(['rescue', '--from-default-profile', 'web'], { timeoutMs: 25_000 })
  // Creating from a template either exits 0 or starts serving; both are fine.
  if (!created.ok && !/still running/.test(created.reason)) {
    console.log(`FAIL  could not create the profile: ${created.reason}`)
    process.exitCode = 1
  } else {
    console.log(`ok    profile created (${created.reason})`)
  }

  if (process.exitCode !== 1) {
    // 2. Install THIS plugin into the throwaway profile.
    console.log('\npreflight: installing this plugin into the throwaway profile')
    const installed = await run(
      ['plugin', '--profile', 'rescue', 'add', `link:${pluginRoot.replace(/\\/g, '/')}`],
      { timeoutMs: 120_000 },
    )
    if (!installed.ok) {
      console.log(`FAIL  install failed: ${installed.reason}`)
      process.exitCode = 1
    } else {
      console.log('ok    plugin installed')

      // 3. Compose the tree. This catches a malformed patch before mounting.
      console.log('\npreflight: composing the profile tree')
      const dumped = await run(['--profile', 'rescue', '--dump-config'], { timeoutMs: 60_000 })
      if (!dumped.ok) {
        console.log(`FAIL  the profile tree did not compose: ${dumped.reason}`)
        process.exitCode = 1
      } else {
        console.log('ok    the profile tree composes')

        if (!dumpOnly) {
          // 4. The real test: boot it. A plugin that never activates leaves the
          //    entry pending and DSH refuses to start, which is exactly what
          //    this catches.
          console.log('\npreflight: booting the profile (this is the test that matters)')
          const booted = await run(['rescue', '--no-open'], { timeoutMs: BOOT_TIMEOUT_MS })
          if (booted.ok) {
            console.log(`ok    the app booted: ${booted.reason}`)
          } else {
            console.log(`FAIL  the app did NOT boot: ${booted.reason}`)
            console.log('      a plugin that leaves its entry pending stops DSH starting at all.')
            console.log('      look for "did not activate" in the output above.')
            process.exitCode = 1
          }
        } else {
          console.log('      (--dump: skipped the boot step)')
        }
      }
    }
  }
} finally {
  try {
    rmSync(home, { recursive: true, force: true })
  } catch {
    console.log(`\nnote: could not remove ${home}`)
  }
}

console.log(`\n${process.exitCode === 1 ? 'PREFLIGHT FAILED' : 'PREFLIGHT OK'}`)
