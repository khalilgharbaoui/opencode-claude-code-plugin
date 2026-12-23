/**
 * What an API-key account has left of the monthly API credit that comes with
 * a Claude plan (`apiCredits`, h #g343): the figure the server half computes
 * from the account's own transcripts (`src/api-credit-ledger.ts`) and the
 * sidebar's `Accounts` section draws (`src/api-credit-sidebar.ts`).
 *
 * ## Why the plugin counts it itself
 *
 * Max, Ultra and Team plans include monthly Claude API credits (Max $100,
 * Ultra $200, Team $20 or $100 per seat pooled up to $500), claimed into one
 * Console organization, arriving each billing cycle shortly after the plan
 * payment, spent before purchased credits, and expiring at the cycle's end
 * with no rollover (Anthropic's "API credits for Max, Ultra, and Team plans").
 * No endpoint returns that balance: measured 2026-12-12, the docs and the
 * Admin API reference have none, no response header carries one, and Claude
 * Code's own `prepaid/credits` route answers only for a claude.ai token's own
 * organization, which an API-key login does not keep. So the figure is what
 * the login spent this cycle, priced per call at list price, taken off the
 * grant the operator configures (or a Console balance they read off the
 * billing page).
 *
 * ## The cycle
 *
 * A cycle starts at local midnight on the renewal day and ends at local
 * midnight on the next month's. A renewal day past a month's end is that
 * month's last day, so a plan bought on the 31st renews on 30 April and 28 or
 * 29 February. Anthropic grants the credit shortly after the plan payment that
 * day, so calls made on the renewal day before the grant arrives count against
 * the new cycle; a Console balance (`consoleBalanceUsd`) corrects anything the
 * approximation gets wrong.
 *
 * ## File and failure
 *
 * `$XDG_STATE_HOME/opencode-claude-code-plugin/api-credit.json`, with the
 * other stores' discipline (h #g197, h #g234, h #g244): merge-on-write so two
 * opencode processes do not erase each other, atomic rename, `0600` in a
 * `0700` directory, bounded, and an unreadable or half-written file is an
 * empty store. It holds account NAMES, dollar amounts, counts, a day of the
 * month, times and whether the account's login is an API key. Never a key,
 * never a path, never a model's output.
 *
 * Imports nothing that logs, because the TUI bundle reads it on the
 * terminal's own thread (h #g193): every function here is silent and never
 * throws.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** One account's figure, as the server half last computed it. */
export interface ApiCreditFigure {
  /** The monthly grant, in dollars: what the line says `of`. */
  grantUsd: number
  /** What is left, in dollars; below zero once the cycle spent more than it had. */
  leftUsd: number
  /** What this login's priced calls cost this cycle, in dollars. */
  spentUsd: number
  /** Distinct API calls this cycle. */
  calls: number
  /**
   * Calls the price table could not price (a model the plugin does not know),
   * among the ones `leftUsd` depends on. Non-zero means `leftUsd` is an upper
   * bound.
   */
  unpriced: number
  /** Day of the month the cycle renews on, 1 to 31. */
  renewalDay: number
  /** Epoch ms the cycle started. */
  cycleStart: number
  /** Epoch ms the cycle ends and the grant renews. */
  resetsAt: number
  /** Epoch ms of the Console balance `leftUsd` was counted down from, when one applied. */
  calibratedAt?: number
  /** Which settings were assumed from the operator's Max login rather than configured. */
  prefilled?: Array<"grantUsd" | "renewalDay">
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
  return join(stateRoot, "opencode-claude-code-plugin", "api-credit.json")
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

/**
 * What in a figure is an assumption rather than something the operator set or
 * read off the Console (h #g358), so everywhere it is shown can say so with a
 * `~`. The renewal day taken from the Max login's subscription date is a
 * guess: in the one case compared with the Console the subscription began on
 * the 26th and the credit ran out on the 3rd, and no local file holds the
 * plan's billing day. The amount follows from it, because it is what was
 * spent since the assumed day, until a Console balance starts the count.
 */
export function assumedParts(figure: ApiCreditFigure): { amount: boolean; date: boolean } {
  const assumed = figure.prefilled ?? []
  return {
    amount: assumed.length > 0 && figure.calibratedAt === undefined,
    date: assumed.includes("renewalDay"),
  }
}

/** What the figure needs from a plan: the grant, the renewal day and a calibration, if any. */
export interface ApiCreditTerms {
  grantUsd: number
  renewalDay: number
  calibration?: ApiCreditCalibration
  prefilled?: Array<"grantUsd" | "renewalDay">
}

/**
 * The figure for the cycle `now` falls in, from the calls the ledger kept.
 * Without a calibration: the grant minus every call in the cycle. With a
 * Console balance read inside the cycle (and not in the future): that balance
 * minus the calls made after it. A call still being written when the balance
 * was read may be in both and is then counted twice; compared with the Console
 * on 2026-12-12 and 2026-12-23 that was at most the last two calls (h #g358).
 */
export function figureFromCalls(
  calls: Iterable<ApiCreditCall>,
  terms: ApiCreditTerms,
  now: number,
): ApiCreditFigure {
  const cycle = creditCycle(terms.renewalDay, now)
  const calibration =
    terms.calibration && terms.calibration.at >= cycle.start && terms.calibration.at <= now
      ? terms.calibration
      : undefined
  let spentUsd = 0
  let count = 0
  let unpricedInCycle = 0
  let afterCalibration = 0
  let unpricedAfterCalibration = 0
  for (const call of calls) {
    if (call.at < cycle.start || call.at >= cycle.end) continue
    count += 1
    if (call.cost === null) unpricedInCycle += 1
    else spentUsd += call.cost
    if (calibration && call.at > calibration.at) {
      if (call.cost === null) unpricedAfterCalibration += 1
      else afterCalibration += call.cost
    }
  }
  return {
    grantUsd: terms.grantUsd,
    leftUsd: calibration ? calibration.balanceUsd - afterCalibration : terms.grantUsd - spentUsd,
    spentUsd,
    calls: count,
    unpriced: calibration ? unpricedAfterCalibration : unpricedInCycle,
    renewalDay: terms.renewalDay,
    cycleStart: cycle.start,
    resetsAt: cycle.end,
    ...(calibration ? { calibratedAt: calibration.at } : {}),
    ...(terms.prefilled && terms.prefilled.length > 0 ? { prefilled: [...terms.prefilled] } : {}),
    computedAt: now,
  }
}

/**
 * The figure as it stands at `now`. Once the cycle it was computed in has
 * ended the grant has renewed: the whole grant is left until the server half
 * computes the new cycle, which it does after the account's next turn. The
 * TUI reads only the store, so this is how a line stays true across a renewal
 * with no opencode turn in between.
 */
export function currentFigure(figure: ApiCreditFigure, now: number): ApiCreditFigure {
  if (now < figure.resetsAt) return figure
  const cycle = creditCycle(figure.renewalDay, now)
  return {
    grantUsd: figure.grantUsd,
    leftUsd: figure.grantUsd,
    spentUsd: 0,
    calls: 0,
    unpriced: 0,
    renewalDay: figure.renewalDay,
    cycleStart: cycle.start,
    resetsAt: cycle.end,
    ...(figure.prefilled ? { prefilled: figure.prefilled } : {}),
    computedAt: figure.computedAt,
  }
}

function validFigure(value: unknown): ApiCreditFigure | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const money = (field: unknown, min: number) =>
    finite(field) && field >= min && Math.abs(field) <= MAX_API_CREDIT_USD
  if (!money(raw.grantUsd, 0) || (raw.grantUsd as number) <= 0) return null
  if (!money(raw.leftUsd, -MAX_API_CREDIT_USD) || !money(raw.spentUsd, 0)) return null
  if (!finite(raw.calls) || raw.calls < 0 || !finite(raw.unpriced) || raw.unpriced < 0) return null
  if (!isRenewalDay(raw.renewalDay)) return null
  if (!finite(raw.cycleStart) || !finite(raw.resetsAt) || raw.resetsAt <= raw.cycleStart) return null
  if (!finite(raw.computedAt)) return null
  if (raw.calibratedAt !== undefined && !finite(raw.calibratedAt)) return null
  const prefilled = Array.isArray(raw.prefilled)
    ? raw.prefilled.filter((field): field is "grantUsd" | "renewalDay" => field === "grantUsd" || field === "renewalDay")
    : []
  return {
    grantUsd: raw.grantUsd as number,
    leftUsd: raw.leftUsd as number,
    spentUsd: raw.spentUsd as number,
    calls: raw.calls,
    unpriced: raw.unpriced,
    renewalDay: raw.renewalDay,
    cycleStart: raw.cycleStart,
    resetsAt: raw.resetsAt,
    ...(raw.calibratedAt !== undefined ? { calibratedAt: raw.calibratedAt as number } : {}),
    ...(prefilled.length > 0 ? { prefilled: [...new Set(prefilled)] } : {}),
    computedAt: raw.computedAt,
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
        version: 1,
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
