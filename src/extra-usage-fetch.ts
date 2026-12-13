/**
 * Reading a claude.ai account's paid extra usage from the endpoint Claude
 * Code's own `/usage` panel reads (`showExtraUsage`, h #g342), for the
 * sidebar's line under that account. Server half only: the TUI never reads a
 * credential, it reads `account-funds.json`.
 *
 * ## The endpoint
 *
 * `GET https://api.anthropic.com/api/oauth/usage` with the login's OAuth
 * access token as a bearer and `anthropic-beta: oauth-2025-04-20`. Measured
 * 2026-12-12 on Claude Code 2.1.346's logins (a Max and a Team account, both
 * 200): `extra_usage` is `{is_enabled, monthly_limit, used_credits,
 * utilization, currency, decimal_places, disabled_reason, user_disabled,
 * spend_limit_reached}`, the amounts in MINOR units (`14729` of `30000` with
 * `decimal_places: 2` and `currency: "EUR"` is EUR 147.29 of EUR 300.00). No
 * date the monthly limit renews is in it, so none is shown. Headless `/usage`
 * prints none of this, which is why the endpoint is read at all.
 *
 * The endpoint rate-limits: measured 2026-12-13, after a restart of three
 * opencode windows (one `serve --stdio` process each, every one reading every
 * account at its start), it answered `429` for both claude.ai logins on this
 * Mac, and kept answering it. So reads are machine-wide, not per process
 * (h #g344): before a read, a process records its attempt in the store, and
 * skips an account any process attempted within the interval, inside a
 * backoff another process recorded, or whose turns log in with an API key.
 *
 * ## Refusals
 *
 * A refusal that says nothing about the account (HTTP 408, 429 or 5xx, a
 * timeout, a network error, an expired access token) keeps the last reading;
 * one that made a request backs off: the interval, doubling with each refusal
 * in a row, up to `EXTRA_USAGE_MAX_BACKOFF_MS`, or the answer's `retry-after`
 * (seconds or an HTTP date, up to `EXTRA_USAGE_MAX_RETRY_AFTER_MS`) when that
 * is longer. A `retry-after` never shortens the wait: the endpoint answered
 * `429` with `retry-after: 0` (measured 2026-12-12, 23:51 UTC) while it kept
 * refusing. A refusal that does say something (no
 * claude.ai login, 401, 403, any other HTTP error, an answer of another shape)
 * deletes the reading, so the sidebar shows nothing rather than a figure that
 * may not be the account's. An account with no claude.ai login is looked at
 * again after `EXTRA_USAGE_LOGIN_RECHECK_MS`, or sooner once a turn on it
 * shows one.
 *
 * ## The credential, and what is never done with it
 *
 * Claude Code keeps the login on macOS in the Keychain, service `Claude
 * Code-credentials` when no `CLAUDE_CONFIG_DIR` is set and `Claude
 * Code-credentials-<first 8 hex of sha256(the exact CLAUDE_CONFIG_DIR value)>`
 * when one is, account `$USER`; elsewhere (and as a fallback) in
 * `<config dir>/.credentials.json`. Both hold `{claudeAiOauth: {accessToken,
 * expiresAt, ...}}`. Measured on this Mac: every configured account's item is
 * named that way, an API-key login's item has no `claudeAiOauth`, and the
 * home directory's `.credentials.json` was months stale while the Keychain item
 * was current, which is why the Keychain is read first, and why a Keychain item
 * with no claude.ai login is believed over an expired file.
 *
 * The token is read for one request and dropped: never logged, never stored,
 * never passed to anything but that request's `Authorization` header. An
 * expired token is NOT refreshed, because a refresh rotates the login's
 * refresh token underneath Claude Code; the reading waits for Claude Code's
 * own next turn to refresh it.
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import path from "node:path"

import {
  claimExtraUsageRead,
  extraUsageClaimStands,
  forgetExtraUsageReads,
  recordExtraUsageLogin,
  recordExtraUsageOutcome,
  type ExtraUsageReadState,
  type ExtraUsageReading,
} from "./account-funds.js"
import { DEFAULT_ACCOUNT, accountConfigDirPath, normalizeAccountName } from "./accounts.js"
import { loginKindOf } from "./api-credit-ledger.js"
import { log } from "./logger.js"

export const EXTRA_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
export const EXTRA_USAGE_BETA = "oauth-2025-04-20"
export const EXTRA_USAGE_TIMEOUT_MS = 5_000

/** `showExtraUsage: true` refreshes every account this often. */
export const DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES = 15
/** The shortest refresh interval a number may ask for. */
export const MIN_EXTRA_USAGE_INTERVAL_MINUTES = 5
/** The longest, which is also the longest backoff (`EXTRA_USAGE_MAX_BACKOFF_MS`). */
export const MAX_EXTRA_USAGE_INTERVAL_MINUTES = 60
/** Between two reads of one account after a turn, at least this long, counted over every process. */
export const EXTRA_USAGE_TURN_REFRESH_MS = 60_000
/** A `retry-after` is honoured up to this long. */
export const EXTRA_USAGE_MAX_RETRY_AFTER_MS = 6 * 60 * 60_000
/** Refusals in a row with no `retry-after` wait the interval, doubling each time, up to this. */
export const EXTRA_USAGE_MAX_BACKOFF_MS = MAX_EXTRA_USAGE_INTERVAL_MINUTES * 60_000
/** An account with no claude.ai login is looked at again after this, unless a turn shows one sooner. */
export const EXTRA_USAGE_LOGIN_RECHECK_MS = 6 * 60 * 60_000
/**
 * How long a process waits after recording its attempt before it checks that
 * no other process recorded a newer one in the same instant. A store write
 * takes a few milliseconds; this is the margin that makes two processes
 * starting together cost one read.
 */
export const EXTRA_USAGE_CLAIM_SETTLE_MS = 100
/** A reading counts as current for this many intervals, then the sidebar mutes it. */
export const EXTRA_USAGE_FRESH_INTERVALS = 2

/**
 * `showExtraUsage`: `true` is every `DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES`, a
 * number is that many minutes (clamped to 5 to 60), anything else is off.
 * Returns the interval in milliseconds, or null for off.
 */
export function resolveShowExtraUsage(value: unknown): number | null {
  if (value === true) return DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES * 60_000
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null
  const minutes = Math.min(MAX_EXTRA_USAGE_INTERVAL_MINUTES, Math.max(MIN_EXTRA_USAGE_INTERVAL_MINUTES, value))
  return Math.round(minutes * 60_000)
}

/** The Keychain service Claude Code stores a login under, for a `CLAUDE_CONFIG_DIR` value or none. */
export function credentialServiceName(configDirEnv: string | undefined): string {
  if (!configDirEnv) return "Claude Code-credentials"
  return `Claude Code-credentials-${createHash("sha256").update(configDirEnv).digest("hex").slice(0, 8)}`
}

/**
 * The `CLAUDE_CONFIG_DIR` a spawn for `account` runs with: the account's own
 * directory as its wrapper exports it, or for the default account whatever
 * the environment already has (usually nothing).
 */
export function spawnConfigDirEnv(account: string): string | undefined {
  const normalized = normalizeAccountName(account) || DEFAULT_ACCOUNT
  if (normalized === DEFAULT_ACCOUNT) return process.env.CLAUDE_CONFIG_DIR || undefined
  return accountConfigDirPath(normalized)
}

export interface ExtraUsageDeps {
  platform?: string
  /** Reads one Keychain item's secret, or undefined. Only ever handed to `tokenFromCredentials`. */
  readKeychain?: (service: string) => Promise<string | undefined>
  readCredentialsFile?: (file: string) => Promise<string | undefined>
  fetchImpl?: typeof fetch
  url?: string
  now?: () => number
  timeoutMs?: number
  /** The wait between recording an attempt and checking it stands (`EXTRA_USAGE_CLAIM_SETTLE_MS`). */
  claimSettleMs?: number
}

const MAX_SECRET_BYTES = 64 * 1024

function defaultReadKeychain(service: string): Promise<string | undefined> {
  let account: string
  try {
    account = process.env.USER || userInfo().username
  } catch {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-s", service, "-a", account, "-w"],
      { timeout: 5_000, maxBuffer: MAX_SECRET_BYTES, encoding: "utf8" },
      (error, stdout) => resolve(error ? undefined : stdout),
    )
  })
}

async function defaultReadCredentialsFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8")
  } catch {
    return undefined
  }
}

/** What a credentials blob says: a usable access token, a claude.ai login whose token expired, or none. */
type LoginRead = { token: string } | { expired: true } | { none: true }

function loginFromCredentials(raw: string | undefined, now: number): LoginRead {
  if (!raw) return { none: true }
  try {
    const oauth = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } })
      ?.claudeAiOauth
    if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken) return { none: true }
    // A minute's margin: a token that ends mid-request is answered 401 anyway.
    if (typeof oauth.expiresAt === "number" && oauth.expiresAt < now + 60_000) return { expired: true }
    return { token: oauth.accessToken }
  } catch {
    return { none: true }
  }
}

/** The access token in a credentials blob, if it is a claude.ai login that has not expired. */
export function tokenFromCredentials(raw: string | undefined, now: number): string | undefined {
  const login = loginFromCredentials(raw, now)
  return "token" in login ? login.token : undefined
}

/**
 * The login for a spawn's `CLAUDE_CONFIG_DIR`, Keychain first on macOS, then
 * the config dir's `.credentials.json`. A Keychain item that holds no
 * claude.ai login (an API key) is believed over an expired file.
 */
async function readOauthLogin(configDirEnv: string | undefined, deps: ExtraUsageDeps): Promise<LoginRead> {
  const now = (deps.now ?? Date.now)()
  const platform = deps.platform ?? process.platform
  let fromKeychain: LoginRead | undefined
  if (platform === "darwin") {
    const raw = await (deps.readKeychain ?? defaultReadKeychain)(credentialServiceName(configDirEnv))
    const login = loginFromCredentials(raw, now)
    if ("token" in login) return login
    if (raw) fromKeychain = login
  }
  const dir = configDirEnv || path.join(homedir(), ".claude")
  const fromFile = loginFromCredentials(
    await (deps.readCredentialsFile ?? defaultReadCredentialsFile)(path.join(dir, ".credentials.json")),
    now,
  )
  if ("token" in fromFile) return fromFile
  return fromKeychain ?? fromFile
}

/**
 * The login's access token for a spawn's `CLAUDE_CONFIG_DIR`, Keychain first
 * on macOS, then the config dir's `.credentials.json`. Undefined for an API-key
 * login, a missing or expired one, and on any failure.
 */
export async function readOauthAccessToken(
  configDirEnv: string | undefined,
  deps: ExtraUsageDeps = {},
): Promise<string | undefined> {
  const login = await readOauthLogin(configDirEnv, deps)
  return "token" in login ? login.token : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** The `extra_usage` block of the endpoint's answer as a reading, or null for any other shape. */
export function parseExtraUsage(body: unknown): Omit<ExtraUsageReading, "observedAt"> | null {
  const extra = (body as { extra_usage?: unknown } | null)?.extra_usage as Record<string, unknown> | undefined
  if (!extra || typeof extra !== "object" || typeof extra.is_enabled !== "boolean") return null
  const decimals = count(extra.decimal_places) ?? 2
  const usedMinor = count(extra.used_credits)
  const limitMinor = count(extra.monthly_limit)
  const currency = typeof extra.currency === "string" && /^[A-Z]{3}$/.test(extra.currency) ? extra.currency : undefined
  return {
    enabled: extra.is_enabled,
    ...(usedMinor === undefined ? {} : { usedMinor }),
    ...(limitMinor === undefined ? {} : { limitMinor }),
    decimals: Math.min(6, Math.round(decimals)),
    ...(currency ? { currency } : {}),
    ...(extra.spend_limit_reached === true ? { limitReached: true } : {}),
  }
}

/**
 * A `retry-after` header in milliseconds from `now`: whole seconds, or an
 * HTTP date (a date in the past is zero). Undefined when absent or unreadable.
 */
export function parseRetryAfter(value: string | null | undefined, now: number): number | undefined {
  const text = value?.trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) return Number(text) * 1000
  // An HTTP date names its weekday and month; `Date.parse` reads far more.
  if (!/[a-z]/i.test(text)) return undefined
  const at = Date.parse(text)
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined
}

export type ExtraUsageFetch =
  | { kind: "reading"; reading: Omit<ExtraUsageReading, "observedAt"> }
  | { kind: "no-token" }
  | { kind: "refused"; reason: string; retryAfterMs?: number }

/** One read of the endpoint for a spawn's `CLAUDE_CONFIG_DIR`. Never throws. */
export async function fetchExtraUsage(
  configDirEnv: string | undefined,
  deps: ExtraUsageDeps = {},
): Promise<ExtraUsageFetch> {
  let login: LoginRead
  try {
    login = await readOauthLogin(configDirEnv, deps)
  } catch {
    login = { none: true }
  }
  if ("expired" in login) return { kind: "refused", reason: "login-expired" }
  if (!("token" in login)) return { kind: "no-token" }
  let token: string | undefined = login.token
  login = { none: true }
  try {
    const response = await (deps.fetchImpl ?? fetch)(deps.url ?? EXTRA_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": EXTRA_USAGE_BETA,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(deps.timeoutMs ?? EXTRA_USAGE_TIMEOUT_MS),
    })
    token = undefined
    if (!response.ok) {
      let header: string | null | undefined
      try {
        header = response.headers?.get?.("retry-after")
      } catch {
        header = undefined
      }
      const retryAfterMs = parseRetryAfter(header, (deps.now ?? Date.now)())
      return {
        kind: "refused",
        reason: `http-${response.status}`,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
      }
    }
    const reading = parseExtraUsage(await response.json())
    return reading ? { kind: "reading", reading } : { kind: "refused", reason: "unexpected-shape" }
  } catch (error) {
    return {
      kind: "refused",
      reason: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "request-failed",
    }
  } finally {
    token = undefined
  }
}

/**
 * A refusal that says nothing about the account: the endpoint was busy or
 * unreachable (HTTP 408, 429, 5xx, a timeout, a network error), or the access
 * token expired and Claude Code has not refreshed it yet. The reading stays.
 */
export function isTransientRefusal(reason: string): boolean {
  if (reason === "timeout" || reason === "request-failed" || reason === "login-expired") return true
  const status = /^http-(\d{3})$/.exec(reason)?.[1]
  if (!status) return false
  const code = Number(status)
  return code === 408 || code === 429 || code >= 500
}

/** What a read leaves behind: the reading, the next read state, and what to say about it. */
export interface ExtraUsageReadPlan {
  /** `undefined` keeps the stored reading, `null` deletes it, a value replaces it. */
  reading: Omit<ExtraUsageReading, "observedAt"> | null | undefined
  next: (previous: ExtraUsageReadState) => ExtraUsageReadState
  /** The refusal's reason token; absent for a reading. */
  reason?: string
}

/**
 * The policy, in one place (h #g344): a reading clears every refusal; no
 * claude.ai login deletes the reading and waits `EXTRA_USAGE_LOGIN_RECHECK_MS`;
 * a transient refusal that made a request keeps it and backs off (from the
 * attempt, so a first refusal waits exactly one interval, or longer when its
 * `retry-after` asks); an expired token keeps it and waits nothing extra;
 * anything else deletes it.
 */
export function planExtraUsageRead(
  result: ExtraUsageFetch,
  times: { attemptedAt: number; now: number; intervalMs: number },
): ExtraUsageReadPlan {
  const kept = (previous: ExtraUsageReadState): ExtraUsageReadState => ({
    ...(previous.attemptedAt === undefined ? {} : { attemptedAt: previous.attemptedAt }),
    ...(previous.apiKeyAt === undefined ? {} : { apiKeyAt: previous.apiKeyAt }),
  })
  if (result.kind === "reading") {
    return {
      reading: { ...result.reading, freshUntil: times.now + EXTRA_USAGE_FRESH_INTERVALS * times.intervalMs },
      next: kept,
    }
  }
  const reason = result.kind === "no-token" ? "no-oauth-login" : result.reason
  const refused = (previous: ExtraUsageReadState): ExtraUsageReadState => ({
    ...kept(previous),
    refusal: reason,
    refusedAt: times.now,
  })
  if (result.kind === "no-token") {
    return {
      reading: null,
      reason,
      next: (previous) => ({ ...refused(previous), notBefore: times.now + EXTRA_USAGE_LOGIN_RECHECK_MS }),
    }
  }
  if (!isTransientRefusal(reason)) return { reading: null, reason, next: refused }
  if (reason === "login-expired") {
    return {
      reading: undefined,
      reason,
      next: (previous) => ({
        ...refused(previous),
        ...(previous.failures === undefined ? {} : { failures: previous.failures }),
      }),
    }
  }
  return {
    reading: undefined,
    reason,
    next: (previous) => {
      const failures = (previous.failures ?? 0) + 1
      const backoff = times.attemptedAt + Math.min(EXTRA_USAGE_MAX_BACKOFF_MS, times.intervalMs * 2 ** (failures - 1))
      // A `retry-after` can only make the wait longer: measured 2026-12-12,
      // the endpoint answered `429` with `retry-after: 0` while it kept
      // refusing, which read literally would be no backoff at all.
      const asked =
        result.retryAfterMs === undefined
          ? 0
          : times.now + Math.min(EXTRA_USAGE_MAX_RETRY_AFTER_MS, result.retryAfterMs)
      return { ...refused(previous), failures, notBefore: Math.max(backoff, asked) }
    },
  }
}

let depsForTests: ExtraUsageDeps | undefined

/** Test seam: what every read uses when its caller passes no deps (`null` restores the real ones). */
export function _setExtraUsageDepsForTests(deps: ExtraUsageDeps | null): void {
  depsForTests = deps ?? undefined
}

/** This process's own attempts, the fallback when the store cannot be written. */
const lastAttempt = new Map<string, number>()
const inFlight = new Map<string, Promise<void>>()

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * Read `account`'s extra usage and record what came back. Skipped, with no
 * credential read and no request, when any opencode process started a read of
 * the account less than `minGapMs` ago, while a backoff another read recorded
 * runs, or once a turn showed the account logs in with an API key; a refresh
 * already running in this process for the account is shared. The watch passes
 * most of its interval as `minGapMs`, a turn `EXTRA_USAGE_TURN_REFRESH_MS`.
 */
export function refreshExtraUsage(
  account: string,
  options: { minGapMs?: number; deps?: ExtraUsageDeps; intervalMs?: number } = {},
): Promise<void> {
  const name = normalizeAccountName(account) || DEFAULT_ACCOUNT
  const deps = options.deps ?? depsForTests
  const clock = deps?.now ?? Date.now
  const running = inFlight.get(name)
  if (running) return running
  const attemptedAt = clock()
  const minGapMs = Math.max(0, options.minGapMs ?? 0)
  const last = lastAttempt.get(name)
  if (last !== undefined && attemptedAt >= last && attemptedAt - last < minGapMs) return Promise.resolve()
  const claim = claimExtraUsageRead(name, minGapMs, attemptedAt)
  if (!claim.claimed) {
    log.debug("extra usage read skipped", { account: name, reason: claim.why })
    return Promise.resolve()
  }
  lastAttempt.set(name, attemptedAt)
  const run = (async () => {
    await settle(deps?.claimSettleMs ?? EXTRA_USAGE_CLAIM_SETTLE_MS)
    if (!extraUsageClaimStands(name, attemptedAt, clock())) {
      log.debug("extra usage read skipped", { account: name, reason: "another-process" })
      return
    }
    const result = await fetchExtraUsage(spawnConfigDirEnv(name), deps)
    const now = clock()
    const intervalMs = options.intervalMs ?? extraUsageWatchIntervalMs() ?? DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES * 60_000
    const plan = planExtraUsageRead(result, { attemptedAt, now, intervalMs })
    const previous = recordExtraUsageOutcome(name, { reading: plan.reading, next: plan.next }, now)
    if (result.kind === "reading") {
      log.info("read the account's extra usage", {
        account: name,
        enabled: result.reading.enabled,
        usedMinor: result.reading.usedMinor ?? null,
        limitMinor: result.reading.limitMinor ?? null,
        currency: result.reading.currency ?? null,
      })
      return
    }
    const next = plan.next({ ...previous, attemptedAt })
    const data = {
      account: name,
      reason: plan.reason,
      kept: plan.reading === undefined,
      retryInMs: Math.max(0, (next.notBefore ?? attemptedAt + intervalMs) - now),
    }
    // Once per account per change of reason, counted over every process:
    // the store holds the reason the last read left.
    if (previous?.refusal !== plan.reason) log.info("could not read the account's extra usage", data)
    else log.debug("could not read the account's extra usage", data)
  })()
    .catch((error) => log.debug("extra usage read failed", { account: name, error: String(error) }))
    .finally(() => inFlight.delete(name))
  inFlight.set(name, run)
  return run
}

/** One pass of the watch: every account, each at most once per `intervalMs` over every process. */
export function runExtraUsagePass(
  accounts: readonly string[],
  options: { intervalMs: number; deps?: ExtraUsageDeps },
): Promise<void> {
  // A tenth of the interval of slack, so a timer a moment early never skips a
  // whole interval behind another process's read.
  const minGapMs = Math.round(options.intervalMs * 0.9)
  return Promise.all(
    accounts.map((account) =>
      refreshExtraUsage(account, { minGapMs, deps: options.deps, intervalMs: options.intervalMs }),
    ),
  ).then(() => undefined)
}

/**
 * Run a pass now and then every `intervalMs` (an unref'd timer, so it never
 * keeps opencode alive). Returns the function that stops it. Accounts with no
 * claude.ai login (an API key) never get a reading and are looked at rarely.
 */
export function startExtraUsageWatch(options: {
  accounts: readonly string[]
  intervalMs: number
  deps?: ExtraUsageDeps
}): () => void {
  const accounts = [...new Set(options.accounts.map((account) => normalizeAccountName(account) || DEFAULT_ACCOUNT))]
  const pass = () => void runExtraUsagePass(accounts, { intervalMs: options.intervalMs, deps: options.deps })
  pass()
  const timer = setInterval(pass, options.intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/**
 * Where this process's watch lives: one entry on `globalThis` under a
 * versioned `Symbol.for` key, shared by every copy of the plugin a process
 * loads. opencode 2 re-imports a rebuild into every running opencode and the
 * new copy takes over at the first quiet turn (h #g268, h #g269), so the
 * entry is a contract between builds, as `src/plugin-copies.ts`'s is: its
 * shape (`WatchEntry`) may only grow, and a change an older build's code
 * could not run under takes a new key, with the old key added to
 * `RETIRED_WATCH_KEYS` so the new build stops what an old one left running.
 */
const WATCH_KEY = Symbol.for("opencode-claude-code-plugin.extra-usage-watch.v2")

/**
 * Keys an older build kept its watch under. `.v1` is v0.83.0's (h #g342): it
 * read per process and deleted the reading on a 429, and its key string is the
 * same `"<interval>|<accounts>"` this build writes, so without retiring it a
 * window that loads this build without a restart kept the old watch (h #g344).
 * Every `.v1` entry has `stop()`.
 */
const RETIRED_WATCH_KEYS = [Symbol.for("opencode-claude-code-plugin.extra-usage-watch.v1")]

/**
 * The watch entry. A contract between builds: fields may be added, never
 * removed, renamed or given another meaning (h #g344).
 */
interface WatchEntry {
  /** `"<interval ms>|<sorted accounts>"`: the settings the watch runs with. */
  key: string
  /** Stops the watch's timer. Never throws in this build; an older one's is called inside a try. */
  stop: () => void
  /** The interval in ms (h #g344). */
  intervalMs?: number
}

function watchRegistry(): Record<symbol, WatchEntry | undefined> {
  return globalThis as unknown as Record<symbol, WatchEntry | undefined>
}

/**
 * Stop and clear every watch an older build left under a retired key. A
 * throwing `stop()` is swallowed, because what matters is that this build's
 * watch starts; the entry is cleared either way. Cheap when there is none:
 * one property read per retired key.
 */
function retireOlderWatches(): void {
  const registry = watchRegistry()
  for (const key of RETIRED_WATCH_KEYS) {
    const entry = registry[key]
    if (!entry) continue
    try {
      entry.stop()
    } catch (error) {
      log.debug("could not stop an older build's extra usage watch", { error: String(error) })
    }
    registry[key] = undefined
    log.info("stopped an older build's extra usage watch")
  }
}

/** The running watch's interval, or null when `showExtraUsage` is off in this process. */
export function extraUsageWatchIntervalMs(): number | null {
  const running = watchRegistry()[WATCH_KEY]
  if (!running) return null
  return running.intervalMs ?? DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES * 60_000
}

function stopWatch(): void {
  const registry = watchRegistry()
  registry[WATCH_KEY]?.stop()
  registry[WATCH_KEY] = undefined
}

/**
 * Start the watch for `showExtraUsage`, once per opencode process: both
 * majors call this on every configuration pass (opencode 2 on every provider
 * reload) and every copy of the plugin a rebuild loads calls it too
 * (h #g268), so the running watch is kept on a process-wide key and replaced
 * only when the accounts or the interval changed. A watch an older build left
 * under a retired key is stopped first, on every pass, so a rebuild loaded
 * without a restart never runs beside it. `intervalMs` null stops it and
 * forgets every reading, because nothing would refresh them (h #g344).
 */
export function ensureExtraUsageWatch(
  accounts: readonly string[] | null | undefined,
  intervalMs: number | null,
): void {
  retireOlderWatches()
  const registry = watchRegistry()
  const list = (accounts && accounts.length > 0 ? accounts : [DEFAULT_ACCOUNT])
    .map((account) => normalizeAccountName(account) || DEFAULT_ACCOUNT)
    .sort()
  const key = intervalMs === null ? "" : `${intervalMs}|${list.join(",")}`
  const running = registry[WATCH_KEY]
  if (running?.key === key) return
  stopWatch()
  if (intervalMs === null) {
    forgetExtraUsageReads()
    return
  }
  registry[WATCH_KEY] = { key, stop: startExtraUsageWatch({ accounts: list, intervalMs }), intervalMs }
}

/** What this process last noted of each account's login, so an unchanged turn costs a map lookup. */
const notedLogins = new Map<string, boolean>()

/**
 * The `system`/`init` frame of a turn on `account` said how it logs in. An API
 * key marks the account never to be read; a claude.ai login lifts that and a
 * wait for a login check. Nothing unless the watch runs in this process.
 */
export function noteExtraUsageLogin(account: string, apiKeySource: string | undefined, now: number = Date.now()): void {
  if (!watchRegistry()[WATCH_KEY]) return
  const kind = loginKindOf(apiKeySource)
  if (kind !== "api-key" && kind !== "subscription") return
  const name = normalizeAccountName(account) || DEFAULT_ACCOUNT
  const apiKey = kind === "api-key"
  if (notedLogins.get(name) === apiKey) return
  notedLogins.set(name, apiKey)
  try {
    if (recordExtraUsageLogin(name, apiKey, now)) {
      log.info("extra usage reads follow how the account logs in", { account: name, login: kind })
    }
  } catch (error) {
    log.debug("could not record how the account logs in", { error: String(error) })
  }
}

/** Test seam: forget this process's attempts and stop the watch, leaving the store alone. */
export function _resetExtraUsageRefreshes(): void {
  lastAttempt.clear()
  inFlight.clear()
  notedLogins.clear()
  stopWatch()
}
