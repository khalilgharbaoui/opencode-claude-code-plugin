/**
 * Which money each account spends, and how much of it is left, so the
 * operator can choose an account by hand (`showExtraUsage`, `extraUsageAsk`,
 * h #g342). Everything here is opt-in: nothing writes this file unless one of
 * those options is set, so a default install never has one. An API-key
 * account's balance is not here: it is its own lane and store (h #g343).
 *
 * ## What it holds
 *
 *   - `extra`: each claude.ai account's paid extra usage as Claude's own usage
 *     endpoint last reported it (`src/extra-usage-fetch.ts`): on or off, what
 *     is spent this month and the monthly limit, in the endpoint's MINOR units
 *     with its own `decimal_places` and currency. Measured 2026-12-12 on a
 *     Team login: `used_credits: 14729`, `monthly_limit: 30000`, `currency:
 *     "EUR"`, `decimal_places: 2`, which is EUR 147.29 of EUR 300.00. A reading
 *     older than `EXTRA_USAGE_READING_MAX_AGE_MS` is dropped on read, and a
 *     refused read deletes the account's reading, so the sidebar shows nothing
 *     rather than an old figure or a guess.
 *   - `consents`: an account the operator chose to keep running on extra
 *     usage, and until when (the window's reset), so the gate asks once per
 *     account per window rather than once per turn.
 *
 * ## What it never holds
 *
 * No token, no credential, no email or organization: account names, numbers,
 * a currency code and times. The access token the extra-usage reading needs is
 * read, used for one request and dropped in `src/extra-usage-fetch.ts`.
 *
 * ## File and failure
 *
 * `$XDG_STATE_HOME/opencode-claude-code-plugin/account-funds.json`, with the
 * discipline of `account-usage.json` beside it: merge-on-write so two opencode
 * processes do not erase each other, atomic rename, `0600` in a `0700`
 * directory, bounded, and an unreadable or half-written file is an empty
 * store. Imports nothing that logs, because the TUI bundle reads it on the
 * terminal's own thread (h #g193): every function here is silent and never
 * throws.
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

/** One account's paid extra usage, as Claude's usage endpoint reported it. */
export interface ExtraUsageReading {
  /** Extra usage is switched on for this login. */
  enabled: boolean
  /** Spent this month, in minor units (`decimals` digits after the point). */
  usedMinor?: number
  /** The monthly limit, in minor units. Absent when the endpoint gave none. */
  limitMinor?: number
  /** Digits after the decimal point: `2` makes `14729` read `147.29`. */
  decimals: number
  /** ISO 4217 code (`EUR`, `USD`) when the endpoint named one. */
  currency?: string
  /** The endpoint's own flag that this month's limit is reached. */
  limitReached?: boolean
  /** Epoch ms the reading was taken. */
  observedAt: number
}

/** The operator chose to keep running an account on extra usage until `until`. */
export interface ExtraUsageConsent {
  /** Epoch ms the window the consent is for resets. */
  until: number
  /** Epoch ms the answer was given. */
  at: number
}

export interface FundsStore {
  extra: Map<string, ExtraUsageReading>
  consents: Map<string, ExtraUsageConsent>
}

/** A reading older than this says nothing current: the sidebar drops it. */
export const EXTRA_USAGE_READING_MAX_AGE_MS = 60 * 60 * 1000

/** How far apart two resets of the same window may be read: the CLI may round them differently. */
export const CONSENT_RESET_SLACK_MS = 60 * 60 * 1000

export const MAX_FUNDS_ACCOUNTS = 32

const NAME = /^[a-z0-9_-]{1,64}$/
const CURRENCY = /^[A-Z]{3}$/
const MAX_DECIMALS = 6

let pathOverride: string | null = null

export function accountFundsStorePath(): string {
  if (pathOverride) return pathOverride
  const stateRoot = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateRoot, "opencode-claude-code-plugin", "account-funds.json")
}

/** Test-only. Points the store at another file. */
export function _setAccountFundsStorePathForTests(path: string | null): void {
  pathOverride = path
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function validReading(value: unknown, now: number): ExtraUsageReading | null {
  const entry = record(value)
  if (!entry || typeof entry.enabled !== "boolean" || !finite(entry.observedAt)) return null
  if (entry.observedAt < now - EXTRA_USAGE_READING_MAX_AGE_MS) return null
  if (!finite(entry.decimals) || entry.decimals < 0 || entry.decimals > MAX_DECIMALS) return null
  const minor = (field: unknown) => (finite(field) && field >= 0 ? field : undefined)
  const usedMinor = minor(entry.usedMinor)
  const limitMinor = minor(entry.limitMinor)
  const currency = typeof entry.currency === "string" && CURRENCY.test(entry.currency) ? entry.currency : undefined
  return {
    enabled: entry.enabled,
    ...(usedMinor === undefined ? {} : { usedMinor }),
    ...(limitMinor === undefined ? {} : { limitMinor }),
    decimals: Math.round(entry.decimals),
    ...(currency ? { currency } : {}),
    ...(entry.limitReached === true ? { limitReached: true } : {}),
    observedAt: entry.observedAt,
  }
}

function validConsent(value: unknown, now: number): ExtraUsageConsent | null {
  const entry = record(value)
  if (!entry || !finite(entry.until) || !finite(entry.at)) return null
  return entry.until > now ? { until: entry.until, at: entry.at } : null
}

function readMap<T>(
  parsed: Record<string, unknown>,
  key: string,
  valid: (value: unknown, now: number) => T | null,
  now: number,
): Map<string, T> {
  const out = new Map<string, T>()
  const section = record(parsed[key])
  if (!section) return out
  for (const [account, raw] of Object.entries(section)) {
    if (out.size >= MAX_FUNDS_ACCOUNTS) break
    if (!NAME.test(account)) continue
    const entry = valid(raw, now)
    if (entry) out.set(account, entry)
  }
  return out
}

export const emptyFunds = (): FundsStore => ({ extra: new Map(), consents: new Map() })

function parseFunds(file: string, now: number): FundsStore {
  try {
    const parsed = record(JSON.parse(readFileSync(file, "utf8")))
    if (!parsed) return emptyFunds()
    return {
      extra: readMap(parsed, "extra", validReading, now),
      consents: readMap(parsed, "consents", validConsent, now),
    }
  } catch {
    // ENOENT before anything opted in, or a file another process is renaming
    // into place: the empty store is the answer.
    return emptyFunds()
  }
}

function bounded<T>(map: Map<string, T>): Map<string, T> {
  return new Map([...map.entries()].slice(-MAX_FUNDS_ACCOUNTS))
}

function writeFunds(file: string, store: FundsStore): boolean {
  try {
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(
      tmp,
      JSON.stringify({
        version: 1,
        extra: Object.fromEntries(bounded(store.extra)),
        consents: Object.fromEntries(bounded(store.consents)),
      }),
      { mode: 0o600 },
    )
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

/** Read the file, change it, write it back: the merge every writer here goes through. */
function update(now: number, change: (store: FundsStore) => boolean): boolean {
  const file = accountFundsStorePath()
  const store = parseFunds(file, now)
  if (!change(store)) return true
  return writeFunds(file, store)
}

/** Every entry, read fresh off disk. */
export function snapshotFunds(now: number = Date.now()): FundsStore {
  return parseFunds(accountFundsStorePath(), now)
}

// ---------------------------------------------------------------------------
// Extra usage
// ---------------------------------------------------------------------------

/**
 * Record an account's extra-usage reading, or delete it (`null`): a refused
 * read must leave nothing behind for the sidebar to show as if it were
 * current. Returns false only when a write was needed and failed.
 */
export function recordExtraUsageReading(
  account: string,
  reading: Omit<ExtraUsageReading, "observedAt"> | null,
  now: number = Date.now(),
): boolean {
  if (!NAME.test(account)) return false
  return update(now, (store) => {
    if (reading === null) return store.extra.delete(account)
    const valid = validReading({ ...reading, observedAt: now }, now)
    if (!valid) return store.extra.delete(account)
    store.extra.delete(account)
    store.extra.set(account, valid)
    return true
  })
}

/** An account's extra-usage reading, read fresh off disk, or undefined. */
export function extraUsageReadingFor(account: string, now: number = Date.now()): ExtraUsageReading | undefined {
  return snapshotFunds(now).extra.get(account)
}

const CURRENCY_SYMBOLS: Record<string, string> = { USD: "$", EUR: "€", GBP: "£" }

/**
 * Minor units as a money amount: `14729` with 2 decimals and `EUR` is
 * `€147.29`, a whole amount drops its zeros (`€300`). A currency with no
 * symbol here is written as its code (`147.29 CHF`), and one the endpoint did
 * not name as a bare number: never a guessed symbol.
 */
export function formatMinor(minor: number, decimals: number, currency?: string): string {
  const value = minor / 10 ** decimals
  const text = Number.isInteger(value) ? String(value) : value.toFixed(decimals)
  const symbol = currency ? CURRENCY_SYMBOLS[currency] : undefined
  if (symbol) return `${symbol}${text}`
  return currency ? `${text} ${currency}` : text
}

// ---------------------------------------------------------------------------
// The extra-usage gate's answers
// ---------------------------------------------------------------------------

/** Remember that the operator chose to keep `account` on extra usage until `until`. */
export function recordExtraUsageConsent(account: string, until: number, now: number = Date.now()): boolean {
  if (!NAME.test(account) || !finite(until) || until <= now) return false
  return update(now, (store) => {
    store.consents.set(account, { until, at: now })
    return true
  })
}

/**
 * Whether the operator already chose to keep `account` on extra usage for the
 * window that resets at `until`. Read fresh off disk, because another opencode
 * process may have asked and been answered.
 */
export function hasExtraUsageConsent(account: string, until: number, now: number = Date.now()): boolean {
  const consent = snapshotFunds(now).consents.get(account)
  return !!consent && consent.until > now && Math.abs(consent.until - until) < CONSENT_RESET_SLACK_MS
}

// ---------------------------------------------------------------------------
// The TUI's reader
// ---------------------------------------------------------------------------

/**
 * A reader that re-parses the file only when it changed, for the TUI's
 * refresh clock: an unchanged file costs one `stat`, and a missing one (every
 * install that opted into none of this) is an empty store.
 */
export function createAccountFundsReader(
  file: () => string = accountFundsStorePath,
  now: () => number = Date.now,
) {
  let identity = ""
  let store = emptyFunds()
  let parsedAt = 0
  return {
    read(): FundsStore {
      const path = file()
      let next = ""
      try {
        const stats = statSync(path, { bigint: true })
        next = `${stats.mtimeNs}:${stats.size}:${stats.ino}`
      } catch {
        next = "missing"
      }
      const at = now()
      // Re-parsed once a minute even when unchanged, so a reading that aged
      // past `EXTRA_USAGE_READING_MAX_AGE_MS` leaves the screen on time.
      if (next !== identity || at - parsedAt > 60_000) {
        identity = next
        parsedAt = at
        store = next === "missing" ? emptyFunds() : parseFunds(path, at)
      }
      return store
    },
  }
}
