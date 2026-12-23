import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { sessionKeyAccount } from "./account-groups.js"
import { log } from "./logger.js"
import {
  DIGEST_VERSION,
  continuesRecordedConversation,
  conversationDigests,
  digestOfChain,
  shapeOfChain,
  forkSiblingSignature,
  modelSiblingSignature,
  sessionKeyCwd,
  type ChainDigest,
  type ForkMessageDigest,
} from "./session-fork.js"

type Prompt = Parameters<LanguageModelV3["doGenerate"]>[0]["prompt"]

/**
 * Which Claude session answered a conversation, kept across opencode restarts.
 *
 * The session-id map in `src/session-manager.ts` lives in memory, so the first
 * turn of an existing conversation in a new opencode process found no session
 * and replayed the whole thread as text into a fresh one: 3 such replays in the
 * maintainer's retained `plugin.log`, averaging 648,653 characters and up to
 * 981,109. The id is enough for `--resume`; what makes it safe is knowing the
 * conversation in front of us is still the one that id answered.
 *
 * So a record is the session id plus a digest of the chain that turn was asked
 * to continue (`src/session-fork.ts`, which matches conversations on content
 * because neither opencode major hands a provider anything better).
 * It is used only when every one of these holds, and anything else replays
 * exactly as before:
 *
 *  - the same session key, so the same opencode session, cwd, model, agent,
 *    effort and cache TTL,
 *  - the same binary, because a transcript lives under one account's config
 *    dir and `--resume` reads only its own; a record another account wrote is
 *    carried into this account's directory first instead (h #g341),
 *  - the transcript file is still on disk,
 *  - this turn's history is the recorded conversation plus Claude's own reply,
 *    with no tool round trip open. An edit, a revert or an opencode compaction
 *    changes the chain and falls back to the replay.
 *
 * Records are written only after a successful `result`, and forgotten with
 * the in-memory id (`deleteClaudeSessionId`), so a conversation the plugin
 * deliberately abandoned in one process is not picked up by the next.
 */

interface ResumeRecord {
  claudeSessionId: string
  cliPath: string
  /**
   * The conversation the turn was asked to continue, as one digest. Every
   * lookup asks only whether that whole conversation is how this prompt starts,
   * so the messages' own digests are not kept: with them the file, rewritten
   * after every turn by every opencode process, had grown to 10 MB (h #g363).
   */
  chainDigest?: ChainDigest
  /**
   * The same conversation with every assistant message reduced to "a turn
   * happened here" (`assistantContent: false`). Only `findSiblingResumePoint`
   * reads it, because only a cross-model lookup needs an identity that opencode
   * does not rewrite per target model (h #g215). A record without it, or
   * `shape`, is no sibling candidate.
   */
  shapeDigest?: ChainDigest
  /**
   * The two chains entry by entry, as versions before h #g363 wrote them and
   * still do where one runs beside this one. This version writes `chain` empty
   * and no `shape`, and `chain` must stay an array: an older version drops a
   * record without one from the file, while an empty one matches nothing and is
   * written back whole, unknown fields included (true since v0.39.0).
   */
  chain: ForkMessageDigest[]
  shape?: ForkMessageDigest[]
  /**
   * The `CLAUDE_CONFIG_DIR` the transcript was written under, and the account
   * name that directory belongs to. Both absent on a record an older version
   * wrote, which simply makes that record no CROSS-ACCOUNT candidate; it stays
   * a perfectly good same-account one.
   *
   * The directory is recorded rather than recomputed because an account's
   * config dir is a configurable option, so the `~/.claude-<name>` the account
   * name alone would build is not always where its transcripts are (h #g226).
   */
  configDir?: string
  account?: string
  /**
   * The transcript under `configDir` is a copy the plugin carried there from
   * another account's config dir (h #g340), so a resume of it after a restart
   * still passes `--allow-account-switch`. Absent means not carried, which is
   * what every record an older version wrote says.
   */
  carried?: boolean
  /**
   * The `DIGEST_VERSION` both chains were built with. Absent on a record an
   * older version wrote, which means version 1 and is compared as version 1,
   * so the restart that installs an upgrade still resumes what it can
   * (h #g258).
   */
  version?: number
  updatedAt: number
}

/** Same reasoning as `MAX_CLAUDE_SESSION_ENTRIES`, sized for many processes. */
export const MAX_RESUME_RECORDS = 256

/** A conversation untouched this long is not worth a lookup. */
export const RESUME_RECORD_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * How long a record an older version wrote keeps its entries, which are all
 * that version can read. An opencode process still running it looks its own
 * record up when the operator changes account or model, minutes to a night
 * after the turn; past this, such a lookup replays the thread once (h #g363).
 */
export const FULL_RECORD_MAX_AGE_MS = 24 * 60 * 60 * 1000

let records: Map<string, ResumeRecord> | null = null
let pathOverride: string | null = null

export function resumeStorePath(): string {
  if (pathOverride) return pathOverride
  const stateRoot = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateRoot, "opencode-claude-code-plugin", "claude-sessions.json")
}

function isDigest(value: unknown): value is ForkMessageDigest {
  const entry = value as ForkMessageDigest | null
  return (
    !!entry &&
    (entry.role === "user" || entry.role === "assistant" || entry.role === "tool") &&
    typeof entry.digest === "string" &&
    (entry.images === undefined || typeof entry.images === "string")
  )
}

function isChainDigest(value: unknown): value is ChainDigest {
  const chain = value as ChainDigest | null
  return (
    !!chain &&
    typeof chain.length === "number" &&
    typeof chain.digest === "string" &&
    (chain.images === undefined || typeof chain.images === "string")
  )
}

function isRecord(value: unknown): value is ResumeRecord {
  const record = value as ResumeRecord | null
  return (
    !!record &&
    typeof record.claudeSessionId === "string" &&
    typeof record.cliPath === "string" &&
    typeof record.updatedAt === "number" &&
    Array.isArray(record.chain) &&
    record.chain.every(isDigest) &&
    (record.shape === undefined ||
      (Array.isArray(record.shape) && record.shape.every(isDigest))) &&
    (record.chainDigest === undefined || isChainDigest(record.chainDigest)) &&
    (record.shapeDigest === undefined || isChainDigest(record.shapeDigest)) &&
    (record.configDir === undefined || typeof record.configDir === "string") &&
    (record.account === undefined || typeof record.account === "string") &&
    (record.carried === undefined || typeof record.carried === "boolean") &&
    (record.version === undefined || typeof record.version === "number")
  )
}

/** The conversation a record was made for, whichever version wrote it. */
function chainOf(record: ResumeRecord): ChainDigest {
  return record.chainDigest ?? digestOfChain(record.chain)
}

function shapeOf(record: ResumeRecord): ChainDigest | undefined {
  return record.shapeDigest ?? (record.shape && digestOfChain(record.shape))
}

/** An older version's record as this one would have written it. */
function withoutEntries(record: ResumeRecord): ResumeRecord {
  const { shape: _, ...rest } = record
  const shapeDigest = shapeOf(record)
  return { ...rest, chain: [], chainDigest: chainOf(record), ...(shapeDigest ? { shapeDigest } : {}) }
}

/**
 * Every well-formed record in the file. A missing, unreadable or malformed
 * file is an empty store, never an error: the worst it can cost is the replay
 * that would have happened anyway.
 */
function readRecords(): Map<string, ResumeRecord> {
  const found = new Map<string, ResumeRecord>()
  try {
    const sessions = JSON.parse(readFileSync(resumeStorePath(), "utf8"))?.sessions
    if (sessions && typeof sessions === "object") {
      for (const [key, record] of Object.entries(sessions as Record<string, unknown>)) {
        if (isRecord(record)) found.set(key, record)
      }
    }
  } catch {
    // ENOENT on a first run, or a file another version wrote: start empty.
  }
  return found
}

/** The records worth keeping, oldest first. */
function bounded(all: Map<string, ResumeRecord>): Map<string, ResumeRecord> {
  const cutoff = Date.now() - RESUME_RECORD_MAX_AGE_MS
  return new Map(
    [...all]
      .filter(([, record]) => record.updatedAt >= cutoff)
      .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
      .slice(-MAX_RESUME_RECORDS),
  )
}

/** The store, read once per process. */
function load(): Map<string, ResumeRecord> {
  records ??= bounded(readRecords())
  return records
}

/**
 * Read the file again at the next lookup. The cache is per process, so a
 * record another opencode process wrote since this one first read the store is
 * invisible until then; a turn that learns another process served its session
 * (src/session-claim.ts, h #g353) needs that process's record, not its own.
 */
export function reloadResumeStore(): void {
  records = null
}

/**
 * Write the whole store. Read back first, so two opencode processes writing
 * different conversations keep each other's records; it runs once per finished
 * turn, so a record stays a few hundred bytes however long its conversation is.
 * Atomic by rename, and the file is `0600` because the keys carry working
 * directories (the directory is shared with `cleanup-stale.json`, which may
 * have created it first).
 */
function save(update: (merged: Map<string, ResumeRecord>) => void): void {
  const file = resumeStorePath()
  const merged = readRecords()
  update(merged)
  const kept = bounded(merged)
  const cutoff = Date.now() - FULL_RECORD_MAX_AGE_MS
  for (const [key, record] of kept) {
    if (record.chain.length > 0 && record.updatedAt < cutoff) kept.set(key, withoutEntries(record))
  }
  records = kept
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, sessions: Object.fromEntries(kept) }), {
      mode: 0o600,
    })
    renameSync(tmp, file)
  } catch (err) {
    log.debug("could not write the claude session resume store", {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/** Remember which Claude session answered the conversation in `prompt`. */
export function recordResumePoint(
  sessionKey: string,
  claudeSessionId: string,
  prompt: Prompt,
  cliPath: string,
  /**
   * Where this turn's transcript was written, whose account that is, and
   * whether that transcript is a copy carried from another account (h #g340).
   */
  where?: { configDir?: string; account?: string; carried?: boolean },
): void {
  const chain = conversationDigests(prompt)
  if (chain.length === 0) return
  // Derived, not hashed again: user and tool messages digest the same in both
  // chains, and on a long thread the second pass cost as much as the first
  // (h #g357).
  const shapeDigest = digestOfChain(shapeOfChain(chain))
  const chainDigest = digestOfChain(chain)
  const configDir = where?.configDir
  const account = where?.account
  const carried = where?.carried === true
  const current = load().get(sessionKey)
  if (
    current &&
    current.claudeSessionId === claudeSessionId &&
    current.cliPath === cliPath &&
    current.shapeDigest !== undefined &&
    current.configDir === configDir &&
    current.account === account &&
    (current.carried === true) === carried &&
    current.version === DIGEST_VERSION &&
    current.chainDigest?.digest === chainDigest.digest &&
    current.chainDigest.images === chainDigest.images
  ) {
    return
  }
  save((merged) => {
    merged.delete(sessionKey)
    merged.set(sessionKey, {
      claudeSessionId,
      cliPath,
      chain: [],
      chainDigest,
      shapeDigest,
      ...(configDir === undefined ? {} : { configDir }),
      ...(account === undefined ? {} : { account }),
      ...(carried ? { carried: true } : {}),
      version: DIGEST_VERSION,
      updatedAt: Date.now(),
    })
  })
}

/**
 * Every recorded conversation, newest first: which Claude sessions are
 * opencode's own, and which one a session last answered on (h #g356).
 */
export function listResumeRecords(): {
  sessionKey: string
  claudeSessionId: string
  configDir?: string
}[] {
  return [...load()]
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
    .map(([sessionKey, { claudeSessionId, configDir }]) => ({ sessionKey, claudeSessionId, configDir }))
}
/** Forget a key, alongside `deleteClaudeSessionId`. */
export function forgetResumePoint(sessionKey: string): void {
  if (!load().has(sessionKey)) return
  save((merged) => {
    merged.delete(sessionKey)
  })
}

/**
 * Move a record onto the key that is taking over its Claude conversation
 * (`transferClaudeSession`). A move, never a copy: two session keys recorded
 * against one Claude session id would both resume the same transcript, and
 * the second to spawn would append to a conversation the first is already
 * writing. The destination keeps whatever it had, because a key with a
 * conversation of its own is not one that needs to inherit another.
 */
export function moveResumePoint(fromKey: string, toKey: string): void {
  const record = load().get(fromKey)
  if (!record) return
  save((merged) => {
    merged.delete(fromKey)
    if (merged.has(toKey)) return
    merged.set(toKey, { ...record, updatedAt: Date.now() })
  })
}

/**
 * The Claude session id to resume for this turn, or undefined to replay.
 * `transcriptPath` names the file the CLI would resume from, so a transcript
 * that was deleted, or lives under another config dir, is never asked for.
 *
 * A record another ACCOUNT wrote is answered with `fromAccount` and
 * `fromConfigDir`, and the caller carries that transcript into this turn's
 * config dir before it resumes anything (h #g341). That is a failover override
 * a restart forgot: the override is in memory, so while it held the
 * conversation was carried to the other account and answered there, and the
 * record names that account's binary, directory and name. Measured with a fake
 * CLI before this: on POSIX the other account's wrapper failed the binary test
 * and the whole thread was replayed; on Windows, where every account runs the
 * same binary (h #g221), the lookup found the original the carry had left in
 * this account's directory (a carry never moves its source, h #g218) and
 * resumed it, so Claude went on without the turns it had answered on the other
 * account. So for such a record the binary test is replaced by the caller's
 * account test (`refuseAccount`: `crossAccountResume`, `accountGroups`), as the
 * sibling lookup's is, and the transcript asked for is the one in the record's
 * own directory: with that copy gone this replays rather than falling back on
 * a copy that may be stale.
 */
export function findResumePoint(opts: {
  sessionKey: string
  prompt: Prompt
  cliPath: string
  /** The file a session id names; `configDir` when it is not this turn's. */
  transcriptPath: (claudeSessionId: string, configDir?: string) => string
  /**
   * The account this turn spawns as and the config dir it spawns against.
   * Both absent keeps a record another account wrote on the binary test alone,
   * which is the lookup as it was before (h #g341).
   */
  account?: string
  configDir?: string
  /** Why this turn may not take a conversation from `account`, as a kebab
   *  token, or undefined when it may. Absent means it may. */
  refuseAccount?: (account: string) => string | undefined
  /** Told why this lookup came back empty, so the turn that then replays the
   *  conversation as text can name the reason in one NOTICE (h #g215). */
  onRefused?: (reason: string) => void
}):
  | {
      claudeSessionId: string
      matched: number
      carriedIn?: string
      /** Set for a record another account wrote: the caller carries it here. */
      fromAccount?: string
      fromConfigDir?: string
    }
  | undefined {
  const record = load().get(opts.sessionKey)
  if (!record) {
    opts.onRefused?.("no-session-recorded")
    return undefined
  }
  const refuse = (reason: string) => {
    log.info("not resuming the claude session from before the restart", {
      sessionKey: opts.sessionKey,
      reason,
    })
    opts.onRefused?.(reason)
    return undefined
  }
  const foreign = recordedOnAnotherAccount(record, opts.account, opts.configDir)
  if (foreign) {
    const refusal = opts.refuseAccount?.(foreign.account)
    if (refusal) return refuse(refusal)
  } else if (record.cliPath !== opts.cliPath) {
    return refuse("another-claude-binary")
  }
  const recorded = chainOf(record)
  if (!continuesRecordedConversation(recorded, opts.prompt, { version: record.version ?? 1 })) {
    return refuse("conversation-changed")
  }
  if (!existsSync(opts.transcriptPath(record.claudeSessionId, foreign?.configDir ?? opts.configDir))) {
    return refuse("transcript-gone")
  }
  return {
    claudeSessionId: record.claudeSessionId,
    matched: recorded.length,
    // A carried copy in the OTHER account's directory says nothing about the
    // copy this turn will resume, which the caller's carry decides.
    ...(foreign
      ? { fromAccount: foreign.account, fromConfigDir: foreign.configDir }
      : carriedIn(record)),
  }
}

/**
 * The account and config dir of a record written under ANOTHER account than
 * this turn's, or undefined. Both the account name and the directory have to
 * differ: the same account under a directory the operator has since changed is
 * still this account's conversation, and a record with neither field (an older
 * version wrote it) is judged on the binary alone, as it always was.
 */
function recordedOnAnotherAccount(
  record: ResumeRecord,
  account: string | undefined,
  configDir: string | undefined,
): { account: string; configDir: string } | undefined {
  if (account === undefined || configDir === undefined) return undefined
  if (record.account === undefined || record.configDir === undefined) return undefined
  if (record.account === account) return undefined
  if (resolve(record.configDir) === resolve(configDir)) return undefined
  return { account: record.account, configDir: record.configDir }
}

/**
 * `{carriedIn}`, the config dir a recorded transcript is a carried copy in
 * (h #g340), for a record that says so; nothing for any other.
 */
function carriedIn(record: ResumeRecord): { carriedIn?: string } {
  return record.carried === true && record.configDir ? { carriedIn: record.configDir } : {}
}

/**
 * The Claude session of the conversation a NEW opencode session was forked
 * from in its entirety, when that conversation was served by an earlier
 * opencode process, or `undefined` (h #g319).
 *
 * `forkFromCheckpoint` (h #g305) finds the parent through checkpoints kept in
 * memory, so after a restart a fork of a whole conversation replayed it as
 * text: on 2026-11-15, 2,888 messages bounded to 180,000 characters. This
 * record is on disk and holds everything the in-memory fork lookup
 * (`findForkParent`) compares, so the caller starts the fork the way
 * `forkSessions` does, `--resume <id> --fork-session`, and the parent's own
 * conversation is left as it was.
 *
 * Only a fork of the WHOLE conversation: the record's strict chain must be a
 * prefix of this history with nothing but the reply past it, which is
 * `findResumePoint`'s test. A fork from an earlier message needs a checkpoint
 * uuid the record does not keep, and still replays. The refusals are the fork
 * lookup's: a sibling key only (`forkSiblingSignature`, which pins cwd, model,
 * scope, agent, prompt cache TTL and effort and leaves the affinity free), the
 * same binary, a parent that is not being written to, a transcript still on
 * disk, and no tool result in the trailing segment. The longest match wins.
 */
export function findForkResumePoint(opts: {
  sessionKey: string
  prompt: Prompt
  cliPath: string
  transcriptPath: (claudeSessionId: string, configDir?: string) => string
  isBusy: (sessionKey: string) => boolean
}): { claudeSessionId: string; parentKey: string; matched: number } | undefined {
  const signature = forkSiblingSignature(opts.sessionKey)
  if (signature === null) return undefined
  let best: { claudeSessionId: string; parentKey: string; matched: number; updatedAt: number } | undefined
  let refusal: string | undefined
  for (const [key, record] of load()) {
    if (key === opts.sessionKey || forkSiblingSignature(key) !== signature) continue
    if (record.cliPath !== opts.cliPath) {
      refusal = "another-claude-binary"
      continue
    }
    const recorded = chainOf(record)
    if (best && (recorded.length < best.matched ||
      (recorded.length === best.matched && record.updatedAt <= best.updatedAt))) continue
    if (!continuesRecordedConversation(recorded, opts.prompt, { version: record.version ?? 1 })) {
      refusal = "conversation-changed"
      continue
    }
    if (opts.isBusy(key)) {
      refusal = "parent-still-writing"
      continue
    }
    if (!existsSync(opts.transcriptPath(record.claudeSessionId, record.configDir))) {
      refusal = "transcript-gone"
      continue
    }
    best = {
      claudeSessionId: record.claudeSessionId,
      parentKey: key,
      matched: recorded.length,
      updatedAt: record.updatedAt,
    }
  }
  if (!best) {
    if (refusal) {
      log.info("not forking from a conversation saved before the restart", {
        sessionKey: opts.sessionKey,
        reason: refusal,
      })
    }
    return undefined
  }
  return { claudeSessionId: best.claudeSessionId, parentKey: best.parentKey, matched: best.matched }
}

/**
 * The Claude session this opencode conversation was on before the operator
 * moved it to another model or another reasoning effort, or `undefined`.
 *
 * Both of those are in the session key, so changing either lands the same
 * conversation on a key nothing has ever answered, and the turn replays the
 * whole thread as text (issue #91: at least 18 times in one ~15-hour session).
 * Neither is a reason to start a new Claude conversation: `--model` and
 * `CLAUDE_CODE_EFFORT_LEVEL` are both spawn-time, and the CLI applies either
 * to a transcript it resumes, so the sibling's transcript can simply be
 * continued under the new one. An agent's prompt-cache TTL, `maxTurns` and
 * `maxBudgetUsd` are in the key too and are spawn-time as well, so a record
 * that differs only in them is a sibling the same way (h #g275).
 *
 * `findResumePoint`'s refusals all hold here and are the whole safety of it:
 * the same binary (`--resume` cannot cross accounts, h #g98), a transcript
 * still on disk, and this prompt's history being exactly the recorded
 * conversation plus Claude's own reply.
 *
 * The one thing it does differently is WHICH recorded conversation it compares.
 * A strict chain cannot match across a model change, because opencode hands a
 * provider an assistant message's stored reasoning as a `reasoning` part for
 * the model that produced it and as a flattened leading `text` part for every
 * other model (measured on 1.18.35, h #g215), and a flattened reasoning part is
 * indistinguishable from reply text. So this compares `shape`: every user and
 * tool message by content, every assistant message by position alone. What that
 * gives up is a conversation whose replies were regenerated under an unchanged
 * prompt; what it keeps is every edit, revert and compaction, because all three
 * change the user side. The strict chain is untouched and is still what
 * `findResumePoint` and `forkSessions` compare.
 *
 * Two more refusals are specific to a sibling:
 *
 *  - a candidate whose transcript may still be written to is refused, because
 *    this hands the id to a key that is about to spawn a child on it, and two
 *    children appending to one transcript is not a thing to find out later,
 *  - the match must be a sibling and not this key, so an unrelated
 *    conversation in another scope, agent or opencode session is never a
 *    candidate however well its content lines up. Another working directory
 *    is allowed, because opencode moves one session between directories
 *    (h #g317), and the caller carries the transcript across.
 *
 * The caller TRANSFERS the id rather than copying it, so one Claude
 * conversation is owned by exactly one session key at a time.
 */
export interface SiblingResumePoint {
  claudeSessionId: string
  siblingKey: string
  matched: number
  /**
   * The account the sibling ran on, and the config dir its transcript is in,
   * for a sibling on ANOTHER account. Both undefined for the same-account case,
   * which is what every caller before (h #g226) was written against.
   */
  siblingAccount?: string
  siblingConfigDir?: string
  /**
   * The working directory the sibling ran in, for a sibling in ANOTHER one
   * (h #g317): its transcript is under that directory's encoded name, so the
   * caller carries it into this turn's before resuming. Undefined when the
   * directory is this turn's own.
   */
  siblingCwd?: string
  /**
   * The config dir the sibling's transcript is a carried copy in, when its
   * record says it is one (h #g340), so the resume or the copy made from it
   * still passes `--allow-account-switch`. Undefined for any other sibling.
   */
  carriedIn?: string
}

export function findSiblingResumePoint(opts: {
  sessionKey: string
  prompt: Prompt
  cliPath: string
  /**
   * The transcript file a session id names. Given the sibling's own recorded
   * `configDir` when it has one, because a cross-account sibling's transcript
   * is under the OTHER account's directory and asking for this account's would
   * refuse every real candidate. Given the sibling's own `cwd` for the same
   * reason when it ran in another working directory (h #g317).
   */
  transcriptPath: (claudeSessionId: string, configDir?: string, cwd?: string) => string
  /** `claudeSessionIsWriting`, injected so this module stays free of the
   *  session manager. True while a key's transcript may still be written. */
  isBusy: (sessionKey: string) => boolean
  /**
   * `accountProviderMap(accounts)`. Empty or absent keeps the provider element
   * of the context blob strict, which is exactly the pre-(h #g226) behaviour
   * and what a single-account install gets.
   */
  accountProviders?: ReadonlyMap<string, string>
  /**
   * Whether this turn's account may take a conversation from `account`. The
   * `accountGroups` guard, injected: this module knows nothing about groups,
   * only that a caller can say no. Absent means yes, which is the default
   * because the guard is opt-in.
   */
  allowAccount?: (account: string) => boolean
  onRefused?: (reason: string) => void
}): SiblingResumePoint | undefined {
  const providers = opts.accountProviders
  const signature = modelSiblingSignature(opts.sessionKey, providers)
  if (!signature) {
    opts.onRefused?.("no-sibling-possible")
    return undefined
  }
  const ownAccount = providers ? sessionKeyAccount(opts.sessionKey, providers) : undefined

  let best: SiblingResumePoint | undefined
  let bestUpdatedAt = -1
  let refusal: string | undefined

  for (const [key, record] of load()) {
    if (key === opts.sessionKey) continue
    if (modelSiblingSignature(key, providers) !== signature) continue

    // Which account this candidate ran on, and therefore whether a different
    // `cliPath` is expected (every account has its own wrapper) or is a
    // genuinely different `claude` and a refusal.
    const siblingAccount = providers ? sessionKeyAccount(key, providers) : undefined
    const crossAccount =
      ownAccount !== undefined &&
      siblingAccount !== undefined &&
      siblingAccount !== ownAccount
    if (crossAccount) {
      if (opts.allowAccount && !opts.allowAccount(siblingAccount)) {
        refusal = "sibling-another-account-group"
        continue
      }
      // Without the source directory there is no file to carry: the account
      // name alone cannot name it, because `configDir` is configurable.
      if (!record.configDir) {
        refusal = "sibling-account-dir-unknown"
        continue
      }
    } else if (record.cliPath !== opts.cliPath) {
      refusal = "sibling-another-claude-binary"
      continue
    }

    const recorded = shapeOf(record)
    if (
      !recorded ||
      !continuesRecordedConversation(recorded, opts.prompt, {
        assistantContent: false,
        version: record.version ?? 1,
      })
    ) {
      refusal = "sibling-conversation-changed"
      continue
    }
    if (opts.isBusy(key)) {
      refusal = "sibling-still-writing"
      continue
    }
    // A sibling in another working directory wrote its transcript under that
    // directory's encoded name (h #g317).
    const keyCwd = sessionKeyCwd(key)
    const siblingCwd = keyCwd !== undefined && keyCwd !== sessionKeyCwd(opts.sessionKey)
      ? keyCwd
      : undefined
    if (!existsSync(opts.transcriptPath(record.claudeSessionId, record.configDir, siblingCwd))) {
      refusal = "sibling-transcript-gone"
      continue
    }
    // Freshest wins: with several siblings recorded, the one the operator was
    // on last is the one this turn is continuing. `>=` rather than `>` because
    // two records written in the same millisecond are a real tie, and the
    // store iterates oldest-first, so the later writer is still the later one.
    if (record.updatedAt >= bestUpdatedAt) {
      bestUpdatedAt = record.updatedAt
      best = {
        claudeSessionId: record.claudeSessionId,
        siblingKey: key,
        matched: recorded.length,
        ...(crossAccount
          ? { siblingAccount, siblingConfigDir: record.configDir }
          : {}),
        ...(siblingCwd ? { siblingCwd } : {}),
        ...carriedIn(record),
      }
    }
  }

  if (!best) {
    opts.onRefused?.(
      refusal ?? "no-sibling-recorded",
    )
  }
  return best
}

/**
 * Any account OTHER than this turn's that has answered this same opencode
 * conversation, whether or not its conversation still matches.
 *
 * This is the `accountGroups` guard's detector, and it is deliberately broader
 * than `findSiblingResumePoint`: the guard has to hold even when the carry
 * would have been refused anyway, because the thing it blocks is the REPLAY,
 * and the replay happens exactly when the carry does not. So nothing about
 * content, transcripts, binaries or busy-ness is consulted. The one test is
 * the sibling signature, which already pins request scope, opencode session
 * and agent, and leaves only the model, the effort, the spawn settings
 * (prompt-cache TTL, `maxTurns`, `maxBudgetUsd`), the working directory and the
 * account free. Leaving the spawn settings (h #g275) and the directory
 * (h #g317) free only widens what this sees, which is the safe direction for a
 * guard: an account in another group that answered this conversation under
 * another TTL, or before the session moved, is still that group's exchange.
 *
 * `extraKeys` is the in-memory session-key set (`listClaudeSessionKeys`), so
 * the guard still works with `resumeAfterRestart: false`, where nothing is
 * written to the store at all. The one gap left is that combination PLUS an
 * opencode restart in between, where nothing in this process has ever seen the
 * other account; that is documented rather than papered over.
 *
 * `only` is the caller's own test on the account, applied inside the scan, and
 * the guard passes "not in my group" so that one foreign account cannot hide
 * another: with three accounts, two of them in this group, a plain scan can
 * answer with a same-group sibling while the one the guard exists to catch sits
 * further down the list.
 */
export function findForeignAccountSibling(opts: {
  sessionKey: string
  accountProviders: ReadonlyMap<string, string>
  extraKeys?: Iterable<string>
  only?: (account: string) => boolean
}): { siblingKey: string; account: string } | undefined {
  const providers = opts.accountProviders
  if (providers.size === 0) return undefined
  const signature = modelSiblingSignature(opts.sessionKey, providers)
  if (!signature) return undefined
  const ownAccount = sessionKeyAccount(opts.sessionKey, providers)
  if (ownAccount === undefined) return undefined

  const consider = (key: string): { siblingKey: string; account: string } | undefined => {
    if (key === opts.sessionKey) return undefined
    if (modelSiblingSignature(key, providers) !== signature) return undefined
    const account = sessionKeyAccount(key, providers)
    if (account === undefined || account === ownAccount) return undefined
    if (opts.only && !opts.only(account)) return undefined
    return { siblingKey: key, account }
  }

  // The live process first: its view is the newest and it needs no store.
  for (const key of opts.extraKeys ?? []) {
    const hit = consider(key)
    if (hit) return hit
  }
  let found: { siblingKey: string; account: string } | undefined
  let foundUpdatedAt = -1
  for (const [key, record] of load()) {
    const hit = consider(key)
    if (hit && record.updatedAt >= foundUpdatedAt) {
      found = hit
      foundUpdatedAt = record.updatedAt
    }
  }
  return found
}

/** Test seam: point the store at a scratch file and drop the cache. */
export function _setResumeStorePath(file: string | null): void {
  pathOverride = file
  records = null
}
