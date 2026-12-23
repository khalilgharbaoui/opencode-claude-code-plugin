/**
 * What an API-key account has left of its API credit, or what it spent
 * (`apiCredits`, h #g343, h #g358): the figure the server half computes from
 * the account's own transcripts (`src/api-credit-ledger.ts`) and the sidebar's
 * `Accounts` section draws (`src/api-credit-sidebar.ts`).
 *
 * ## Why the plugin counts it itself
 *
 * Max, Ultra and Team plans include monthly Claude API credits (Max $100,
 * Ultra $200, Team $20 or $100 per seat pooled up to $500), claimed into one
 * Console organization, spent before purchased credits, and expiring at the
 * cycle's end with no rollover (Anthropic's "API credits for Max, Ultra, and
 * Team plans"). No endpoint returns that balance: measured 2026-12-12, the
 * docs and the Admin API reference have none, no response header carries one,
 * and Claude Code's own `prepaid/credits` route answers only for a claude.ai
 * token's own organization, which an API-key login does not keep. So the
 * plugin counts what the login spent, priced per call at list price.
 *
 * ## What it may say is left
 *
 * Never an assumption (the maintainer, 2026-12-23: "dont assume credit i
 * guess"). The plugin knows what was spent; how much credit there was, when it
 * arrived and when it goes are the operator's to say, off the Console's
 * Billing page. `creditPeriod` picks, in this order:
 *
 *  - **`balance`**: a balance they read (`consoleBalanceUsd` at
 *    `consoleBalanceAt`), minus the calls after it. It holds until the renewal
 *    they named (`renewalDay`), and with no renewal day it is counted down for
 *    good and shown with its age.
 *  - **`grant`**: `grantUsd` minus the calls since the last `renewalDay`. Both
 *    are theirs, but nobody saw this cycle's credit arrive, so it is shown as
 *    unconfirmed until a newer balance is set.
 *  - **`spent`**: neither, so no `left` at all: what was spent this calendar
 *    month in UTC, the period the Console's own Spend limits page uses.
 *
 * A renewal is local midnight on the renewal day; a day past a month's end is
 * that month's last day.
 *
 * ## File and failure
 *
 * `$XDG_STATE_HOME/opencode-claude-code-plugin/api-credit.v2.json`, with the
 * other stores' discipline (h #g197, h #g234, h #g244): merge-on-write so two
 * opencode processes do not erase each other, atomic rename, `0600` in a
 * `0700` directory, bounded, and an unreadable or half-written file is an
 * empty store. It holds account NAMES, dollar amounts, counts, a day of the
 * month, times and whether the account's login is an API key. Never a key,
 * never a path, never a model's output. `v2`, because a process still running
 * a build before h #g358 writes `api-credit.json` after every turn, in another
 * shape and with the figures that entry corrects, and the newest write wins.
 *
 * Imports nothing that logs, because the TUI bundle reads it on the
 * terminal's own thread (h #g193): every function here is silent and never
 * throws.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** What a figure is counted from: a Console balance, the operator's grant, or nothing (spent only). */
export type ApiCreditBasis = "balance" | "grant" | "spent"

/** Calls summed over one period. */
export interface ApiCreditTally {
  /** What the priced ones cost, in dollars. */
  spentUsd: number
  calls: number
  /** Calls the price table could not price (a model the plugin does not know): the cost is at least `spentUsd`. */
  unpriced: number
}

/** One account's figure, as the server half last computed it. The tally is of the calls since `since`. */
export interface ApiCreditFigure extends ApiCreditTally {
  basis: ApiCreditBasis
  /** What is left, in dollars, below zero once more was spent than there was. Never set for `spent`. */
  leftUsd?: number
  /** Epoch ms the count starts at: the balance's reading, the last renewal, or the UTC month. */
  since: number
  /** Epoch ms it ends at: the next renewal, or the UTC month's end. A balance with no renewal day has none. */
  until?: number
  /** The calendar month in UTC, what `spent` shows once a balance has ended. */
  month: ApiCreditTally & { start: number }
  /** The operator's own settings, when they set them. */
  grantUsd?: number
  renewalDay?: number
  /** Epoch ms this figure was computed. */
  computedAt: number
}

/** account -> its figure. */
export type ApiCreditFigures = Map<string, ApiCreditFigure>

/**
 * What the CLI's `system`/`init` frame last said about how an account logs in
 * (`apiKeySource`): an API key, a claude.ai subscription (`oauth`), or no
 * credential at all (`none`). Only an API-key login spends API credit.
 */
export type ApiCreditLoginKind = "api-key" | "subscription" | "none"

export interface ApiCreditLogin {
  kind: ApiCreditLoginKind
  /** Epoch ms an init frame last said so. */
  at: number
}

export type ApiCreditLogins = Map<string, ApiCreditLogin>

/** A settings value the plugin may receive for a calibration point. */
export interface ApiCreditCalibration {
  /** The balance the Console's billing page showed, in dollars. */
  balanceUsd: number
  /** Epoch ms it showed it. */
  at: number
}

/** A call as the ledger keeps it: when it was made and what it cost (null: unpriced). */
export interface ApiCreditCall {
  at: number
  cost: number | null
}

export const MAX_API_CREDIT_ACCOUNTS = 32
/** The largest amount any setting or figure may hold, in dollars. */
export const MAX_API_CREDIT_USD = 1_000_000

const NAME = /^[a-z0-9_-]{1,64}$/
const LOGIN_KINDS: ReadonlySet<string> = new Set(["api-key", "subscription", "none"])

let pathOverride: string | null = null

export function apiCreditStorePath(): string {
  if (pathOverride) return pathOverride
  const stateRoot = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateRoot, "opencode-claude-code-plugin", "api-credit.v2.json")
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

/** Whether `day` is a renewal day: a whole day of the month, 1 to 31. */
export function isRenewalDay(day: unknown): day is number {
  return finite(day) && Number.isInteger(day) && day >= 1 && day <= 31
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate()
}

/** Local midnight of the renewal day in the month `offset` months after `year`/`month`. */
function renewalIn(year: number, month: number, offset: number, renewalDay: number): number {
  const first = new Date(year, month + offset, 1)
  const day = Math.min(renewalDay, daysInMonth(first.getFullYear(), first.getMonth()))
  return new Date(first.getFullYear(), first.getMonth(), day).getTime()
}

/**
 * The billing cycle `now` falls in: from local midnight on the renewal day to
 * local midnight on the next one. A day past a month's end is its last day.
 */
export function creditCycle(renewalDay: number, now: number): { start: number; end: number } {
  const day = isRenewalDay(renewalDay) ? renewalDay : 1
  const today = new Date(now)
  const thisMonth = renewalIn(today.getFullYear(), today.getMonth(), 0, day)
  if (now >= thisMonth) {
    return { start: thisMonth, end: renewalIn(today.getFullYear(), today.getMonth(), 1, day) }
  }
  return { start: renewalIn(today.getFullYear(), today.getMonth(), -1, day), end: thisMonth }
}

/** The calendar month `now` falls in, in UTC: the Console's spend limits reset with it. */
export function utcMonth(now: number): { start: number; end: number } {
  const when = new Date(now)
  return {
    start: Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), 1),
    end: Date.UTC(when.getUTCFullYear(), when.getUTCMonth() + 1, 1),
  }
}

/** What the operator said about an account's credit. Every part is theirs, and none is filled in. */
export interface ApiCreditTerms {
  grantUsd?: number
  renewalDay?: number
  calibration?: ApiCreditCalibration
}

/**
 * What the figure is counted from at `now`, and over which period. A balance
 * read in the future is not used yet; one whose named renewal has passed is
 * over, because the credit it was read from has expired.
 */
export function creditPeriod(terms: ApiCreditTerms, now: number): { basis: ApiCreditBasis; since: number; until?: number } {
  const { grantUsd, renewalDay, calibration } = terms
  if (calibration && calibration.at <= now) {
    if (renewalDay === undefined) return { basis: "balance", since: calibration.at }
    const until = creditCycle(renewalDay, calibration.at).end
    if (now < until) return { basis: "balance", since: calibration.at, until }
  }
  if (grantUsd !== undefined && renewalDay !== undefined) {
    const cycle = creditCycle(renewalDay, now)
    return { basis: "grant", since: cycle.start, until: cycle.end }
  }
  const month = utcMonth(now)
  return { basis: "spent", since: month.start, until: month.end }
}

/** The oldest call a figure at `now` can need: its period's start, or the UTC month's. */
export function countingSince(terms: ApiCreditTerms, now: number): number {
  return Math.min(creditPeriod(terms, now).since, utcMonth(now).start)
}

const emptyTally = (): ApiCreditTally => ({ spentUsd: 0, calls: 0, unpriced: 0 })

function count(tally: ApiCreditTally, call: ApiCreditCall): void {
  tally.calls += 1
  if (call.cost === null) tally.unpriced += 1
  else tally.spentUsd += call.cost
}

const settingsOf = (terms: { grantUsd?: number; renewalDay?: number }) => ({
  ...(terms.grantUsd !== undefined ? { grantUsd: terms.grantUsd } : {}),
  ...(terms.renewalDay !== undefined ? { renewalDay: terms.renewalDay } : {}),
})

/**
 * The figure at `now`, from the calls the ledger kept. A balance is counted
 * down by the calls made after it was read. A call in progress at that moment
 * may be in neither or in both, so it is best read while nothing runs.
 */
export function figureFromCalls(calls: Iterable<ApiCreditCall>, terms: ApiCreditTerms, now: number): ApiCreditFigure {
  const period = creditPeriod(terms, now)
  const month = utcMonth(now)
  const inPeriod = emptyTally()
  const inMonth = emptyTally()
  for (const call of calls) {
    if (call.at >= month.start && call.at < month.end) count(inMonth, call)
    const begun = period.basis === "balance" ? call.at > period.since : call.at >= period.since
    if (begun && (period.until === undefined || call.at < period.until)) count(inPeriod, call)
  }
  const from = period.basis === "balance" ? terms.calibration?.balanceUsd : period.basis === "grant" ? terms.grantUsd : undefined
  return {
    basis: period.basis,
    ...(from !== undefined ? { leftUsd: from - inPeriod.spentUsd } : {}),
    ...inPeriod,
    since: period.since,
    ...(period.until !== undefined ? { until: period.until } : {}),
    month: { start: month.start, ...inMonth },
    ...settingsOf(terms),
    computedAt: now,
  }
}

/**
 * The figure as it stands at `now`. The TUI reads only the store, which the
 * server half writes after a call, so once a period has ended with no call
 * since, nothing was spent in the next one: the operator's grant is whole
 * again (and unconfirmed), or, with nothing to count from, what the UTC month
 * had already spent.
 */
export function currentFigure(figure: ApiCreditFigure, now: number): ApiCreditFigure {
  if (figure.until === undefined || now < figure.until) return figure
  const month = utcMonth(now)
  const kept = figure.month.start === month.start ? figure.month : { start: month.start, ...emptyTally() }
  const settings = settingsOf(figure)
  // The balance is over by now, whatever it was: only the settings decide.
  const period = creditPeriod(settings, now)
  const { start: _start, ...monthTally } = kept
  return {
    basis: period.basis,
    ...(period.basis === "grant" ? { leftUsd: figure.grantUsd, ...emptyTally() } : monthTally),
    since: period.since,
    ...(period.until !== undefined ? { until: period.until } : {}),
    month: kept,
    ...settings,
    computedAt: figure.computedAt,
  }
}

function validTally(value: unknown): ApiCreditTally | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (!finite(raw.spentUsd) || raw.spentUsd < 0 || raw.spentUsd > MAX_API_CREDIT_USD) return null
  if (!finite(raw.calls) || raw.calls < 0 || !finite(raw.unpriced) || raw.unpriced < 0) return null
  return { spentUsd: raw.spentUsd, calls: raw.calls, unpriced: raw.unpriced }
}

function validFigure(value: unknown): ApiCreditFigure | null {
  const tally = validTally(value)
  if (!tally) return null
  const raw = value as Record<string, unknown>
  const { basis, leftUsd, since, until, grantUsd, renewalDay, computedAt } = raw
  if (basis !== "balance" && basis !== "grant" && basis !== "spent") return null
  // What is left goes with something it was counted from, and only with that.
  if ((leftUsd !== undefined) !== (basis !== "spent")) return null
  if (leftUsd !== undefined && (!finite(leftUsd) || Math.abs(leftUsd) > MAX_API_CREDIT_USD)) return null
  if (!finite(since) || !finite(computedAt)) return null
  if (until !== undefined && (!finite(until) || until <= since)) return null
  if (grantUsd !== undefined && (!finite(grantUsd) || grantUsd <= 0 || grantUsd > MAX_API_CREDIT_USD)) return null
  if (renewalDay !== undefined && !isRenewalDay(renewalDay)) return null
  const month = validTally(raw.month)
  const monthStart = month && (raw.month as Record<string, unknown>).start
  if (!month || !finite(monthStart)) return null
  return {
    basis,
    ...(leftUsd !== undefined ? { leftUsd } : {}),
    ...tally,
    since,
    ...(until !== undefined ? { until } : {}),
    month: { start: monthStart, ...month },
    ...settingsOf({ grantUsd, renewalDay } as { grantUsd?: number; renewalDay?: number }),
    computedAt,
  }
}

interface StoreFile {
  figures: ApiCreditFigures
  logins: ApiCreditLogins
}

const emptyStore = (): StoreFile => ({ figures: new Map(), logins: new Map() })

function parseStore(file: string): StoreFile {
  const out = emptyStore()
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"))
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out
    const accounts = (parsed as Record<string, unknown>).accounts
    if (accounts && typeof accounts === "object" && !Array.isArray(accounts)) {
      for (const [account, raw] of Object.entries(accounts as Record<string, unknown>)) {
        if (out.figures.size >= MAX_API_CREDIT_ACCOUNTS) break
        if (!NAME.test(account)) continue
        const figure = validFigure(raw)
        if (figure) out.figures.set(account, figure)
      }
    }
    const logins = (parsed as Record<string, unknown>).logins
    if (logins && typeof logins === "object" && !Array.isArray(logins)) {
      for (const [account, raw] of Object.entries(logins as Record<string, unknown>)) {
        if (out.logins.size >= MAX_API_CREDIT_ACCOUNTS) break
        if (!NAME.test(account) || !raw || typeof raw !== "object" || Array.isArray(raw)) continue
        const record = raw as Record<string, unknown>
        if (typeof record.kind !== "string" || !LOGIN_KINDS.has(record.kind) || !finite(record.at)) continue
        out.logins.set(account, { kind: record.kind as ApiCreditLoginKind, at: record.at })
      }
    }
  } catch {
    // ENOENT before the first figure, or a file another process is renaming
    // into place: the empty store is the answer.
  }
  return out
}

function newest<T extends { computedAt?: number; at?: number }>(entries: Map<string, T>, stamp: (value: T) => number): Map<string, T> {
  return new Map(
    [...entries.entries()].sort((a, b) => stamp(a[1]) - stamp(b[1])).slice(-MAX_API_CREDIT_ACCOUNTS),
  )
}

function writeStore(file: string, store: StoreFile): boolean {
  const figures = newest(store.figures, (figure) => figure.computedAt)
  const logins = newest(store.logins, (login) => login.at)
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(
      tmp,
      JSON.stringify({
        version: 2,
        accounts: Object.fromEntries(figures),
        ...(logins.size > 0 ? { logins: Object.fromEntries(logins) } : {}),
      }),
      { mode: 0o600 },
    )
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** Every figure and login kind on disk, read fresh. */
export function readApiCreditStore(): { figures: ApiCreditFigures; logins: ApiCreditLogins } {
  return parseStore(apiCreditStorePath())
}

/**
 * Store one account's figure. Another process's newer figure for the same
 * account is kept: both read the same transcripts, so the later computation
 * has read more of them. Returns false for an unusable name or a failed write.
 */
export function writeApiCreditFigure(account: string, figure: ApiCreditFigure): boolean {
  if (!NAME.test(account)) return false
  const file = apiCreditStorePath()
  const store = parseStore(file)
  const existing = store.figures.get(account)
  if (existing && existing.computedAt > figure.computedAt) return true
  store.figures.set(account, figure)
  return writeStore(file, store)
}

/**
 * Keep figures only for `accounts`, the ones whose line is on. Called at
 * startup with the configured set, so an account the operator took out of
 * `apiCredits`, or whose line can no longer be shown, leaves the sidebar on
 * the next start. Nothing is written when nothing would change.
 */
export function keepApiCreditFigures(accounts: ReadonlySet<string>): boolean {
  const file = apiCreditStorePath()
  const store = parseStore(file)
  let changed = false
  for (const account of [...store.figures.keys()]) {
    if (accounts.has(account)) continue
    store.figures.delete(account)
    changed = true
  }
  return changed ? writeStore(file, store) : true
}

/** Record how an account logs in, writing only when it changed. */
export function recordApiCreditLogin(account: string, kind: ApiCreditLoginKind, now: number = Date.now()): boolean {
  if (!NAME.test(account) || !LOGIN_KINDS.has(kind)) return false
  const file = apiCreditStorePath()
  const store = parseStore(file)
  if (store.logins.get(account)?.kind === kind) return true
  store.logins.set(account, { kind, at: now })
  if (kind !== "api-key") store.figures.delete(account)
  return writeStore(file, store)
}

/**
 * A reader that re-parses the file only when it changed, for the TUI's
 * refresh clock: an unchanged file costs one `stat`, as
 * `createAccountUsageReader` does. The `ino` is read exactly (h #g286).
 */
export function createApiCreditReader(file: () => string = apiCreditStorePath) {
  let identity = ""
  let figures: ApiCreditFigures = new Map()
  return {
    read(): ApiCreditFigures {
      const path = file()
      let next = ""
      try {
        const stats = statSync(path, { bigint: true })
        next = `${stats.mtimeNs}:${stats.size}:${stats.ino}`
      } catch {
        next = "missing"
      }
      if (next !== identity) {
        identity = next
        figures = next === "missing" ? new Map() : parseStore(path).figures
      }
      return figures
    },
  }
}

/** Test-only. Points the store at another file. */
export function _setApiCreditStorePathForTests(path: string | null): void {
  pathOverride = path
}
