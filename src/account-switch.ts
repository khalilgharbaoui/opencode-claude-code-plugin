import path from "node:path"

import type { TranscriptCarry } from "./account-transcript.js"

/**
 * Telling Claude Code that a resumed conversation is one this plugin carried
 * here from another account (h #g340).
 *
 * Claude Code 2.1.341 began rolling out a refusal in `claude -p`: a session
 * that began on another account or API key is not continued ("Nothing was
 * sent: this session can't continue on your current sign-in ..."). That is
 * exactly what the account carry resumes (h #g218, h #g226, h #g236): a
 * by-hand switch, the failover form's pick and `"auto"` copy the transcript
 * into the other account's config dir and `--resume` it there. If the refusal
 * reached plugin spawns, every carried resume would fail, and keep failing,
 * because no "No conversation found" on stderr clears the session id. It did
 * not fire on 2.1.346 for the maintainer's two logins (h #g339), and a real
 * refusal cannot be produced on demand, so this is a precaution.
 *
 * Claude Code names two ways to continue, read out of 2.1.346's strings: "To
 * continue on the current sign-in, add --allow-account-switch (same session)"
 * and "To continue in a copy on the current sign-in, add --fork-session". So:
 *
 *  - the flag goes beside a plain `--resume` of a carried copy, on the headless
 *    transport only (`--help`: "(only works with --print)"), and only where the
 *    binary's own `--help` lists it, because 2.1.332 dies at startup on it
 *    (`error: unknown option '--allow-account-switch'`, measured);
 *  - never on a fork (`--fork-session`): a copy is what the CLI already lets
 *    the current sign-in continue;
 *  - never on a fresh spawn or a resume of a conversation that began on the
 *    account it runs on.
 *
 * Which transcripts are carried copies is a fact the plugin creates itself:
 * the carry's own result says it copied a file in from another account's config
 * dir. It is remembered per (config dir, session id), because that pair is the
 * file the CLI resumes, and it outlives the carry turn: a later spawn on the
 * same copy (an evicted or crashed child, an MCP hot reload, a restart through
 * the resume record) resumes the same conversation that began elsewhere. The
 * plugin only ever carries between accounts it has already allowed to see each
 * other (`crossAccountResume`, `accountGroups`), so this tells the CLI nothing
 * the plugin has not decided.
 *
 * In memory, bounded, and pure apart from the map: imports nothing that logs.
 */

/** The flag Claude Code 2.1.341 added, probed with `--help` before use. */
export const ALLOW_ACCOUNT_SWITCH_FLAG = "--allow-account-switch"

/**
 * The variable that turns the TUI's 2.1.339 "This session belongs to another
 * account" dialog off, and that lets `claude -p` continue as the flag does
 * (Claude Code's CHANGELOG, 2.1.339 and 2.1.341).
 */
export const DISABLE_ACCOUNT_DIALOG_ENV = "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG"

/** Carried copies remembered at most; the oldest goes first. */
export const MAX_CARRIED_TRANSCRIPTS = 256

const carried = new Set<string>()

function carriedKey(configDir: string, sessionId: string): string {
  return `${path.resolve(configDir)}\0${sessionId}`
}

/** Remember that `sessionId` under `configDir` is a copy carried from another account. */
export function noteCarriedTranscript(configDir: string, sessionId: string): void {
  if (!configDir || !sessionId) return
  const key = carriedKey(configDir, sessionId)
  // Re-inserted so the newest stays; a Set iterates in insertion order.
  carried.delete(key)
  carried.add(key)
  while (carried.size > MAX_CARRIED_TRANSCRIPTS) {
    const oldest = carried.values().next().value
    if (oldest === undefined) break
    carried.delete(oldest)
  }
}

/** Whether a resume of `sessionId` under `configDir` continues a carried copy. */
export function isCarriedTranscript(configDir: string | undefined, sessionId: string | undefined): boolean {
  if (!configDir || !sessionId) return false
  return carried.has(carriedKey(configDir, sessionId))
}

/**
 * Record what one `carryTranscriptToAccount` call did. A copy from another
 * config dir is a carried copy. A copy within the same config dir is a session
 * opencode moved to another working directory (h #g317), which is carried only
 * if the file it copied was. `already-there` and a refusal create nothing: the
 * file the spawn resumes is whatever it already was.
 */
export function noteTranscriptCarry(opts: {
  carry: TranscriptCarry
  /** The session id the carry was asked about, which names the source file. */
  sourceSessionId: string
  /** The config dir the turn is about to spawn against. */
  targetConfigDir: string
}): boolean {
  const { carry, sourceSessionId, targetConfigDir } = opts
  if (carry.kind !== "carried") return false
  const fromAnotherDir = path.resolve(carry.fromConfigDir) !== path.resolve(targetConfigDir)
  if (!fromAnotherDir && !isCarriedTranscript(carry.fromConfigDir, sourceSessionId)) return false
  noteCarriedTranscript(targetConfigDir, carry.sessionId)
  return true
}

/**
 * The interactive spawn's environment for a resume: the dialog switch filled in
 * on a carried copy, the way `interactiveSpawnEnv` fills its own variable. The
 * TUI takes no `--allow-account-switch`. A value the operator set wins, `0`
 * included.
 */
export function accountDialogEnv(
  env: Record<string, string | undefined>,
  resumesCarriedCopy: boolean,
): Record<string, string | undefined> {
  if (!resumesCarriedCopy || env[DISABLE_ACCOUNT_DIALOG_ENV] !== undefined) return env
  return { ...env, [DISABLE_ACCOUNT_DIALOG_ENV]: "1" }
}

/** Test-only: forget every carried copy. */
export function _resetCarriedTranscripts(): void {
  carried.clear()
}
