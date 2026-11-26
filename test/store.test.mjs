/**
 * dsh-free-lm-router — durable-store tests.
 *
 * Every test writes into a throwaway directory injected through `DSH_HOME`,
 * because the store's whole contract is about files: that a corrupt file
 * degrades instead of throwing, that a write is atomic, and that a truncated
 * ledger line costs one record rather than the whole day.
 *
 * The directory is removed afterwards. On a failure the cleanup is skipped so
 * the state can be inspected by hand.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

let failuresBefore = 0
const realHome = process.env.DSH_HOME

/** A fresh harness home for one test, installed as `$DSH_HOME`. */
function useTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'flr-store-'))
  process.env.DSH_HOME = dir
  return dir
}

// The store module resolves its paths from the environment at call time, so a
// fresh home takes effect without re-importing it.
const store = await import('../lib/store.js')
const { dayKey } = await import('../lib/router.js')

test('a missing state file reads as an empty object', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    assert.deepEqual(store.readJsonOrEmpty(store.channelStatePath()), {})
    assert.deepEqual(store.readLedgerFile(join(store.ledgerRoot(), 'nope.jsonl')), [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a corrupt state file degrades to empty instead of throwing', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    writeFileSync(store.channelStatePath(), '{ this is not json', 'utf8')
    // A hand-edited file with invalid JSON is not an error the user can act on,
    // so it is treated exactly like a missing file.
    assert.deepEqual(store.readJsonOrEmpty(store.channelStatePath()), {})
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a state file that is not an object at all is refused', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    writeFileSync(store.channelStatePath(), '[1,2,3]', 'utf8')
    assert.deepEqual(store.readJsonOrEmpty(store.channelStatePath()), {})
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a written state file reads back identically', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    const value = { channels: { alpha: { status: 'cooling', cooldownUntil: 123 } } }
    assert.equal(store.writeJsonAtomic(store.channelStatePath(), value), true)
    assert.deepEqual(store.readJsonOrEmpty(store.channelStatePath()), value)
    // No temp file is left behind: the rename consumed it.
    assert.equal(existsSync(`${store.channelStatePath()}.tmp`), false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a ledger record appends as one line and reads back', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    const file = join(store.ledgerRoot(), '2026-10-05.jsonl')
    assert.equal(store.appendJsonl(file, { day: '2026-10-05', channel: 'alpha', total: 10 }), true)
    assert.equal(store.appendJsonl(file, { day: '2026-10-05', channel: 'beta', total: 20 }), true)
    const text = readFileSync(file, 'utf8')
    assert.equal(text.split('\n').filter((line) => line.length > 0).length, 2, 'one record per line')
    const records = store.readLedgerFile(file)
    assert.deepEqual(records.map((r) => r.channel), ['alpha', 'beta'])
    assert.deepEqual(records[1], { day: '2026-10-05', channel: 'beta', total: 20 })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a truncated final ledger line costs one record, not the day', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    const file = join(store.ledgerRoot(), '2026-10-05.jsonl')
    store.appendJsonl(file, { channel: 'alpha', total: 1 })
    store.appendJsonl(file, { channel: 'beta', total: 2 })
    // A crash mid-append leaves a partial line. The earlier records must
    // survive it, or a single bad byte would erase a day's history.
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"channel":"gamma","tot`, 'utf8')
    const records = store.readLedgerFile(file)
    assert.deepEqual(records.map((r) => r.channel), ['alpha', 'beta'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a blank line in the ledger is skipped', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    const file = join(store.ledgerRoot(), '2026-10-05.jsonl')
    writeFileSync(file, '{"a":1}\n\n\n{"b":2}\n', 'utf8')
    assert.equal(store.readLedgerFile(file).length, 2)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('ledger files list in date order and omit non-records', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    store.appendJsonl(join(store.ledgerRoot(), '2026-10-06.jsonl'), { a: 1 })
    store.appendJsonl(join(store.ledgerRoot(), '2026-10-05.jsonl'), { a: 2 })
    // A temp file from an interrupted write is not a ledger.
    writeFileSync(join(store.ledgerRoot(), '2026-10-05.jsonl.tmp'), 'junk', 'utf8')
    mkdirSync(join(store.ledgerRoot(), '2026-10-04'), { recursive: true })
    const files = store.listLedgerFiles()
    assert.equal(files.length, 2, 'only .jsonl files')
    assert.ok(files[0].endsWith('2026-10-05.jsonl'), 'oldest first')
    assert.ok(files[1].endsWith('2026-10-06.jsonl'))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('pruneLedger removes files older than the retention window', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    // Day keys are read from the file name, not mtime: a sync tool or a
    // restore would otherwise rewrite the dates and keep stale files forever.
    const old = '2020-01-01'
    const recent = dayKey()
    store.appendJsonl(join(store.ledgerRoot(), `${old}.jsonl`), { a: 1 })
    store.appendJsonl(join(store.ledgerRoot(), `${recent}.jsonl`), { a: 2 })
    assert.equal(store.pruneLedger(30), 1, 'the stale file is removed')
    assert.equal(store.listLedgerFiles().length, 1)
    assert.ok(store.listLedgerFiles()[0].endsWith(`${recent}.jsonl`))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('pruneLedger ignores a non-positive or unusable window', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    const file = join(store.ledgerRoot(), '2020-01-01.jsonl')
    store.appendJsonl(file, { a: 1 })
    // A zero or negative window would mean "delete everything", including
    // today's records, if it were honoured.
    assert.equal(store.pruneLedger(0), 0)
    assert.equal(store.pruneLedger(-5), 0)
    assert.equal(existsSync(file), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a ledger file with an unparseable day name is left alone', () => {
  const home = useTempHome()
  try {
    store.ensureStateRoot()
    const file = join(store.ledgerRoot(), 'not-a-date.jsonl')
    store.appendJsonl(file, { a: 1 })
    assert.equal(store.pruneLedger(1), 0, 'an unknown name is never deleted')
    assert.equal(existsSync(file), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('DSH_HOME decides where the state lives', () => {
  const home = useTempHome()
  try {
    assert.ok(store.stateRoot().startsWith(home), 'the env variable is honoured')
    // ...and it falls back to the user's own home when unset, which is what a
    // plain desktop launch gets.
    delete process.env.DSH_HOME
    assert.ok(store.stateRoot().length > 0)
  } finally {
    if (realHome !== undefined) process.env.DSH_HOME = realHome
    rmSync(home, { recursive: true, force: true })
  }
})
