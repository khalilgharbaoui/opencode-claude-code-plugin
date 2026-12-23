/**
 * What a copied Claude transcript already held when the plugin copied it, so
 * the API credit ledger (`src/api-credit-ledger.ts`) never counts another
 * account's calls as the target account's own (h #g358).
 *
 * Nothing in a transcript names the account a call ran on, and a file's birth
 * time does not say when a copy arrived: opencode's Bun copies a file of more
 * than 128 KiB with `clonefile`, and a clone keeps the SOURCE's birth time
 * (measured 2026-12-23 with Bun 1.4.4, opencode's own runtime included; at
 * 128 KiB and below the copy gets its own). The plugin makes the copy, so it
 * writes down when: one mark per copied file, a time. Every record at or
 * before it was brought by the copy.
 *
 * One small file per mark, `$XDG_STATE_HOME/opencode-claude-code-plugin/
 * carried-transcripts/<sha256 of the path>.json`, holding `{"until": <ms>}`
 * and nothing else: no path, no account, no session id. One file each rather
 * than one shared store, because a usage limit makes several opencode
 * processes carry at the same moment, and a merge-on-write store would lose
 * one of their marks. `0600` in a `0700` directory, written to a temporary
 * name and renamed.
 *
 * Written for every carry, `apiCredits` or not: the option can be turned on
 * later, in the middle of a cycle that already holds copies. Imports nothing
 * that logs and never throws; a mark that cannot be written costs a display
 * figure, never the conversation.
 */
import { createHash } from "node:crypto"
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

/**
 * How long a mark is kept. It matters while the calls it covers can fall in
 * what the ledger counts: a credit cycle or a calendar month as a rule, and a
 * Console balance with no renewal day for as long as the operator leaves it.
 */
export const CARRY_MARK_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000

let swept = false

export function carryMarksDir(): string {
  const stateRoot = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state")
  return path.join(stateRoot, "opencode-claude-code-plugin", "carried-transcripts")
}

/**
 * The mark's file for a transcript. The directory is resolved to its real
 * path, so the carry and the ledger name one file the same way whatever
 * spelling of the config dir each was handed.
 */
async function markFile(transcript: string): Promise<string> {
  const resolved = path.resolve(transcript)
  const dir = await realpath(path.dirname(resolved)).catch(() => path.dirname(resolved))
  const name = createHash("sha256").update(path.join(dir, path.basename(resolved))).digest("hex")
  return path.join(carryMarksDir(), `${name}.json`)
}

/** Remember that everything in `transcript` up to `until` (epoch ms) was copied in. */
export async function recordCarryMark(transcript: string, until: number): Promise<boolean> {
  if (!Number.isFinite(until) || until <= 0) return false
  try {
    const file = await markFile(transcript)
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify({ until }), { mode: 0o600 })
    await rename(tmp, file)
    await sweepOldMarks(path.dirname(file))
    return true
  } catch {
    return false
  }
}

/** When `transcript` was copied in (epoch ms), or undefined for a file with no mark. */
export async function readCarryMark(transcript: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await readFile(await markFile(transcript), "utf8")) as { until?: unknown } | null
    const until = parsed?.until
    return typeof until === "number" && Number.isFinite(until) && until > 0 ? until : undefined
  } catch {
    return undefined
  }
}

/** Remove marks past their use, once per process, on its first carry. */
async function sweepOldMarks(dir: string): Promise<void> {
  if (swept) return
  swept = true
  const cutoff = Date.now() - CARRY_MARK_MAX_AGE_MS
  for (const name of await readdir(dir).catch(() => [])) {
    const file = path.join(dir, name)
    try {
      if ((await stat(file)).mtimeMs < cutoff) await unlink(file)
    } catch {
      // Gone already, or not ours to remove.
    }
  }
}

/** Test-only: let the next recorded mark sweep again. */
export function _resetCarryMarkSweepForTests(): void {
  swept = false
}
