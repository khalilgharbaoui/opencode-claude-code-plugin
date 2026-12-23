/**
 * The server half of `apiCredits` (h #g343): what an API-key account spent of
 * its monthly API credit this cycle, counted from the account's own Claude
 * Code transcripts and priced per call, written to the store
 * (`src/api-credit.ts`) for the sidebar and `/claude-code-doctor`.
 *
 * Off unless the operator configures `apiCredits`, display only, and it never
 * changes a turn: a turn's only contact with it is a map lookup at the
 * `system`/`init` frame (its `apiKeySource`), at each API call and at the
 * `result` (a refresh scheduled), and every read happens on a timer, off the
 * turn.
 *
 * ## Counting a call once
 *
 * Every API call Claude Code makes is written into the session's transcript
 * (`<configDir>/projects/<encoded cwd>/<session>.jsonl`, subagent transcripts
 * beside it), one record per content block, each repeating the call's final
 * usage (`TurnUsageAccumulator`, h #g174). So a call is counted once per
 * `message.id` across every file, which also covers a same-account fork: a
 * `--fork-session` copies its parent's records, ids included. A `<synthetic>`
 * all-zero record (a login error, a limit) is not a call (`isApiCallRecord`).
 * Each call is priced with `apiCallCostUsd`, the list price the CLI's own
 * `cost-state` agrees with to the digit (h #g208); a model the catalog cannot
 * price is counted as unpriced and makes the figure an upper bound.
 *
 * ## What is not this account's
 *
 * A carried copy (`carryTranscriptToAccount`, h #g218) brings another
 * account's calls into this config dir, billed to that other account, and no
 * record says so. The carry leaves a mark for every file it makes
 * (`src/carry-marks.ts`, h #g358), and a call counts only when its record is
 * later than its file's mark. A conversation that left this account and came
 * back is a new file here, marked whole; the calls it made here before are
 * counted from the older file it left behind.
 *
 * A file with no mark is judged by its birth time, as every file was before
 * h #g358. That is right for the one kind of copy the plugin does not make: a
 * `--fork-session` of a carried conversation, which Claude Code writes as a
 * new file with the copied records' own, older times. It is wrong for a carry
 * made before the marks existed: opencode's Bun clones a file over 128 KiB,
 * a clone keeps the source's birth time, and the other account's calls count
 * until the cycle ends or a Console balance is set. A filesystem that records
 * no birth time (Node then reports 0, or the change time) counts every
 * record of an unmarked file.
 *
 * ## Reading
 *
 * Incrementally, forwards only, the way `TranscriptCursor` does: a byte offset
 * per file, an incomplete trailing line or UTF-8 sequence held back for the
 * next read, and a file that shrank or was replaced (another `dev:ino`) read
 * again from its start, its calls deduplicated by id. Once at startup, for the
 * files modified since the cycle began, then while a turn runs on such an
 * account (at its first API call and every `TURN_REFRESH_MS` after, h #g358),
 * then after its `result` (debounced, so Claude Code has written the turn's
 * last records). A call's first record already holds its final usage, so a
 * read in the middle of a turn counts it right.
 * Async, a chunk at a time, so a large transcript never holds the event loop.
 */
import { readFileSync } from "node:fs"
import { open, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { StringDecoder } from "node:string_decoder"

import { DEFAULT_ACCOUNT, expandHome, normalizeAccountName, resolveAccounts } from "./accounts.js"
import { accountTierConfigDir } from "./account-tier.js"
import {
  MAX_API_CREDIT_USD,
  creditCycle,
  figureFromCalls,
  keepApiCreditFigures,
  readApiCreditStore,
  recordApiCreditLogin,
  writeApiCreditFigure,
  type ApiCreditCall,
  type ApiCreditCalibration,
  type ApiCreditFigure,
  type ApiCreditLoginKind,
} from "./api-credit.js"
import { readCarryMark } from "./carry-marks.js"
import { isApiCallRecord } from "./claude-session-bun.js"
import { log } from "./logger.js"
import { apiCallCostUsd } from "./models.js"

/** One account's configured entry, validated. */
export interface ApiCreditSetting {
  grantUsd?: number
  renewalDay?: number
  calibration?: ApiCreditCalibration
}

/** A setting the plugin could not use, said once per process. */
export interface ApiCreditSettingProblem {
  account: string
  field: string
  reason: string
}

/** What the plugin read about a configured claude.ai login, for the prefill. */
export interface PlanLogin {
  account: string
  organizationType?: string
  rateLimitTier?: string
  /** Epoch ms the subscription started, `oauthAccount.subscriptionCreatedAt`. */
  subscriptionCreatedAt?: number
}

/** Why a configured account shows no line. Kebab tokens: the bundle reads them as enums. */
export type ApiCreditRefusal = "no-grant" | "no-renewal-day" | "not-an-api-key" | "no-credential"

export interface ApiCreditPlan {
  account: string
  configDir: string
  grantUsd?: number
  renewalDay?: number
  calibration?: ApiCreditCalibration
  /** The settings filled in from the operator's one Max login. */
  prefilled: Array<"grantUsd" | "renewalDay">
  /** The account the prefill read, when there was exactly one Max login. */
  prefillFrom?: string
  /** Why the grant or the renewal day could not be prefilled, when one is missing. */
  prefillReason?: string
  /** Set when the plan cannot show a line at all. */
  refused?: ApiCreditRefusal
}

/** The plans and the problems one `apiCredits` value resolves to. */
export interface ApiCreditResolution {
  plans: ApiCreditPlan[]
  problems: ApiCreditSettingProblem[]
}

/** The grant each claude.ai plan comes with, where the plugin can tell the plan apart. */
const MAX_5X_TIER = "default_claude_max_5x"
const MAX_ORGANIZATION = "claude_max"
/** Anthropic's credit table: Max $100. Ultra ($200) and Team (per seat) need `grantUsd`. */
const MAX_PLAN_GRANT_USD = 100

/** How long after a `result` the ledger reads, so the turn's last records are on disk. */
export const RESULT_SETTLE_MS = 1000
/** While a turn runs, the ledger reads this long after its last read at the soonest. */
export const TURN_REFRESH_MS = 30_000
/** Transcripts a scan looks at, at most, and how deep it walks. */
const MAX_TRANSCRIPTS = 50_000
const MAX_WALK_DEPTH = 6
/** Calls one account's cycle may hold, at most. */
const MAX_CALLS = 500_000
const READ_CHUNK_BYTES = 1 << 20
/** A Console balance read later than this is a clock or a typo, not a reading. */
const FUTURE_SLACK_MS = 5 * 60 * 1000

const SETTING_FIELDS = new Set(["grantUsd", "renewalDay", "consoleBalanceUsd", "consoleBalanceAt"])
const FIELD_TOKEN = /^[A-Za-z]{1,32}$/

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isAmount(value: unknown, positive: boolean): value is number {
  return finite(value) && (positive ? value > 0 : value >= 0) && value <= MAX_API_CREDIT_USD
}

function parseTime(value: unknown): number | undefined {
  if (finite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms)) return ms
  }
  return undefined
}

/**
 * `apiCredits`: `{ "<account>": true | { grantUsd?, renewalDay?,
 * consoleBalanceUsd?, consoleBalanceAt? } }`, keyed by a configured account
 * (`default` on an install with no `accounts`). An entry turns the line on for
 * that account; `false` leaves it off. Every unusable value is dropped and
 * reported, never thrown: `grantUsd` a positive amount, `renewalDay` a whole
 * day 1 to 31, `consoleBalanceUsd` an amount of zero or more, and
 * `consoleBalanceAt` (ISO 8601 or epoch ms, not in the future) only together.
 */
export function resolveApiCreditSettings(
  value: unknown,
  accounts: readonly string[],
  now: number = Date.now(),
): { entries: Map<string, ApiCreditSetting>; problems: ApiCreditSettingProblem[] } {
  const entries = new Map<string, ApiCreditSetting>()
  const problems: ApiCreditSettingProblem[] = []
  if (value === undefined || value === null || value === false) return { entries, problems }
  if (typeof value !== "object" || Array.isArray(value)) {
    problems.push({ account: "all", field: "apiCredits", reason: "not-an-object" })
    return { entries, problems }
  }
  const configured = new Set(accounts)
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    const account = normalizeAccountName(key)
    if (raw === false || raw === null || raw === undefined) continue
    if (!account || !configured.has(account)) {
      problems.push({ account: account || "unknown", field: "apiCredits", reason: "unknown-account" })
      continue
    }
    if (raw === true) {
      entries.set(account, {})
      continue
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
      problems.push({ account, field: "apiCredits", reason: "not-an-object" })
      continue
    }
    const entry = raw as Record<string, unknown>
    const setting: ApiCreditSetting = {}
    for (const field of Object.keys(entry)) {
      if (!SETTING_FIELDS.has(field)) {
        problems.push({ account, field: FIELD_TOKEN.test(field) ? field : "unknown", reason: "unknown-field" })
      }
    }
    if (entry.grantUsd !== undefined) {
      if (isAmount(entry.grantUsd, true)) setting.grantUsd = entry.grantUsd
      else problems.push({ account, field: "grantUsd", reason: "not-a-positive-amount" })
    }
    if (entry.renewalDay !== undefined) {
      if (finite(entry.renewalDay) && Number.isInteger(entry.renewalDay) && entry.renewalDay >= 1 && entry.renewalDay <= 31) {
        setting.renewalDay = entry.renewalDay
      } else {
        problems.push({ account, field: "renewalDay", reason: "not-a-day-of-the-month" })
      }
    }
    const hasBalance = entry.consoleBalanceUsd !== undefined
    const hasAt = entry.consoleBalanceAt !== undefined
    if (hasBalance || hasAt) {
      const balance = isAmount(entry.consoleBalanceUsd, false) ? entry.consoleBalanceUsd : undefined
      const at = parseTime(entry.consoleBalanceAt)
      if (hasBalance && balance === undefined) {
        problems.push({ account, field: "consoleBalanceUsd", reason: "not-an-amount" })
      } else if (hasAt && at === undefined) {
        problems.push({ account, field: "consoleBalanceAt", reason: "not-a-time" })
      } else if (!hasAt) {
        problems.push({ account, field: "consoleBalanceAt", reason: "needs-both" })
      } else if (!hasBalance) {
        problems.push({ account, field: "consoleBalanceUsd", reason: "needs-both" })
      } else if (at !== undefined && at > now + FUTURE_SLACK_MS) {
        problems.push({ account, field: "consoleBalanceAt", reason: "in-the-future" })
      } else if (balance !== undefined && at !== undefined) {
        setting.calibration = { balanceUsd: balance, at }
      }
    }
    entries.set(account, setting)
  }
  return { entries, problems }
}

/**
 * What the operator's claude.ai logins say about the plan that funds the API
 * credit, used only where a setting is missing and only when it is
 * unambiguous: exactly one configured login on a Max plan. Its grant is $100
 * only on the Max 5x tier, the one tier Anthropic's credit table names
 * outright (Max $100); a Max login on another tier may be Ultra ($200), so the
 * grant is left to the operator there. Team logins do not count: Team credits
 * are claimed by the team's owner, per seat.
 *
 * The renewal day is the local day of the month its subscription started, and
 * that is an ASSUMPTION (h #g358): the one login compared with the Console
 * started on the 26th while its credit runs out on the 3rd, and nothing the
 * CLI stores locally names the plan's billing day. It is kept because without
 * a day there is no line at all, and every place that shows a figure resting
 * on it says so with a `~` (`assumedParts`) until the operator sets the day.
 */
export function planPrefill(logins: readonly PlanLogin[]): {
  from?: string
  grantUsd?: number
  renewalDay?: number
  grantReason?: string
  renewalReason?: string
  reason?: string
} {
  const max = logins.filter((login) => login.organizationType === MAX_ORGANIZATION)
  if (max.length === 0) return { reason: "no-max-login" }
  if (max.length > 1) return { reason: "several-max-logins" }
  const login = max[0]
  const out: ReturnType<typeof planPrefill> = { from: login.account }
  if (login.rateLimitTier === MAX_5X_TIER) out.grantUsd = MAX_PLAN_GRANT_USD
  else out.grantReason = "max-tier-amount-unknown"
  if (finite(login.subscriptionCreatedAt)) out.renewalDay = new Date(login.subscriptionCreatedAt).getDate()
  else out.renewalReason = "no-subscription-date"
  return out
}

/**
 * The three fields of a login's `oauthAccount` the prefill needs, and nothing
 * else: the same block holds the account's email, uuids and organization
 * name, which are never read (as `src/account-tier.ts` reads its two). The
 * default account falls back to the legacy `~/.claude.json`, as the tier does.
 */
export function readPlanLogin(account: string, configDir: string): PlanLogin {
  const candidates = [join(configDir, ".claude.json")]
  if (account === DEFAULT_ACCOUNT) candidates.push(expandHome("~/.claude.json"))
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown
      const oauth =
        parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).oauthAccount : undefined
      if (!oauth || typeof oauth !== "object") continue
      const record = oauth as Record<string, unknown>
      const created = typeof record.subscriptionCreatedAt === "string" ? Date.parse(record.subscriptionCreatedAt) : NaN
      return {
        account,
        ...(typeof record.organizationType === "string" ? { organizationType: record.organizationType } : {}),
        ...(typeof record.organizationRateLimitTier === "string" ? { rateLimitTier: record.organizationRateLimitTier } : {}),
        ...(Number.isFinite(created) ? { subscriptionCreatedAt: created } : {}),
      }
    } catch {
      // Missing, unreadable, or half-written: no facts from this file.
    }
  }
  return { account }
}

/**
 * Every configured `apiCredits` entry as a plan: its settings, what the one
 * Max login filled in, and why it cannot show a line when it cannot.
 */
export function resolveApiCredits(
  options: { apiCredits?: unknown; accounts?: unknown } | undefined,
  deps: {
    now?: number
    configDirFor?: (account: string) => string
    planLogin?: (account: string, configDir: string) => PlanLogin
  } = {},
): ApiCreditResolution {
  const accounts = resolveAccounts(options?.accounts) ?? [DEFAULT_ACCOUNT]
  const { entries, problems } = resolveApiCreditSettings(options?.apiCredits, accounts, deps.now)
  if (entries.size === 0) return { plans: [], problems }
  const configDirFor = deps.configDirFor ?? accountTierConfigDir
  const readLogin = deps.planLogin ?? readPlanLogin
  let prefill: ReturnType<typeof planPrefill> | undefined
  const prefillFor = () => {
    prefill ??= planPrefill(accounts.map((account) => readLogin(account, configDirFor(account))))
    return prefill
  }
  const plans: ApiCreditPlan[] = []
  for (const [account, setting] of entries) {
    const plan: ApiCreditPlan = { account, configDir: configDirFor(account), prefilled: [] }
    if (setting.calibration) plan.calibration = setting.calibration
    plan.grantUsd = setting.grantUsd
    plan.renewalDay = setting.renewalDay
    if (plan.grantUsd === undefined || plan.renewalDay === undefined) {
      const filled = prefillFor()
      if (filled.from) plan.prefillFrom = filled.from
      if (plan.grantUsd === undefined && filled.grantUsd !== undefined) {
        plan.grantUsd = filled.grantUsd
        plan.prefilled.push("grantUsd")
      }
      if (plan.renewalDay === undefined && filled.renewalDay !== undefined) {
        plan.renewalDay = filled.renewalDay
        plan.prefilled.push("renewalDay")
      }
      if (plan.grantUsd === undefined) {
        plan.refused = "no-grant"
        plan.prefillReason = filled.reason ?? filled.grantReason
      } else if (plan.renewalDay === undefined) {
        plan.refused = "no-renewal-day"
        plan.prefillReason = filled.reason ?? filled.renewalReason
      }
    }
    if (plan.grantUsd === undefined) delete plan.grantUsd
    if (plan.renewalDay === undefined) delete plan.renewalDay
    plans.push(plan)
  }
  return { plans, problems }
}

/** How an `apiKeySource` reads: anything but `oauth` and `none` is a key. */
export function loginKindOf(apiKeySource: string | undefined): ApiCreditLoginKind | undefined {
  if (!apiKeySource) return undefined
  if (apiKeySource === "oauth") return "subscription"
  if (apiKeySource === "none") return "none"
  return "api-key"
}

interface FileCursor {
  /** `dev:ino` the offset belongs to. */
  id: string
  offset: number
  partial: string
  decoder: StringDecoder
  /** The file's birth, in fractional epoch ms; null where the filesystem has none. */
  birthMs: number | null
  /** Records at or before this are not this account's: the file's carry mark, else its birth. */
  notBefore: number | null
}

interface AccountState {
  plan: ApiCreditPlan
  files: Map<string, FileCursor>
  calls: Map<string, ApiCreditCall>
  cycleStart: number
  login?: ApiCreditLoginKind
  running: Promise<void> | null
  again: boolean
  timer?: ReturnType<typeof setTimeout>
  /** When `timer` fires, and when the last read began, on the wall clock. */
  timerDue: number
  lastReadStarted: number
  /** The figure this process last wrote, for "nothing changed, write nothing". */
  written?: ApiCreditFigure
  /** Transcripts the last scan looked at. */
  transcriptsSeen: number
  lastScanAt?: number
}

let states = new Map<string, AccountState>()
let problemsSeen: ApiCreditSettingProblem[] = []
let configuredSignature = ""
let configured = false
const warned = new Set<string>()
/** The ledger's clock: `Date.now`, or a test's. */
let clock: () => number = Date.now
let turnRefreshMs = TURN_REFRESH_MS

/** Whether a plan can show a line before anything is known about its login. */
function showable(state: AccountState): boolean {
  return !state.plan.refused && (state.login === undefined || state.login === "api-key")
}

/** The plan's refusal, or the one its login adds. */
export function refusalOf(plan: ApiCreditPlan, login: ApiCreditLoginKind | undefined): ApiCreditRefusal | undefined {
  if (plan.refused) return plan.refused
  if (login === "subscription") return "not-an-api-key"
  if (login === "none") return "no-credential"
  return undefined
}

/**
 * Start (or restart) the ledger from the provider's settings, at startup on
 * both majors, beside `registerSidebarAccounts`. A second pass with the same
 * settings changes nothing (opencode 2 runs its provider transform more than
 * once). Never throws.
 */
export function configureApiCreditLedger(
  options: { apiCredits?: unknown; accounts?: unknown } | undefined,
  deps: Parameters<typeof resolveApiCredits>[1] & { clock?: () => number } = {},
): void {
  try {
    if (deps.clock) clock = deps.clock
    const resolution = resolveApiCredits(options, { ...deps, now: deps.now ?? clock() })
    const signature = JSON.stringify(resolution)
    if (configured && signature === configuredSignature) return
    configured = true
    configuredSignature = signature
    for (const state of states.values()) if (state.timer) clearTimeout(state.timer)
    states = new Map()
    problemsSeen = resolution.problems
    for (const problem of resolution.problems) {
      const key = `${problem.account}:${problem.field}:${problem.reason}`
      if (warned.has(key)) continue
      warned.add(key)
      log.warn("ignoring an apiCredits setting", { ...problem })
    }
    const stored = readApiCreditStore().logins
    for (const plan of resolution.plans) {
      const state: AccountState = {
        plan,
        files: new Map(),
        calls: new Map(),
        cycleStart: 0,
        login: stored.get(plan.account)?.kind,
        running: null,
        again: false,
        timerDue: 0,
        lastReadStarted: 0,
        transcriptsSeen: 0,
      }
      states.set(plan.account, state)
      const refused = refusalOf(plan, state.login)
      if (refused) {
        const key = `${plan.account}:${refused}`
        if (!warned.has(key) && plan.refused) {
          warned.add(key)
          log.warn("the apiCredits line for this account is off", {
            account: plan.account,
            reason: refused,
            ...(plan.prefillReason ? { source: plan.prefillReason } : {}),
          })
        }
        continue
      }
    }
    keepApiCreditFigures(new Set([...states.values()].filter(showable).map((state) => state.plan.account)))
    for (const state of states.values()) if (showable(state)) void runRefresh(state)
  } catch (err) {
    log.debug("could not start the api credit ledger", { error: String(err) })
  }
}

/**
 * The `system`/`init` frame of a turn on `account` said how it logs in. A
 * subscription or no credential turns its line off, an API key turns it (back)
 * on; recorded so a restart remembers. Two map lookups when nothing changed.
 */
export function noteApiCreditLogin(account: string, apiKeySource: string | undefined): void {
  const state = states.get(account)
  if (!state) return
  const kind = loginKindOf(apiKeySource)
  if (!kind || kind === state.login) return
  state.login = kind
  // The store drops the figure for anything but a key, so the next one is
  // written whatever this process wrote before.
  state.written = undefined
  try {
    recordApiCreditLogin(account, kind)
    log.info("api credit ledger read how the account logs in", { account, login: kind })
    if (kind === "api-key" && !state.plan.refused) scheduleRefresh(state, RESULT_SETTLE_MS)
  } catch (err) {
    log.debug("could not record how the account logs in", { error: String(err) })
  }
}

/** A `result` arrived on `account`: read its transcripts once the turn settles. */
export function noteApiCreditResult(account: string): void {
  const state = states.get(account)
  if (!state || !showable(state)) return
  scheduleRefresh(state, RESULT_SETTLE_MS)
}

/**
 * An API call arrived in a running turn on `account`: read its transcripts,
 * at most every `TURN_REFRESH_MS`, so a long turn does not leave the figure
 * standing still until its `result` (h #g358). A map lookup unless
 * `apiCredits` names the account, and one more check while a read is due.
 */
export function noteApiCreditCall(account: string): void {
  const state = states.get(account)
  if (!state || state.timer || !showable(state)) return
  const sinceLast = Date.now() - state.lastReadStarted
  // A clock set back must not hold the next read off for longer than a turn's own pace.
  const wait = sinceLast < 0 ? turnRefreshMs : turnRefreshMs - sinceLast
  scheduleRefresh(state, Math.max(RESULT_SETTLE_MS, wait))
}

function scheduleRefresh(state: AccountState, delayMs: number): void {
  const due = Date.now() + delayMs
  if (state.timer) {
    if (state.timerDue <= due) return
    // A `result` while the turn's next read is still far off: read sooner.
    clearTimeout(state.timer)
  }
  state.timerDue = due
  state.timer = setTimeout(() => {
    state.timer = undefined
    void runRefresh(state)
  }, delayMs)
  state.timer.unref?.()
}

function runRefresh(state: AccountState): Promise<void> {
  if (state.running) {
    state.again = true
    return state.running
  }
  state.running = (async () => {
    do {
      state.again = false
      state.lastReadStarted = Date.now()
      try {
        await scanAccount(state)
        publish(state)
      } catch (err) {
        log.debug("api credit ledger could not read the transcripts", { account: state.plan.account, error: String(err) })
      }
    } while (state.again && states.get(state.plan.account) === state)
  })().finally(() => {
    state.running = null
  })
  return state.running
}

/** Read every transcript this account wrote to since its cycle began, then publish. For tests and the doctor. */
export async function refreshApiCredit(account: string): Promise<ApiCreditFigure | undefined> {
  const state = states.get(account)
  if (!state || !showable(state)) return undefined
  if (state.timer) {
    clearTimeout(state.timer)
    state.timer = undefined
  }
  await runRefresh(state)
  return state.written
}

async function listTranscripts(root: string): Promise<string[]> {
  const out: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH || out.length >= MAX_TRANSCRIPTS) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_TRANSCRIPTS) return
      const path = join(dir, entry.name)
      // Directories and plain files only: a symlink is nothing Claude Code
      // writes here, and following one could walk out of the tree or loop.
      if (entry.isDirectory()) await walk(path, depth + 1)
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path)
    }
  }
  await walk(root, 0)
  return out
}

/**
 * A file's birth in fractional epoch ms, or null where the filesystem keeps
 * none: Node then reports 0, or the change time itself (libuv without statx).
 */
function usableBirth(stats: { birthtimeNs: bigint; ctimeNs: bigint }): number | null {
  if (stats.birthtimeNs <= 0n || stats.birthtimeNs === stats.ctimeNs) return null
  return Number(stats.birthtimeNs) / 1e6
}

async function scanAccount(state: AccountState): Promise<void> {
  const now = clock()
  const { plan } = state
  if (plan.renewalDay === undefined) return
  const cycle = creditCycle(plan.renewalDay, now)
  if (cycle.start !== state.cycleStart) {
    // A new cycle: the calls of the one before no longer count. The files'
    // offsets stay, since what was read was read.
    for (const [key, call] of state.calls) if (call.at < cycle.start) state.calls.delete(key)
    state.cycleStart = cycle.start
  }
  const files = await listTranscripts(join(plan.configDir, "projects"))
  state.transcriptsSeen = files.length
  for (const file of files) {
    if (states.get(plan.account) !== state) return
    await readTranscript(state, file, cycle.start)
  }
  state.lastScanAt = now
}

async function readTranscript(state: AccountState, path: string, cycleStart: number): Promise<void> {
  let stats
  try {
    stats = await stat(path, { bigint: true })
  } catch {
    return
  }
  const id = `${stats.dev}:${stats.ino}`
  const size = Number(stats.size)
  let cursor = state.files.get(path)
  if (cursor && (cursor.id !== id || size < cursor.offset)) {
    // Replaced or truncated: read again from the start; the calls already
    // counted stay counted, and the ids keep them from counting twice.
    cursor = undefined
    state.files.delete(path)
  }
  if (!cursor) {
    // Nothing written since the cycle began cannot hold one of its calls.
    if (Number(stats.mtimeMs) < cycleStart) return
    cursor = { id, offset: 0, partial: "", decoder: new StringDecoder("utf8"), birthMs: usableBirth(stats), notBefore: null }
    state.files.set(path, cursor)
  }
  if (size <= cursor.offset) return
  // Asked at every read, because a carry writes its mark again after the copy.
  cursor.notBefore = (await readCarryMark(path)) ?? cursor.birthMs
  let handle
  try {
    handle = await open(path, "r")
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, size - cursor.offset))
    // Bounded by the size that was stat'd: anything written past it is the
    // next read's, which the held-back partial line already assumes.
    while (cursor.offset < size) {
      const want = Math.min(buffer.length, size - cursor.offset)
      const { bytesRead } = await handle.read(buffer, 0, want, cursor.offset)
      if (bytesRead <= 0) break
      cursor.offset += bytesRead
      ingest(state, cursor, cursor.decoder.write(buffer.subarray(0, bytesRead)), cycleStart)
    }
  } catch {
    // A failed read leaves the offset where the last good one put it.
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function ingest(state: AccountState, cursor: FileCursor, text: string, cycleStart: number): void {
  if (!text) return
  cursor.partial += text
  let start = 0
  for (;;) {
    const newline = cursor.partial.indexOf("\n", start)
    if (newline === -1) break
    countLine(state, cursor, cursor.partial.slice(start, newline), cycleStart)
    start = newline + 1
  }
  if (start > 0) cursor.partial = cursor.partial.slice(start)
}

function countLine(state: AccountState, cursor: FileCursor, line: string, cycleStart: number): void {
  // Only assistant records can be calls; skipping the parse of every other
  // line is most of what a long transcript costs.
  if (!line.includes('"assistant"')) return
  let record: any
  try {
    record = JSON.parse(line)
  } catch {
    return
  }
  if (!isApiCallRecord(record)) return
  const at = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : NaN
  if (!Number.isFinite(at) || at < cycleStart) return
  // Brought here by a copy, so made on another account or counted from its source.
  if (cursor.notBefore !== null && at <= cursor.notBefore) return
  const id = record.message?.id
  const key = typeof id === "string" && id ? id : typeof record.uuid === "string" && record.uuid ? `uuid:${record.uuid}` : null
  if (!key || state.calls.has(key) || state.calls.size >= MAX_CALLS) return
  state.calls.set(key, { at, cost: apiCallCostUsd(record.message?.model, record.message?.usage) })
}

function sameFigure(a: ApiCreditFigure | undefined, b: ApiCreditFigure): boolean {
  if (!a) return false
  return (
    a.grantUsd === b.grantUsd &&
    a.leftUsd === b.leftUsd &&
    a.spentUsd === b.spentUsd &&
    a.calls === b.calls &&
    a.unpriced === b.unpriced &&
    a.renewalDay === b.renewalDay &&
    a.cycleStart === b.cycleStart &&
    a.resetsAt === b.resetsAt &&
    a.calibratedAt === b.calibratedAt
  )
}

function publish(state: AccountState): void {
  const { plan } = state
  if (states.get(plan.account) !== state || !showable(state)) return
  if (plan.grantUsd === undefined || plan.renewalDay === undefined) return
  const figure = figureFromCalls(
    state.calls.values(),
    {
      grantUsd: plan.grantUsd,
      renewalDay: plan.renewalDay,
      ...(plan.calibration ? { calibration: plan.calibration } : {}),
      prefilled: plan.prefilled,
    },
    clock(),
  )
  if (sameFigure(state.written, figure)) return
  state.written = figure
  writeApiCreditFigure(plan.account, figure)
  log.info("api credit figure updated", {
    account: plan.account,
    calls: figure.calls,
    unpriced: figure.unpriced,
    spentUsd: figure.spentUsd,
    leftUsd: figure.leftUsd,
    transcripts: state.transcriptsSeen,
  })
}

export interface ApiCreditAccountSnapshot {
  account: string
  plan: ApiCreditPlan
  login?: ApiCreditLoginKind
  /** Why no line is shown, or undefined when it is. */
  refused?: ApiCreditRefusal
  figure?: ApiCreditFigure
  transcripts: number
  lastScanAt?: number
}

export interface ApiCreditSnapshot {
  /** Whether `apiCredits` named any account at all, valid or not. */
  configured: boolean
  accounts: ApiCreditAccountSnapshot[]
  problems: ApiCreditSettingProblem[]
}

/** What `/claude-code-doctor` prints: read-only, it schedules nothing. */
export function snapshotApiCredits(): ApiCreditSnapshot {
  const stored = readApiCreditStore().figures
  return {
    configured: states.size > 0 || problemsSeen.length > 0,
    accounts: [...states.values()]
      .map((state) => {
        const refused = refusalOf(state.plan, state.login)
        const figure = state.written ?? stored.get(state.plan.account)
        return {
          account: state.plan.account,
          plan: state.plan,
          ...(state.login ? { login: state.login } : {}),
          ...(refused ? { refused } : {}),
          ...(figure && !refused ? { figure } : {}),
          transcripts: state.transcriptsSeen,
          ...(state.lastScanAt !== undefined ? { lastScanAt: state.lastScanAt } : {}),
        }
      })
      .sort((a, b) => a.account.localeCompare(b.account)),
    problems: [...problemsSeen],
  }
}

/** Test-only: forget every plan, cursor and warning. */
export function _resetApiCreditLedgerForTests(): void {
  for (const state of states.values()) if (state.timer) clearTimeout(state.timer)
  states = new Map()
  problemsSeen = []
  configuredSignature = ""
  configured = false
  warned.clear()
  clock = Date.now
  turnRefreshMs = TURN_REFRESH_MS
}

/** Test-only: how long a running turn waits between two reads. */
export function _setApiCreditTurnRefreshMs(ms: number): void {
  turnRefreshMs = ms
}
