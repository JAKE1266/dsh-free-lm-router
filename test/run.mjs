/**
 * dsh-free-lm-router — in-process test runner.
 *
 * `node --test` is not usable here: it spawns a child process per file, and a
 * confined host cannot open the pipes that requires (`spawn EPERM`). So tests
 * are written against `node:test`'s `test()` API, which this file installs as a
 * collector before importing each test module. Same assertions, no subprocess.
 *
 * Usage: node test/run.mjs [name-filter]
 */

import { readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const filter = process.argv[2]

/** Collect every `*.test.mjs` beside this file, in name order. */
function testFiles() {
  return readdirSync(here)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => join(here, name))
}

/**
 * Import one test module with a collecting `test` in place.
 *
 * The import is what registers the cases — a test file calls `test(...)` at its
 * top level — so the module is imported first and the collected list is read
 * afterwards.
 */
async function collectFrom(file) {
  const collected = []
  const previous = globalThis.test
  globalThis.test = (name, fn) => {
    if (typeof fn === 'function') collected.push({ name, fn })
  }
  try {
    await import(`file://${file.replace(/\\/g, '/')}`)
  } finally {
    globalThis.test = previous
  }
  return collected
}

let passed = 0
let failed = 0
const failures = []

for (const file of testFiles()) {
  const relative = file.slice(here.length + 1).replace(/\\/g, '/')
  let cases = []
  try {
    cases = await collectFrom(file)
  } catch (error) {
    failed += 1
    failures.push({ name: relative, error })
    console.log(`FAIL ${relative}`)
    console.log(`     ${error?.message ?? error}`)
    continue
  }
  for (const item of cases) {
    if (filter !== undefined && !item.name.includes(filter)) continue
    try {
      await item.fn()
      passed += 1
      console.log(`ok   ${item.name}`)
    } catch (error) {
      failed += 1
      failures.push({ name: item.name, error })
      console.log(`FAIL ${item.name}`)
      console.log(`     ${error?.message ?? error}`)
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) {
  console.log('\nDetails:')
  for (const failure of failures) {
    console.log(`\n--- ${failure.name} ---`)
    console.log(failure.error?.stack ?? failure.error)
  }
  process.exitCode = 1
}
