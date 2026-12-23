import { homedir } from "node:os"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import {
  DEFAULT_ACCOUNT,
  ensureAccountRuntime,
  normalizeAccountName,
} from "./accounts.js"
import { accountsShareGroup, type AccountGroups } from "./account-groups.js"
import { accountUsageAtOrOver, extraUsageState } from "./account-usage.js"
import { EXTRA_USAGE_GATE_TOOL_CALL_PREFIX } from "./extra-usage-gate.js"
import {
  describeRateLimitWindow,
  formatResetsAt,
  formatResetsAtLocal,
  isRateLimitRejected,
  resetsAtToMs,
  type RateLimitInfo,
} from "./cli-events.js"
import { log } from "./logger.js"
import {
  QUESTION_TOOL_NAME,
  collectAnswerStrings,
  unwrapToolOutput,
  type QuestionToolCall,
} from "./plan-mode-question.js"

/**
 * Account failover.
 *
 * When the account a conversation is running on is out of usage, the turn
 * fails and the only remedy is the operator's: wait, pay, or move to another
 * account. The last one is the only one the plugin can help with, because the
 * accounts are already configured and each is just another `CLAUDE_CONFIG_DIR`
 * behind a wrapper script (`src/accounts.ts`).
 *
 * There are three shapes for that, and the quiet one is the default.
 *
 * **The note (`accountFailover: "off"`, the default).** The turn ends the way
 * a limited turn always ended, with one `▌ **usage limit:**` line saying which
 * account, which window, when it resets in the operator's own time zone, and
 * what to do about it (`formatUsageLimitNote`). Nothing moves on its own and
 * nothing is asked.
 *
 * **The form (`accountFailover: "ask"`).** The limit ends the turn on
 * opencode's own `question` tool instead, one option per other configured
 * account plus `stop`, reached exactly the way the plan-mode bridge reaches
 * it: the answer arrives on the next `doStream` call as a `tool-result`, so
 * the switch happens inside the same opencode turn with no new user message.
 * Leaving it unanswered waits, and waiting costs nothing.
 *
 * **The automatic switch (`accountFailover: "auto"`).** The switch the form's
 * pick makes, made without asking and inside the SAME caller turn: the failed
 * attempt is dropped, the next eligible configured account (configured order,
 * same `accountGroups` group, not tried yet this request, not known to be out)
 * runs the same request, and the caller sees one turn carrying one
 * `▌ **account failover:**` note. It moves on exactly what the form opens
 * on, a failed turn with a usage limit or an account block, and nothing else.
 * With no eligible account left the turn ends on the note, as `"off"` does.
 * `AutoFailoverRun` is the per-request bound, mirroring the `tried` set of
 * the model fallback chain.
 *
 * The form used to be the default and is opt-in now, because three things
 * about it were measured to be worse than the note on 2026-10-03
 * (h #g194): a defect in the answer parse refused every pick (fixed in
 * `src/plan-mode-question.ts`, since a pick the plugin cannot read is a form
 * that cannot work); typing instead of picking dismisses the form in opencode,
 * and that message then runs on the still-limited account and raises a second
 * form, which is the "two prompts with go" the maintainer reported; and a
 * switch was inherently a fresh Claude session with the whole thread replayed.
 * The third of those is fixed since (h #g218): a transcript copied into the
 * other account's config dir resumes there, so the switch carries the
 * conversation and only a refused carry replays it. None of that was wrong
 * code in the switch itself, which is why the form stayed rather than going.
 *
 * Three things about the form's design are deliberate and load-bearing:
 *
 * 1. **The override is scoped to the limited ACCOUNT, not the session.** A
 *    rate limit is a property of the account, so one pick governs every
 *    session running on it, and a subagent follows its parent for free
 *    without needing its own form (child sessions are never asked).
 * 2. **A switch carries the conversation when it can and replays it when it
 *    cannot.** A transcript lives under one account's config dir, but a copy
 *    of it placed under another's resumes there with its context intact
 *    (`src/account-transcript.ts`, h #g218), so the caller drops only the
 *    active process and keeps the Claude session id for the `--resume` both
 *    transports already build. A refused carry drops the id too, which makes
 *    `includeHistoryContext` true and rebuilds the thread from opencode's
 *    prompt, exactly as every switch did before.
 * 3. **The `@account` suffix must come off the model id.** `parseModelId`
 *    keeps it on purpose because the source account's own wrapper strips it,
 *    but a failover spawn goes through a DIFFERENT wrapper (or the bare
 *    binary for `default`), which would pass `--model claude-opus-5@appical`
 *    straight to a CLI that rejects it.
 */

type Prompt = Parameters<LanguageModelV3["doGenerate"]>[0]["prompt"]

/** Leading text of the `▌` note the plugin writes when a switch happens. */
export const FAILOVER_MARKER = "▌ **account failover:**"

/**
 * Prefix of every synthetic `question` tool-call id this module mints. The
 * transcript rebuild keys on it to drop the dialog, so a replayed history
 * never hands Claude a form it never saw.
 */
export const ACCOUNT_FAILOVER_TOOL_CALL_PREFIX = "account_failover_"

// Escaped rather than a literal NUL byte: one raw \0 anywhere in the file
// makes git treat this TypeScript source as binary, so it has no diff, no
// line-level merge and no review. Same string value, text file.
const KEY_SEPARATOR = "\u0000"

/** The option that ends the turn instead of switching. */
export const STOP_ANSWER = "stop"

/**
 * The only error texts that count as "this account is out of usage".
 *
 * Deliberately not "any 4xx" and not "any error": a transient network failure
 * or a bad flag must never open a form that moves where the billing lands.
 * Both strings are the ones observed in production and recorded in AGENTS.md;
 * the apostrophe class covers the straight and curly forms.
 */
export const ACCOUNT_LIMIT_PATTERNS: RegExp[] = [
  /third-party apps now draw from your extra usage/i,
  /you[’'`]?ve hit your individual spend limit/i,
]

/** Leading text of the `▌` note naming an account that cannot serve requests. */
export const ACCOUNT_BLOCK_MARKER = "▌ **claude account:**"

/** Leading text of the `▌` note a limited turn ends with when nothing else takes it. */
export const USAGE_LIMIT_MARKER = "▌ **usage limit:**"

/**
 * `the "default" account`, `the "work" or "default" account`. Shared by the
 * usage-limit note and the account-block note, because both end in the same
 * advice and a second phrasing of it would read as a second feature.
 */
export function describeOtherAccounts(candidates: readonly string[]): string {
  const names = candidates
    .map((candidate) => normalizeAccountName(candidate))
    .filter(Boolean)
    .map((candidate) => `"${candidate}"`)
  if (names.length === 0) return ""
  const joined =
    names.length === 1
      ? names[0]
      : `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`
  return `the ${joined} account`
}

/**
 * The CLI's failure kinds that belong to the ACCOUNT rather than to this
 * request, each with what the operator can do about it. Read off the
 * `error` enum on the assistant message in Claude Code 2.1.280's own schema;
 * `rate_limit` is left out because the limit path above already covers it,
 * and the request-level kinds (`invalid_request`, `server_error`, ...) are
 * left out because another account would fail the same way.
 *
 * `authentication_failed` is the one measured in production: on 2026-09-23
 * the `appical` login expired, every turn on it failed in about 40 ms, and all
 * the operator saw was the CLI's own reply "Failed to authenticate: OAuth
 * session expired and could not be refreshed", with no hint of which account
 * or what to run.
 */
const ACCOUNT_BLOCKS = {
  authentication_failed: { what: "is not logged in (its login expired or was revoked)", login: true },
  oauth_org_not_allowed: { what: "belongs to an organization that does not allow this login", login: false },
  account_on_hold: { what: "is on hold", login: false },
  verification_required: { what: "needs to be verified at claude.ai", login: false },
  billing_error: { what: "has a billing problem", login: false },
} as const

export type AccountBlockKind = keyof typeof ACCOUNT_BLOCKS

/** The account-level failure an assistant message reports, if any. */
export function accountBlockKind(msg: { type?: string; error?: unknown }): AccountBlockKind | null {
  if (msg.type !== "assistant" || typeof msg.error !== "string") return null
  return Object.prototype.hasOwnProperty.call(ACCOUNT_BLOCKS, msg.error)
    ? (msg.error as AccountBlockKind)
    : null
}

/** What the switch form says about the account, in place of "out of usage". */
export function describeAccountBlock(kind: AccountBlockKind): string {
  return ACCOUNT_BLOCKS[kind].what
}

/**
 * The command that logs this account in again. An account provider is only a
 * `CLAUDE_CONFIG_DIR` (the wrapper script sets nothing else), so naming the
 * directory is the whole instruction, and it works without the wrapper.
 *
 * On Windows the `VAR=value cmd` prefix works in no shell the user has at hand
 * (cmd and PowerShell reject it, and Git Bash drops the backslashes of an
 * unquoted path), so there the command is PowerShell's: set the variable for
 * the one call, then clear it so the window's next `claude` uses the default.
 */
export function loginCommandFor(
  configDir: string | undefined,
  home = homedir(),
  platform: string = process.platform,
): string {
  return claudeCommandFor("claude auth login", configDir, home, platform)
}

/** Any `claude` command line on one account, as `loginCommandFor` spells it. */
export function claudeCommandFor(
  command: string,
  configDir: string | undefined,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  if (!configDir) return command
  if (platform === "win32") {
    return `$env:CLAUDE_CONFIG_DIR=${shellQuote(configDir, home, platform)}; ${command}; Remove-Item Env:CLAUDE_CONFIG_DIR`
  }
  return `CLAUDE_CONFIG_DIR=${shellQuote(configDir, home, platform)} ${command}`
}

/**
 * A path as the shell above takes it: PowerShell's single quotes on Windows,
 * elsewhere `~` for the home directory, or single quotes where the path holds
 * something a shell reads.
 */
export function shellQuote(path: string, home: string = homedir(), platform: string = process.platform): string {
  if (platform === "win32") return `'${path.replace(/'/g, "''")}'`
  if (!/^[\w@%+=:,./-]+$/.test(path)) return `'${path.replace(/'/g, `'\\''`)}'`
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** `loginCommandFor` in backticks, with the shell named where it matters. */
function loginInstructionFor(configDir: string | undefined, platform: string = process.platform): string {
  const command = `\`${loginCommandFor(configDir, homedir(), platform)}\``
  return configDir && platform === "win32" ? `${command} in PowerShell` : command
}

export function formatAccountBlockNote(input: {
  kind: AccountBlockKind
  account: string
  configDir?: string
  offeringSwitch: boolean
  /**
   * The other configured accounts. Read only when the switch form is NOT
   * taking the turn, which is the default now: the operator can still move the
   * work by hand, and nothing else on screen tells them the option exists.
   */
  candidates?: readonly string[]
}): string {
  const block = ACCOUNT_BLOCKS[input.kind]
  const account = normalizeAccountName(input.account || DEFAULT_ACCOUNT)
  const fix = block.login
    ? `Log in again with ${loginInstructionFor(input.configDir)}, then resend your message.`
    : "Check the account at claude.ai, then resend your message."
  const others = input.offeringSwitch ? "" : describeOtherAccounts(input.candidates ?? [])
  const then = input.offeringSwitch
    ? " Or pick another account below."
    : others
      ? ` Or pick a model from ${others} and resend.`
      : ""
  return `\n${ACCOUNT_BLOCK_MARKER} the Claude account "${account}" ${block.what}. ${fix}${then}\n`
}

/**
 * The one thing on screen when this account's usage ran out and neither the
 * switch form nor the fallback chain is taking the turn.
 *
 * Two sentences, because that is what the operator has to read before they can
 * do anything: which account and which window ran out and when it comes back,
 * then the one move that is theirs to make. The reset is in LOCAL time (the
 * UTC instant the old rate-limit paragraph printed needed arithmetic before it
 * meant anything) and is omitted when the CLI sent none, rather than guessed.
 *
 * Written on EVERY limited turn, unlike the rate-limit reporter it replaces,
 * which deduped per process and so said nothing from the second limit on.
 * Its own text part, led by `USAGE_LIMIT_MARKER` and registered in
 * `PLUGIN_NOTE_MARKERS`: the plugin wrote it, Claude never said it. (h #g194)
 */
export function formatUsageLimitNote(input: {
  sourceAccount: string
  candidates: readonly string[]
  resetsAt?: number
  /** The CLI's raw `rateLimitType`; rendered through `describeRateLimitWindow`. */
  window?: string
  /** The CLI's own reset phrase, used only when `resetsAt` is unknown. */
  resetsText?: string
}): string {
  const account = normalizeAccountName(input.sourceAccount || DEFAULT_ACCOUNT)
  const window = describeRateLimitWindow(input.window)
  const resets = formatResetsAtLocal(input.resetsAt)
  const others = describeOtherAccounts(input.candidates)

  const what = [
    `the Claude account "${account}" is out of usage`,
    window ? ` in ${window}` : "",
    resets
      ? `, which resets at ${resets}`
      : input.resetsText
        ? `, which resets ${input.resetsText}`
        : "",
    ".",
  ].join("")
  const advice = others
    ? `Pick a model from ${others} and resend your message, or wait for the window to reset.`
    : "Wait for the window to reset, or enable extra usage on the account."

  return `\n${USAGE_LIMIT_MARKER} ${what} ${advice}\n`
}

/** Leading text of the `▌` note a served turn ends with when a window crossed a threshold. */
export const USAGE_MARKER = "▌ **usage:**"

/**
 * The one note a served turn ends with when the account's usage crossed one of
 * `usageWarnThresholds` (or `usageSwitchAt`) in a window, said BEFORE the
 * window runs out rather than at the wall (h #g244).
 *
 * One sentence per window that crossed, each with the utilization and the
 * reset in the operator's LOCAL time, as the usage-limit note gives it. Then,
 * when the switch threshold was crossed, either where new turns go now
 * (`accountFailover: "auto"`) or which other account the operator can pick a
 * model from. Its own text part, registered in `PLUGIN_NOTE_MARKERS`.
 */
export function formatUsageNote(input: {
  account: string
  windows: ReadonlyArray<{ window: string; percent: number; resetsAt?: number; resetsText?: string }>
  /** Set when `"auto"` moved new turns: the account and until when. */
  movedTo?: { target: string; until?: number }
  /** The accounts to name when the switch threshold was crossed and nothing moved. */
  candidates?: readonly string[]
}): string {
  const account = normalizeAccountName(input.account || DEFAULT_ACCOUNT)
  const clauses = input.windows.map((entry) => {
    const window = describeRateLimitWindow(entry.window) ?? "a usage window"
    const resets = formatResetsAtLocal(entry.resetsAt)
    const when = resets
      ? `, which resets at ${resets}`
      : entry.resetsText
        ? `, which resets ${entry.resetsText}`
        : ""
    return `${entry.percent}% of ${window}${when}`
  })
  const used =
    clauses.length <= 1
      ? clauses.join("")
      : `${clauses.slice(0, -1).join("; ")}; and ${clauses[clauses.length - 1]}`
  let then = ""
  if (input.movedTo) {
    const until = formatResetsAtLocal(input.movedTo.until)
    then = ` New turns move to the "${normalizeAccountName(input.movedTo.target)}" account ${
      until ? `until ${until}` : "until opencode restarts"
    }.`
  } else {
    const others = describeOtherAccounts(input.candidates ?? [])
    if (others) then = ` To keep working past the limit, pick a model from ${others}.`
  }
  return `\n${USAGE_MARKER} the Claude account "${account}" has used ${used}.${then}\n`
}

/** Leading text of the `▌` note a served turn ends with when the account's login is about to end. */
export const LOGIN_MARKER = "▌ **login:**"

/**
 * The one note a served turn ends with when the account's stored claude.ai
 * login ends within `loginExpiryWarnDays` (h #g301), said BEFORE a turn fails
 * on `authentication_failed` and gets the `▌ **claude account:**` note.
 *
 * Which account, when, in the operator's LOCAL time, and the one command that
 * fixes it, the same `loginCommandFor` the account-block note names. The date
 * is the CLI's own `credential_expires_at`, which its schema says can be up to
 * `earlyDays` late, so the wording never promises the login lasts that long.
 * Its own text part, registered in `PLUGIN_NOTE_MARKERS`.
 */
export function formatLoginExpiryNote(input: {
  account: string
  configDir?: string
  expiresAt: number
  now?: number
  earlyDays: number
}): string {
  const account = normalizeAccountName(input.account || DEFAULT_ACCOUNT)
  const now = input.now ?? Date.now()
  const when = formatResetsAtLocal(input.expiresAt) ?? new Date(input.expiresAt).toISOString()
  const command = loginInstructionFor(input.configDir)
  const left = input.expiresAt - now
  const day = 24 * 60 * 60 * 1000
  if (left <= 0) {
    return `\n${LOGIN_MARKER} the Claude account "${account}" was due to be signed out at ${when}. This turn was still served, but the next one may be refused: log in again with ${command}.\n`
  }
  if (left <= input.earlyDays * day) {
    return `\n${LOGIN_MARKER} the Claude account "${account}" can be signed out any day now, by ${when} at the latest. Log in again with ${command} now, so no turn fails on it.\n`
  }
  const days = Math.floor(left / day)
  return `\n${LOGIN_MARKER} the Claude account "${account}" stays signed in until about ${when}, in ${days} days, and the login can end up to ${input.earlyDays} days sooner. Log in again with ${command} before then, so no turn fails on it.\n`
}

export function isAccountLimitError(input: {
  rateLimit?: RateLimitInfo | null
  resultText?: string | null
}): boolean {
  if (input.rateLimit && isRateLimitRejected(input.rateLimit)) return true
  const text = input.resultText
  if (typeof text !== "string" || text.length === 0) return false
  return ACCOUNT_LIMIT_PATTERNS.some((pattern) => pattern.test(text))
}

// ---------------------------------------------------------------------------
// What is known about an account's current limit
// ---------------------------------------------------------------------------

/** Which window ran out and when it comes back, as the CLI reported it. */
export interface AccountLimitFacts {
  resetsAt?: number
  /** The CLI's raw `rateLimitType`. */
  window?: string
  /**
   * The CLI's own reset phrase ("3pm (Europe/Amsterdam)"), for a limit that
   * reached us only as text: the interactive transport has no
   * `rate_limit_event`, so there is no `resetsAt` to format (h #g208). Shown
   * only when `resetsAt` is unknown, and never remembered, because nothing
   * says when a phrase stops being true.
   */
  resetsText?: string
}

/**
 * What the CLI's own limit sentence says, read off its text. Measured on
 * 2.1.288: `You've hit your session limit · resets 3pm (Europe/Amsterdam)`,
 * the 5-hour window. 2.1.312 renamed that window in the CLI's own table of
 * limit names (`five_hour: "5-hour limit"`, read out of 2.1.314; 2.1.293 has
 * `"session limit"`), so both names are read. Only the shapes seen are read;
 * anything else yields `{}`.
 */
export function limitFactsFromText(text: string): AccountLimitFacts {
  const facts: AccountLimitFacts = {}
  if (/\b(?:session|5-hour) limit\b/i.test(text)) facts.window = "five_hour"
  const reset = /\bresets\s+([^·\n]{1,60}?)\s*$/im.exec(text)
  if (reset) facts.resetsText = reset[1]!.trim()
  return facts
}

const lastAccountLimits = new Map<string, AccountLimitFacts>()

/** Test-only. */
export function _resetAccountLimitMemory(): void {
  lastAccountLimits.clear()
}

/**
 * Remember what a rejection said about this account, because the SECOND
 * limited turn of a conversation is told nothing.
 *
 * Measured live on opencode 1.18.34 + CLI 2.1.288 (2026-10-03) over one
 * `opencode serve` process and an exhausted five-hour window: turn one carried
 * a `rate_limit_event` and the note named the window and the reset minute,
 * turn two on the reused child carried no event at all (the CLI emits one when
 * its view of the limits CHANGES, not per request) and the note read "is out
 * of usage." with nothing after it. The limit belongs to the account and its
 * reset time does not move inside the window, so the first turn's facts are
 * the right answer for the rest of it.
 *
 * Keyed by account, because that is what a limit belongs to, exactly like the
 * failover override above.
 */
export function rememberAccountLimit(account: string, facts: AccountLimitFacts): void {
  const name = normalizeAccountName(account || DEFAULT_ACCOUNT)
  if (!name) return
  lastAccountLimits.set(name, { resetsAt: facts.resetsAt, window: facts.window })
}

/**
 * What is known about this account's limit, for a turn whose own rejection
 * carried no detail. **A reset time that is not in the future is dropped**,
 * for the reason `setAccountOverride` clamps one: the window has turned over
 * since, so the remembered instant would tell the operator to wait for a time
 * that has already passed. The window name is kept either way; which window
 * ran out does not expire.
 */
export function recallAccountLimit(
  account: string,
  now = Date.now(),
): AccountLimitFacts {
  const name = normalizeAccountName(account || DEFAULT_ACCOUNT)
  const facts = lastAccountLimits.get(name)
  if (!facts) return {}
  const resetsAtMs = resetsAtToMs(facts.resetsAt)
  const fresh = resetsAtMs !== undefined && resetsAtMs > now
  return {
    ...(fresh ? { resetsAt: facts.resetsAt } : {}),
    ...(facts.window === undefined ? {} : { window: facts.window }),
  }
}

// ---------------------------------------------------------------------------
// The override store: which account replaces which, and until when
// ---------------------------------------------------------------------------

interface AccountOverride {
  target: string
  /** Epoch ms the limit resets at, or undefined for "until opencode restarts". */
  until?: number
}

const accountOverrides = new Map<string, AccountOverride>()

/** Test-only. */
export function _resetAccountOverrides(): void {
  accountOverrides.clear()
}

export function setAccountOverride(
  source: string,
  target: string,
  until?: number,
  now = Date.now(),
  /**
   * Why. `"usage-threshold"` is the switch BEFORE the wall (`usageSwitchAt`,
   * h #g244): the account still has usage, so the WARN must not say it ran out.
   */
  cause: "usage-limit" | "usage-threshold" | "extra-usage" = "usage-limit",
): void {
  const from = normalizeAccountName(source || DEFAULT_ACCOUNT)
  const to = normalizeAccountName(target)
  if (!to || to === from) return
  // A reset time that is not in the future would expire the override on the
  // very next read, so the switch the operator just asked for would be
  // undone before it ran and the turn would re-hit the same limit. Clock
  // skew and a stale `resetsAt` both produce that, so anything not ahead of
  // now degrades to "until opencode restarts" rather than to nothing.
  if (until !== undefined && until <= now) {
    log.notice("ignoring a failover reset time that is not in the future", {
      source: from,
      target: to,
      until,
    })
    until = undefined
  }
  accountOverrides.set(from, { target: to, until })
  if (cause === "extra-usage") {
    log.notice("claude account is on paid extra usage; new turns move to another account until the window resets", {
      source: from,
      target: to,
      until: until ?? null,
    })
    return
  }
  if (cause === "usage-threshold") {
    log.warn("claude account is near its usage limit; new turns move to another account until the window resets", {
      source: from,
      target: to,
      until: until ?? null,
    })
    return
  }
  log.warn(
    `Claude account "${from}" is out of usage; this and every other session on it now runs on "${to}"${
      until ? ` until ${new Date(until).toISOString()}` : " until opencode restarts"
    }.`,
    { source: from, target: to, until: until ?? null },
  )
}

/**
 * The account to run on instead of `source`, or undefined when there is no
 * override. An expired one is deleted here (and logged once, because the
 * deletion is what silently sends the next turn back to the original account
 * and replays the conversation again).
 */
export function resolveAccountOverride(
  source: string,
  now = Date.now(),
): string | undefined {
  const from = normalizeAccountName(source || DEFAULT_ACCOUNT)
  const entry = accountOverrides.get(from)
  if (!entry) return undefined
  if (entry.until !== undefined && entry.until <= now) {
    accountOverrides.delete(from)
    log.notice(
      `Claude account "${from}" should have usage again; switching back from "${entry.target}".`,
      { source: from, target: entry.target, until: entry.until },
    )
    return undefined
  }
  return entry.target
}

export function clearAccountOverride(source: string): void {
  accountOverrides.delete(normalizeAccountName(source || DEFAULT_ACCOUNT))
}

/** Read-only view for `/claude-code-doctor` and tests. */
export function snapshotAccountOverrides(): Array<{
  source: string
  target: string
  until?: number
}> {
  return [...accountOverrides.entries()].map(([source, entry]) => ({
    source,
    target: entry.target,
    ...(entry.until === undefined ? {} : { until: entry.until }),
  }))
}

// ---------------------------------------------------------------------------
// Resolving the spawn
// ---------------------------------------------------------------------------

/** `claude-opus-5@appical` -> `claude-opus-5`. See the module note (3). */
export function stripAccountSuffix(modelId: string): string {
  const at = modelId.indexOf("@")
  return at === -1 ? modelId : modelId.slice(0, at)
}

export interface FailoverSpawn {
  cliPath: string
  modelId: string
  target?: string
  failedOver: boolean
  accountInProcess?: boolean
}

/**
 * The CLI path and model id this turn should actually spawn with. Without an
 * override the inputs come back untouched, which is what keeps every
 * single-account install on exactly today's code path.
 */
export async function resolveFailoverSpawn(input: {
  account: string | undefined
  baseCliPath: string
  cliPath: string
  modelId: string
  now?: number
  platform?: string
}): Promise<FailoverSpawn> {
  const unchanged: FailoverSpawn = {
    cliPath: input.cliPath,
    modelId: input.modelId,
    failedOver: false,
  }
  const source = normalizeAccountName(input.account || DEFAULT_ACCOUNT)
  const target = resolveAccountOverride(source, input.now)
  if (!target) return unchanged

  try {
    const runtime =
      target === DEFAULT_ACCOUNT
        ? { cliPath: input.baseCliPath }
        : await ensureAccountRuntime(
            target,
            input.baseCliPath,
            input.platform ? { platform: input.platform } : undefined,
          )
    return {
      cliPath: runtime.cliPath,
      modelId: stripAccountSuffix(input.modelId),
      target,
      failedOver: true,
      ...(runtime.accountInProcess ? { accountInProcess: true } : {}),
    }
  } catch (err) {
    // A wrapper we cannot write is not a reason to spawn nothing: fall back
    // to the limited account and let its own error speak, rather than
    // spawning a path that does not exist.
    log.error("failed to prepare the failover account runtime; staying put", {
      source,
      target,
      error: String(err),
    })
    return unchanged
  }
}

// ---------------------------------------------------------------------------
// The form
// ---------------------------------------------------------------------------

/**
 * **Opt-in: only an explicit `accountFailover: "ask"` opens the form**, so an
 * unset option and `"off"` both leave a limited turn on the quiet note. It was
 * on by default on the argument that the operator's pick is the consent, which
 * still holds; what did not hold is the quality of the round trip, measured on
 * 2026-10-03 and recorded on the module note above and in (h #g194).
 *
 * The rest of the gate is unchanged. Never on a compaction turn (its answer
 * would have nowhere to go), never on the interactive transport (a TUI stdin
 * and no proxy server), never in a child session (a subagent follows its
 * parent's account for free), never with nothing to offer, and never without
 * opencode's `question` entry, where the emitted call renders as `⚙ invalid`
 * and wedges the turn.
 */
export function isAccountFailoverQuestionActive(input: {
  configured: "ask" | "off" | "auto" | undefined
  candidates: readonly string[]
  opencodeHasQuestion: boolean
  compactionMode: boolean
  childSession: boolean
}): boolean {
  // Both transports since h #g209: the form is a question call the turn ends
  // on, and the switch is a fresh spawn of the other account's wrapper.
  if (input.compactionMode) return false
  if (input.childSession) return false
  if (input.configured !== "ask") return false
  if (input.candidates.length === 0) return false
  return input.opencodeHasQuestion
}

/**
 * Every configured account except the one that just hit its limit, and, when
 * `accountGroups` is set, only the ones in the limited account's own group
 * (h #g226).
 *
 * The one place the group guard reaches the form and both notes, because this
 * is the one list all three are built from: the form's options, the usage-limit
 * note's "pick a model from ..." sentence and the account-block note's. An
 * account in another group is not an answer to "where should this conversation
 * go", so offering it would be offering a switch the switch itself refuses.
 * With nothing left, every one of the three behaves as it does on a
 * single-account install.
 */
export function failoverCandidates(
  accounts: readonly string[] | undefined,
  source: string,
  groups?: AccountGroups | null,
): string[] {
  const from = normalizeAccountName(source || DEFAULT_ACCOUNT)
  const out: string[] = []
  for (const raw of accounts ?? []) {
    const name = normalizeAccountName(String(raw))
    if (!name || name === from || out.includes(name)) continue
    if (!accountsShareGroup(from, name, groups)) continue
    out.push(name)
  }
  return out
}

/**
 * Whether an account is already known to be unable to serve, from the two
 * things this module keeps about accounts, each on its own existing expiry:
 * an override moving the account's own work elsewhere (`resolveAccountOverride`
 * deletes it once its `until` passes) and a remembered limit whose reset is
 * still ahead (`recallAccountLimit` drops a reset that is not). Read by the
 * automatic switch, so it never spawns an account just to watch it fail, and
 * by the cache keepalive.
 *
 * An account the CLI is serving on paid extra usage counts too (h #g342): it
 * answers, but every request costs money, and nothing automatic may move work
 * onto it. Before h #g342 such an account read as refused (its event says
 * `rejected`), so this keeps what the switch did then.
 */
export function isAccountKnownUnavailable(account: string, now = Date.now()): boolean {
  if (resolveAccountOverride(account, now) !== undefined) return true
  if (recallAccountLimit(account, now).resetsAt !== undefined) return true
  return extraUsageState(account, now) !== undefined
}

/**
 * The account the automatic switch moves a request to next: the first of
 * `candidates` (configured order, already group-filtered) that this request
 * has not tried and that is not known to be out. Read at the moment it is
 * needed, never earlier, because another session can learn that an account is
 * out while this one is still waiting on its own failure.
 */
export function nextAutoFailoverAccount(
  candidates: readonly string[],
  tried: ReadonlySet<string>,
  now = Date.now(),
): string | undefined {
  return candidates.find(
    (account) => !tried.has(account) && !isAccountKnownUnavailable(account, now),
  )
}

/**
 * The account a switch at `usageSwitchAt` moves new turns to: the automatic
 * switch's choice, minus every account whose own recorded usage is already at
 * or over the same threshold, because moving onto an account that is no better
 * off only moves the wall (h #g244).
 */
export function nextUsageSwitchAccount(
  candidates: readonly string[],
  exclude: ReadonlySet<string>,
  switchAt: number,
  now = Date.now(),
): string | undefined {
  return candidates.find(
    (account) =>
      !exclude.has(account) &&
      !isAccountKnownUnavailable(account, now) &&
      !accountUsageAtOrOver(account, switchAt, now),
  )
}

/**
 * One request's automatic switch (`accountFailover: "auto"`). A mutable bag
 * for the reason `ModelFallbackAttempt` is one: the failure is read by a
 * synchronous line handler long after the turn returned its stream.
 */
export interface AutoFailoverRun {
  /**
   * Every account this request has spawned on or been switched to. An account
   * in here is never picked again, which is the bound: each switch adds one,
   * the configured list is finite, so the walk ends.
   */
  tried: Set<string>
  /**
   * Set by the attempt that failed; the next attempt's prologue takes it and
   * makes exactly the switch the form's pick would have made.
   */
  switchTo?: {
    target: string
    /** The account the override is keyed on, as the form's pick is. */
    sourceAccount: string
    /** The account that actually failed, which the notes name. */
    failedAccount: string
    /**
     * `"usage_limit"`, or the `AccountBlockKind`. What the turn finishes with
     * if no account is left to take it after all.
     */
    cause: string
    resetsAt?: number
    /** The CLI's raw `rateLimitType`, for the usage-limit note. */
    window?: string
    /** The failed account's config dir, for the account-block note's login command. */
    failedConfigDir?: string
    /** `describeAccountBlock`, when the account was blocked rather than limited. */
    reason?: string
  }
}

interface PendingFailoverQuestion {
  /** The provider's own account: the key the override a pick sets is stored under. */
  sourceAccount: string
  /** The account that failed, which the question and the switch note name (h #g257). */
  failedAccount?: string
  /** `describeAccountBlock`, when that account was blocked rather than limited. */
  reason?: string
  candidates: string[]
  resetsAt?: number
  /** The question as asked, needed to read opencode's answer sentence. */
  question?: string
}

const pendingQuestions = new Map<string, PendingFailoverQuestion>()

function pendingKey(sessionKey: string, toolCallId: string): string {
  return `${sessionKey}${KEY_SEPARATOR}${toolCallId}`
}

/**
 * Called from `deleteClaudeSessionId`, the one destructive session boundary.
 * A pending id that outlives its session would route the next answer at a
 * dialog nobody can act on.
 */
export function clearAccountFailoverQuestions(sessionKey: string): void {
  const prefix = `${sessionKey}${KEY_SEPARATOR}`
  for (const key of pendingQuestions.keys()) {
    if (key.startsWith(prefix)) pendingQuestions.delete(key)
  }
}

/** Whether this key's next turn carries the answer to an account-switch form. */
export function hasAccountFailoverQuestions(sessionKey: string): boolean {
  const prefix = `${sessionKey}${KEY_SEPARATOR}`
  return [...pendingQuestions.keys()].some((key) => key.startsWith(prefix))
}

function describeReset(resetsAt: number | undefined): string | undefined {
  return formatResetsAt(resetsAt)
}

export function createAccountFailoverQuestionCall(
  sessionKey: string,
  input: {
    /** The provider's own account, under which a pick's override is stored. */
    sourceAccount: string
    /**
     * The account this turn ran on and that failed, when an override had
     * already moved the conversation off `sourceAccount`. The question names
     * it; it defaults to `sourceAccount`, which is the account that ran
     * whenever no override did (h #g257).
     */
    failedAccount?: string
    candidates: readonly string[]
    resetsAt?: number
    window?: string
    /**
     * Why the account cannot serve, when it is not a usage limit
     * (`describeAccountBlock`). Replaces "is out of usage" in the question.
     */
    reason?: string
    /**
     * Whether a switch may carry the conversation's Claude transcript to the
     * other account rather than replaying it (`crossAccountResume`, h #g218).
     * What the operator is promised has to match what the switch will do.
     */
    carryTranscript?: boolean
  },
  toolCallId = `${ACCOUNT_FAILOVER_TOOL_CALL_PREFIX}${Math.random()
    .toString(36)
    .slice(2, 10)}`,
): QuestionToolCall {
  const source = normalizeAccountName(input.sourceAccount || DEFAULT_ACCOUNT)
  const failed = normalizeAccountName(input.failedAccount || source)
  const candidates = input.candidates.map((c) => normalizeAccountName(c))
  const resets = describeReset(input.resetsAt)
  const until = resets ?? "opencode restarts"

  const question = input.reason
    ? `The Claude account "${failed}" ${input.reason}. Continue this task on another configured account? Leaving this unanswered waits, at no cost.`
    : [
        `The Claude account "${failed}" is out of usage`,
        input.window ? ` in ${input.window}` : "",
        resets ? `, which resets at ${resets}` : "",
        ". Continue this task on another configured account? Leaving this unanswered waits, at no cost.",
      ].join("")

  pendingQuestions.set(pendingKey(sessionKey, toolCallId), {
    sourceAccount: source,
    // Only after a chain of overrides; otherwise the two are one account.
    ...(failed !== source ? { failedAccount: failed } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    candidates: [...candidates],
    resetsAt: input.resetsAt,
    question,
  })

  return {
    toolCallId,
    toolName: QUESTION_TOOL_NAME,
    input: {
      questions: [
        {
          header: "Account limit",
          question,
          options: [
            ...candidates.map((candidate) => ({
              label: candidate,
              description: input.carryTranscript === false
                ? `Run on "${candidate}" until ${until}. The conversation is replayed as a fresh Claude session, and any MCP server configured only in "${failed}"'s Claude profile will be missing.`
                : `Run on "${candidate}" until ${until}. The conversation continues where it stopped if its Claude transcript can be carried across, and is replayed as a fresh Claude session if it cannot; either way, any MCP server configured only in "${failed}"'s Claude profile will be missing.`,
            })),
            {
              label: STOP_ANSWER,
              description: "End this turn now and leave the account as it is.",
            },
          ],
          multiple: false,
          custom: true,
        },
      ],
    },
    text: "",
  }
}

export type AccountFailoverAnswer =
  | {
      kind: "switch"
      target: string
      /** Where the override is stored: the provider's own account. */
      sourceAccount: string
      /** The account that failed, named in the switch note (h #g257). */
      failedAccount?: string
      /** `describeAccountBlock`, when it was blocked rather than limited. */
      reason?: string
      resetsAt?: number
    }
  | { kind: "stop"; reason: string }

function isDenied(output: unknown): output is { reason?: unknown } {
  return (
    !!output &&
    typeof output === "object" &&
    (output as { denied?: unknown }).denied === true
  )
}

function classify(
  pending: PendingFailoverQuestion,
  part: any,
): AccountFailoverAnswer {
  const output = unwrapToolOutput(part)
  if (isDenied(output)) {
    return {
      kind: "stop",
      reason: String((output as { reason?: unknown }).reason ?? "question rejected"),
    }
  }
  // A dismissed form reaches the model as a failed tool call ("The user
  // dismissed this question"), not as an answer that happens to be unknown.
  const outputType = part?.output?.type
  if (outputType === "error-text" || outputType === "error-json") {
    return { kind: "stop", reason: String(output ?? "the form was dismissed") }
  }

  const answers = collectAnswerStrings(output, pending.question)
    .map((answer) => answer.trim())
    .filter(Boolean)
  if (answers.length === 0) return { kind: "stop", reason: "no answer" }

  const picked = normalizeAccountName(answers[0])
  if (picked === STOP_ANSWER) {
    return { kind: "stop", reason: "the operator chose to stop" }
  }
  const target = pending.candidates.find((candidate) => candidate === picked)
  if (!target) {
    return { kind: "stop", reason: `unrecognised answer "${answers[0]}"` }
  }
  return {
    kind: "switch",
    target,
    sourceAccount: pending.sourceAccount,
    ...(pending.failedAccount ? { failedAccount: pending.failedAccount } : {}),
    ...(pending.reason ? { reason: pending.reason } : {}),
    resetsAt: pending.resetsAt,
  }
}

/**
 * Take the operator's answer to a failover form out of this turn's prompt.
 * Anything that is not one of the offered accounts, including a dismissal and
 * unrecognised custom text, is a `stop`: the turn then ends the way the
 * rate-limit error ends it today.
 */
export function consumeAccountFailoverAnswer(
  sessionKey: string,
  prompt: Array<{ role: string; content?: unknown }>,
  /**
   * The form this model would offer now, for an answer whose form was asked
   * by an earlier opencode process. The pending entry lives in memory, so a
   * restart between the form and the answer lost it and the pick was replayed
   * to Claude as stray text (measured 2026-09-23). Only the newest message is
   * read with it, so an old answer further up the history never fires again.
   */
  fallback?: { sourceAccount: string; failedAccount?: string; candidates: readonly string[] },
): AccountFailoverAnswer | null {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (!Array.isArray(msg.content)) continue

    for (const part of msg.content as any[]) {
      if (part?.type !== "tool-result" || typeof part.toolCallId !== "string") {
        continue
      }
      const key = pendingKey(sessionKey, part.toolCallId)
      const pending = pendingQuestions.get(key)
      if (!pending) continue

      pendingQuestions.delete(key)
      return classify(pending, part)
    }
  }

  const last = prompt[prompt.length - 1]
  if (fallback && fallback.candidates.length > 0 && Array.isArray(last?.content)) {
    const orphan = (last.content as any[]).find(
      (part) =>
        part?.type === "tool-result" &&
        typeof part.toolCallId === "string" &&
        part.toolCallId.startsWith(ACCOUNT_FAILOVER_TOOL_CALL_PREFIX),
    )
    if (orphan) {
      return classify(
        {
          sourceAccount: normalizeAccountName(fallback.sourceAccount || DEFAULT_ACCOUNT),
          ...(fallback.failedAccount
            ? { failedAccount: normalizeAccountName(fallback.failedAccount) }
            : {}),
          candidates: fallback.candidates.map((c) => normalizeAccountName(c)),
        },
        orphan,
      )
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Transcript handling
// ---------------------------------------------------------------------------

/**
 * The note the form's switch leaves at the top of the turn it moved. It says
 * which of the two ways the conversation arrived, as the automatic switch's
 * does: carried across and continued, or replayed into a fresh session
 * (h #g218). Until (h #g257) it always said "replayed", which stopped being
 * true when the carry shipped, and always said "out of usage", which a form
 * opened on an expired login is not.
 */
export function formatFailoverNote(input: {
  /** The account that failed. */
  sourceAccount: string
  target: string
  resetsAt?: number
  /** `describeAccountBlock`, when the account was blocked rather than limited. */
  reason?: string
  carried: boolean
}): string {
  const resets = describeReset(input.resetsAt)
  const arrival = input.carried
    ? "The conversation continues where it stopped."
    : "The conversation is replayed into a fresh Claude session there."
  return `\n${FAILOVER_MARKER} "${input.sourceAccount}" ${
    input.reason ?? "is out of usage"
  }, so this conversation continues on "${input.target}" ${
    resets ? `until ${resets}` : "until opencode restarts"
  }. ${arrival}\n`
}

/**
 * The note an automatic switch leaves at the top of the turn it moved. Same
 * marker as the form's switch note, so a rebuilt transcript strips it the same
 * way; its own wording, because nobody picked anything, and because the
 * operator should know which of the two ways the conversation arrived
 * (h #g218): carried across and continued, or replayed into a fresh session.
 */
export function formatAutoFailoverNote(input: {
  failedAccount: string
  target: string
  resetsAt?: number
  /** `describeAccountBlock`, when the account was blocked rather than limited. */
  reason?: string
  carried: boolean
}): string {
  const resets = describeReset(input.resetsAt)
  const arrival = input.carried
    ? "The conversation continues where it stopped."
    : "The conversation is replayed into a fresh Claude session there."
  return `\n${FAILOVER_MARKER} "${input.failedAccount}" ${
    input.reason ?? "is out of usage"
  }, so this turn moved to "${input.target}" automatically and stays there until ${
    resets ?? "opencode restarts"
  }. ${arrival}\n`
}

export function formatFailoverStopNote(reason: string): string {
  return `\n${FAILOVER_MARKER} Staying on this account (${reason}). The turn ends here; the usage limit is unchanged.\n`
}

function isFailoverPart(part: any): boolean {
  if (!part || typeof part.toolCallId !== "string") return false
  if (part.type !== "tool-call" && part.type !== "tool-result") return false
  // The extra-usage gate's form (h #g342) is the same kind of exchange:
  // Claude never issued the call and never saw the answer.
  return (
    part.toolCallId.startsWith(ACCOUNT_FAILOVER_TOOL_CALL_PREFIX) ||
    part.toolCallId.startsWith(EXTRA_USAGE_GATE_TOOL_CALL_PREFIX)
  )
}

/**
 * Remove the failover dialog from a transcript: the synthetic `question`
 * tool-call and the `tool-result` carrying the answer. Claude never issued
 * that call and never saw that result, so replaying either would hand a
 * fresh session a conversation it cannot make sense of. Messages left with no
 * content at all are dropped rather than replayed empty.
 */
export function stripAccountFailoverParts(prompt: Prompt): Prompt {
  let changed = false
  const out = [] as unknown as Prompt

  for (const message of prompt) {
    const content = (message as { content?: unknown }).content
    if (!Array.isArray(content) || !content.some(isFailoverPart)) {
      out.push(message)
      continue
    }
    changed = true
    const kept = content.filter((part: any) => !isFailoverPart(part))
    if (kept.length === 0) continue
    out.push({ ...message, content: kept } as typeof message)
  }

  return changed ? out : prompt
}

/**
 * What the target account is told on arrival. Two wordings, because the two
 * arrivals are genuinely different conversations to be in: a fresh session
 * reads the thread as replayed text above this message, while a session whose
 * transcript was carried across (`crossAccountResume`, h #g218) IS the
 * conversation and must not be told it is starting over.
 */
export function failoverContinuationText(target: string, resumed = false): string {
  return [
    resumed
      ? `The Claude account this conversation was running on hit its usage limit, so it has been moved to the "${target}" account. This is the same conversation, continued: everything you already know still stands.`
      : `The Claude account this conversation was running on hit its usage limit, so it has been moved to the "${target}" account and you are now in a fresh Claude session. The conversation so far is above.`,
    "Continue the task from where it stopped: do not start over, do not re-plan, and do not repeat work that is already done.",
    "Do not mention the account switch unless you are asked about it.",
  ].join(" ")
}

/**
 * The prompt the target account is given: the conversation with the failover
 * dialog removed, plus one user message telling the session what happened and
 * to carry on. With `resumed`, the thread above is never sent at all (the
 * caller leaves `includeHistoryContext` off), so that last message is the
 * whole of this turn's input and the carried transcript supplies the rest.
 */
export function buildFailoverContinuationPrompt(
  prompt: Prompt,
  target: string,
  resumed = false,
): Prompt {
  const stripped = stripAccountFailoverParts(prompt)
  return [
    ...stripped,
    {
      role: "user",
      content: [{ type: "text", text: failoverContinuationText(target, resumed) }],
    },
  ] as Prompt
}

/** Epoch ms a limit resets at, from whichever field the CLI filled in. */
export function failoverUntil(
  resetsAt: number | undefined,
): number | undefined {
  return resetsAtToMs(resetsAt)
}
