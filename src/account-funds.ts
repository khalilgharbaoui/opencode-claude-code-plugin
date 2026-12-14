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
 *     is current until its `freshUntil` (two refresh intervals after it was
 *     taken) and drawn muted with its time after that; one older than
 *     `EXTRA_USAGE_READING_MAX_AGE_MS` is dropped on read. A refusal that says
 *     something about the account (no claude.ai login, 401, 403, an answer of
 *     another shape) deletes it; one that does not (429, 5xx, a timeout) keeps
 *     it (h #g344).
 *   - `reads`: when any opencode process last started a read of each account,
 *     the last refusal's reason token and time, how many transient refusals ran
 *     in a row, the time before which no process reads it again (a backoff),
 *     and whether a turn showed the account logs in with an API key. Every
 *     process reads this before it reads the endpoint, which is what makes N
 *     processes cost one read per account per interval (h #g344).
 *   - `consents`: an account the operator chose to keep running on extra
 *     usage, and until when (the window's reset), so the gate asks once per
 *     account per window rather than once per turn.
 *
 * ## What it never holds
 *
 * No token, no credential, no email or organization: account names, numbers,
 * a currency code, reason tokens and times. The access token the extra-usage
 * reading needs is read, used for one request and dropped in
 * `src/extra-usage-fetch.ts`.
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
  /**
   * Epoch ms until which the reading counts as current: two refresh intervals
   * after it was taken. Past it the sidebar mutes the line and says when it
   * was read (h #g344). A reading written before this field existed counts as
   * current for `EXTRA_USAGE_DEFAULT_FRESH_MS`.
   */
  freshUntil?: number
}

/**
 * When reads of one account may happen, shared by every opencode process on
 * the machine (h #g344). Times are epoch ms; nothing here is a credential.
 */
export interface ExtraUsageReadState {
  /** The last time any process started a read of this account. */
  attemptedAt?: number
  /** No process reads the account before this (a backoff, or a login check later). */
  notBefore?: number
  /** The last refusal's reason token (`http-429`, `timeout`, `no-oauth-login`), until a reading replaces it. */
  refusal?: string
  /** When that refusal came. */
  refusedAt?: number
  /** Refusals in a row that said nothing about the account, which the backoff grows on. */
  failures?: number
  /** A turn on the account showed it logs in with an API key: it is never read, until a turn shows a claude.ai login. */
  apiKeyAt?: number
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
  reads: Map<string, ExtraUsageReadState>
}

/**
 * A reading older than this is dropped: the sidebar shows nothing for the
 * account. Long enough to outlast any backoff (`EXTRA_USAGE_MAX_RETRY_AFTER_MS`
 * is six hours), because a reading kept through a backoff is the point
 * (h #g344); a reading past its `freshUntil` is drawn muted before that.
 */
export const EXTRA_USAGE_READING_MAX_AGE_MS = 12 * 60 * 60 * 1000

/** How long a reading with no `freshUntil` counts as current: two default intervals. */
export const EXTRA_USAGE_DEFAULT_FRESH_MS = 30 * 60 * 1000

/** A read state none of whose times is newer than this is dropped. */
export const EXTRA_USAGE_READ_STATE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** How far apart two resets of the same window may be read: the CLI may round them differently. */
export const CONSENT_RESET_SLACK_MS = 60 * 60 * 1000

export const MAX_FUNDS_ACCOUNTS = 32

const NAME = /^[a-z0-9_-]{1,64}$/
const CURRENCY = /^[A-Z]{3}$/
const REASON = /^[a-z0-9-]{1,40}$/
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
  const freshUntil = finite(entry.freshUntil) && entry.freshUntil > entry.observedAt ? entry.freshUntil : undefined
  return {
    enabled: entry.enabled,
    ...(usedMinor === undefined ? {} : { usedMinor }),
    ...(limitMinor === undefined ? {} : { limitMinor }),
    decimals: Math.round(entry.decimals),
    ...(currency ? { currency } : {}),
    ...(entry.limitReached === true ? { limitReached: true } : {}),
    observedAt: entry.observedAt,
    ...(freshUntil === undefined ? {} : { freshUntil }),
  }
}

function validReadState(value: unknown, now: number): ExtraUsageReadState | null {
  const entry = record(value)
  if (!entry) return null
  const time = (field: unknown) => (finite(field) && field > 0 ? field : undefined)
  const state: ExtraUsageReadState = {}
  const attemptedAt = time(entry.attemptedAt)
  const notBefore = time(entry.notBefore)
  const refusedAt = time(entry.refusedAt)
  const apiKeyAt = time(entry.apiKeyAt)
  if (attemptedAt !== undefined) state.attemptedAt = attemptedAt
  if (notBefore !== undefined) state.notBefore = notBefore
  if (typeof entry.refusal === "string" && REASON.test(entry.refusal) && refusedAt !== undefined) {
    state.refusal = entry.refusal
    state.refusedAt = refusedAt
  }
  if (finite(entry.failures) && entry.failures > 0) state.failures = Math.min(64, Math.round(entry.failures))
  if (apiKeyAt !== undefined) state.apiKeyAt = apiKeyAt
  const newest = Math.max(state.attemptedAt ?? 0, state.notBefore ?? 0, state.refusedAt ?? 0, state.apiKeyAt ?? 0)
  return newest >= now - EXTRA_USAGE_READ_STATE_MAX_AGE_MS ? state : null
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

export const emptyFunds = (): FundsStore => ({ extra: new Map(), consents: new Map(), reads: new Map() })

function parseFunds(file: string, now: number): FundsStore {
  try {
    const parsed = record(JSON.parse(readFileSync(file, "utf8")))
    if (!parsed) return emptyFunds()
    return {
      extra: readMap(parsed, "extra", validReading, now),
      consents: readMap(parsed, "consents", validConsent, now),
      reads: readMap(parsed, "reads", validReadState, now),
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
        ...(store.reads.size > 0 ? { reads: Object.fromEntries(bounded(store.reads)) } : {}),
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

/** Put a reading in the store, or delete it (`null`). True when the store changed. */
function putReading(
  store: FundsStore,
  account: string,
  reading: Omit<ExtraUsageReading, "observedAt"> | null,
  now: number,
): boolean {
  if (reading === null) return store.extra.delete(account)
  const valid = validReading({ ...reading, observedAt: now }, now)
  if (!valid) return store.extra.delete(account)
  store.extra.delete(account)
  store.extra.set(account, valid)
  return true
}

/**
 * Record an account's extra-usage reading, or delete it (`null`): a refusal
 * that says the account has nothing to read must leave nothing behind for the
 * sidebar to show as if it were current. Returns false only when a write was
 * needed and failed.
 */
export function recordExtraUsageReading(
  account: string,
  reading: Omit<ExtraUsageReading, "observedAt"> | null,
  now: number = Date.now(),
): boolean {
  if (!NAME.test(account)) return false
  return update(now, (store) => putReading(store, account, reading, now))
}

/** An account's extra-usage reading, read fresh off disk, or undefined. */
export function extraUsageReadingFor(account: string, now: number = Date.now()): ExtraUsageReading | undefined {
  return snapshotFunds(now).extra.get(account)
}

/** A reading past its `freshUntil`: still shown, muted, with the time it was read (h #g344). */
export function isExtraUsageReadingStale(reading: ExtraUsageReading, now: number): boolean {
  return now > (reading.freshUntil ?? reading.observedAt + EXTRA_USAGE_DEFAULT_FRESH_MS)
}

/** Why a process may not read an account now. */
export type ExtraUsageReadRefusal = "api-key" | "backoff" | "recent"

/**
 * Whether `account` may be read now, by any process: never once a turn showed
 * an API-key login, not inside a backoff, and not when any process started a
 * read of it less than `minGapMs` ago. When it may, the attempt is recorded
 * before the caller reads, so every other process sees it.
 */
export function claimExtraUsageRead(
  account: string,
  minGapMs: number,
  now: number = Date.now(),
): { claimed: true } | { claimed: false; why: ExtraUsageReadRefusal } {
  if (!NAME.test(account)) return { claimed: false, why: "recent" }
  let refused: ExtraUsageReadRefusal | undefined
  update(now, (store) => {
    const state = store.reads.get(account) ?? {}
    if (state.apiKeyAt !== undefined) refused = "api-key"
    else if (state.notBefore !== undefined && now < state.notBefore) refused = "backoff"
    else if (state.attemptedAt !== undefined && now - state.attemptedAt < minGapMs && now >= state.attemptedAt) {
      refused = "recent"
    }
    if (refused) return false
    store.reads.delete(account)
    store.reads.set(account, { ...state, attemptedAt: now })
    return true
  })
  return refused ? { claimed: false, why: refused } : { claimed: true }
}

/**
 * After a short wait, whether the attempt recorded at `claimedAt` is still the
 * newest: another process that read the store in the same instant and wrote
 * its own attempt after this one takes the read instead. An attempt lost to an
 * unrelated write still stands, so a lost write never costs a read.
 */
export function extraUsageClaimStands(account: string, claimedAt: number, now: number = Date.now()): boolean {
  const attemptedAt = snapshotFunds(now).reads.get(account)?.attemptedAt
  return attemptedAt === undefined || attemptedAt <= claimedAt
}

/** An account's read state, read fresh off disk, or undefined. */
export function extraUsageReadStateFor(account: string, now: number = Date.now()): ExtraUsageReadState | undefined {
  return snapshotFunds(now).reads.get(account)
}

/**
 * The end of a read, in one write: the reading (`undefined` keeps the one
 * stored, `null` deletes it, a value replaces it) and the account's next read
 * state, made from the one the file held. Returns that previous state, which
 * is how a caller tells a refusal it has not seen before.
 */
export function recordExtraUsageOutcome(
  account: string,
  outcome: {
    reading?: Omit<ExtraUsageReading, "observedAt"> | null
    next: (previous: ExtraUsageReadState) => ExtraUsageReadState
  },
  now: number = Date.now(),
): ExtraUsageReadState | undefined {
  if (!NAME.test(account)) return undefined
  let previous: ExtraUsageReadState | undefined
  update(now, (store) => {
    previous = store.reads.get(account)
    if (outcome.reading !== undefined) putReading(store, account, outcome.reading, now)
    const next = validReadState(outcome.next({ ...previous }), now)
    store.reads.delete(account)
    if (next) store.reads.set(account, next)
    return true
  })
  return previous
}

/**
 * A turn on `account` showed how it logs in: an API key marks it never to be
 * read, a claude.ai login lifts that mark and a wait for a login check, so the
 * next pass reads it. True when the store changed.
 */
export function recordExtraUsageLogin(account: string, apiKey: boolean, now: number = Date.now()): boolean {
  if (!NAME.test(account)) return false
  let changed = false
  update(now, (store) => {
    const state = { ...store.reads.get(account) }
    if (apiKey) {
      if (state.apiKeyAt !== undefined) return false
      state.apiKeyAt = now
      store.extra.delete(account)
    } else {
      const waiting = state.refusal === "no-oauth-login" && state.notBefore !== undefined
      if (state.apiKeyAt === undefined && !waiting) return false
      delete state.apiKeyAt
      if (waiting) delete state.notBefore
    }
    store.reads.delete(account)
    store.reads.set(account, state)
    changed = true
    return true
  })
  return changed
}

/**
 * Every reading and read state, gone: `showExtraUsage` is off, so nothing
 * would refresh them and nothing should show them. Consents stay: they belong
 * to `extraUsageAsk`. Writes nothing when there is nothing to remove.
 */
export function forgetExtraUsageReads(now: number = Date.now()): boolean {
  return update(now, (store) => {
    if (store.extra.size === 0 && store.reads.size === 0) return false
    store.extra.clear()
    store.reads.clear()
    return true
  })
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
