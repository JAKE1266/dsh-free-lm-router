/**
 * dsh-free-lm-router — durable JSON state.
 *
 * Deliberately modeled on the one pattern that is proven to activate inside a
 * real DSH profile (see the sibling plugin `dsh-big-fat-fish/lib/index.js`):
 * a small JSON file under the harness home, written through a sibling temp
 * file and an atomic rename, and read back with a corrupt file degrading to
 * `{}` rather than throwing.
 *
 * Why not the DSH storage domain services? They are composition seams — a
 * profile that does not compose `dsh-storage-json` simply has no such service,
 * and `ctx.get('storage')` then returns undefined. The file path is ours, the
 * write is ours, and nothing about it can make `apply` throw.
 */

import { homedir } from 'node:os'
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'

/** Root directory under the harness home that owns every file we write. */
export const STATE_DIRNAME = 'free-lm-router'

/** Absolute harness home: `$DSH_HOME` when set, else `~/.dsh`. */
export function harnessHome() {
  const declared = process.env.DSH_HOME
  if (typeof declared === 'string' && declared.length > 0) return declared
  return join(homedir(), '.dsh')
}

/** Absolute path of the plugin's own state directory. */
export function stateRoot() {
  return join(harnessHome(), STATE_DIRNAME)
}

/** Absolute path of the channel/router state file. */
export function channelStatePath() {
  return join(stateRoot(), 'state.json')
}

/** Absolute path of the usage-ledger directory (one JSONL file per day). */
export function ledgerRoot() {
  return join(stateRoot(), 'usage')
}

/**
 * Write a JSON file atomically.
 *
 * A half-written file would make the router forget its channel health, so the
 * bytes go to a sibling temp file first and are then renamed into place. Rename
 * is atomic within a directory on both NTFS and POSIX.
 *
 * @returns true when the bytes reached disk.
 */
export function writeJsonAtomic(file, value) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    // A read-only home or a full disk: the caller decides how loud to be, but
    // nothing here is fatal — the in-memory state keeps serving.
    return false
  }
}

/**
 * Read a JSON file, degrading to `{}` on absence or corruption.
 *
 * A hand-edited file with invalid JSON is not an error the user can act on, so
 * it is treated exactly like a missing file.
 */
export function readJsonOrEmpty(file) {
  try {
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed
  } catch {
    return {}
  }
}

/**
 * Append one JSON line to a file, creating it when needed.
 *
 * The ledger is append-only by design: a usage record that was already reported
 * must never be rewritten, or a crash mid-write would silently bill the user
 * twice. A failure here is swallowed by the caller — losing a usage record is
 * far cheaper than failing a model call.
 *
 * @returns true when the line reached disk.
 */
export function appendJsonl(file, record) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const line = `${JSON.stringify(record)}\n`
    // appendFileSync is used rather than a manual open+write: it is the one
    // call that is atomic for line-sized payloads on both platforms, which is
    // what keeps two concurrent writes from interleaving inside one line.
    writeFileSync(file, line, { flag: 'a', encoding: 'utf8' })
    return true
  } catch {
    return false
  }
}

/** All JSONL files under the ledger root, oldest first. */
export function listLedgerFiles() {
  try {
    const root = ledgerRoot()
    if (!existsSync(root)) return []
    return readdirSync(root)
      .filter((name) => name.endsWith('.jsonl'))
      .sort()
      .map((name) => join(root, name))
  } catch {
    return []
  }
}

/** Read every record from a ledger file; malformed lines are skipped. */
export function readLedgerFile(file) {
  try {
    const text = readFileSync(file, 'utf8')
    const records = []
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed !== null && typeof parsed === 'object') records.push(parsed)
      } catch {
        // A truncated final line after a crash: skip it rather than lose the
        // whole day's history.
      }
    }
    return records
  } catch {
    return []
  }
}

/**
 * Delete ledger files older than `retentionDays`.
 *
 * Retention is enforced on whole files (one per day), so a file is removed by
 * its date, not by inspecting individual records — the day is the unit the
 * ledger is sharded on.
 *
 * @returns the number of files removed.
 */
export function pruneLedger(retentionDays) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000
  let removed = 0
  for (const file of listLedgerFiles()) {
    try {
      // YYYY-MM-DD.jsonl is lexicographically ordered by day, so the name is
      // the date; parse it rather than trusting mtime (which a sync tool or a
      // restore would rewrite).
      const day = file.replace(/\\/g, '/').split('/').pop()?.replace('.jsonl', '') ?? ''
      const at = Date.parse(`${day}T00:00:00Z`)
      if (!Number.isFinite(at)) continue
      if (at < cutoff) {
        unlinkSync(file)
        removed += 1
      }
    } catch {
      // A file we cannot remove is a file we keep: never fail a mount on it.
    }
  }
  return removed
}

/** Best-effort check that the state directory is usable. Never throws. */
export function ensureStateRoot() {
  try {
    mkdirSync(ledgerRoot(), { recursive: true })
    return true
  } catch {
    return false
  }
}
