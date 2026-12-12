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
 * was current, which is why the Keychain is read first.
 *
 * The token is read for one request and dropped: never logged, never stored,
 * never passed to anything but that request's `Authorization` header. An
 * expired token is NOT refreshed, because a refresh rotates the login's
 * refresh token underneath Claude Code; the reading waits for Claude Code's
 * own next turn to refresh it. Any failure (no token, expired, an HTTP error,
 * a timeout, a body of another shape) deletes the account's reading, so the
 * sidebar shows nothing rather than an old figure.
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { homedir, userInfo } from "node:os"
import path from "node:path"

import { recordExtraUsageReading, type ExtraUsageReading } from "./account-funds.js"
import { DEFAULT_ACCOUNT, accountConfigDirPath, normalizeAccountName } from "./accounts.js"
import { log } from "./logger.js"

export const EXTRA_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
export const EXTRA_USAGE_BETA = "oauth-2025-04-20"
export const EXTRA_USAGE_TIMEOUT_MS = 5_000

/** `showExtraUsage: true` refreshes every account this often. */
export const DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES = 15
/** The shortest refresh interval a number may ask for. */
export const MIN_EXTRA_USAGE_INTERVAL_MINUTES = 5
/** The longest, which is also how long a reading stays on screen (`EXTRA_USAGE_READING_MAX_AGE_MS`). */
export const MAX_EXTRA_USAGE_INTERVAL_MINUTES = 60
/** Between two reads of one account after a turn, at least this long. */
export const EXTRA_USAGE_TURN_REFRESH_MS = 60_000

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

/** The access token in a credentials blob, if it is a claude.ai login that has not expired. */
export function tokenFromCredentials(raw: string | undefined, now: number): string | undefined {
  if (!raw) return undefined
  try {
    const oauth = (JSON.parse(raw) as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } })
      ?.claudeAiOauth
    if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken) return undefined
    // A minute's margin: a token that ends mid-request is answered 401 anyway.
    if (typeof oauth.expiresAt === "number" && oauth.expiresAt < now + 60_000) return undefined
    return oauth.accessToken
  } catch {
    return undefined
  }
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
  const now = (deps.now ?? Date.now)()
  const platform = deps.platform ?? process.platform
  if (platform === "darwin") {
    const fromKeychain = tokenFromCredentials(
      await (deps.readKeychain ?? defaultReadKeychain)(credentialServiceName(configDirEnv)),
      now,
    )
    if (fromKeychain) return fromKeychain
  }
  const dir = configDirEnv || path.join(homedir(), ".claude")
  return tokenFromCredentials(
    await (deps.readCredentialsFile ?? defaultReadCredentialsFile)(path.join(dir, ".credentials.json")),
    now,
  )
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

export type ExtraUsageFetch =
  | { kind: "reading"; reading: Omit<ExtraUsageReading, "observedAt"> }
  | { kind: "no-token" }
  | { kind: "refused"; reason: string }

/** One read of the endpoint for a spawn's `CLAUDE_CONFIG_DIR`. Never throws. */
export async function fetchExtraUsage(
  configDirEnv: string | undefined,
  deps: ExtraUsageDeps = {},
): Promise<ExtraUsageFetch> {
  let token: string | undefined
  try {
    token = await readOauthAccessToken(configDirEnv, deps)
  } catch {
    token = undefined
  }
  if (!token) return { kind: "no-token" }
  try {
    const response = await (deps.fetchImpl ?? fetch)(deps.url ?? EXTRA_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": EXTRA_USAGE_BETA,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(deps.timeoutMs ?? EXTRA_USAGE_TIMEOUT_MS),
    })
    if (!response.ok) return { kind: "refused", reason: `http-${response.status}` }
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

let depsForTests: ExtraUsageDeps | undefined

/** Test seam: what every read uses when its caller passes no deps (`null` restores the real ones). */
export function _setExtraUsageDepsForTests(deps: ExtraUsageDeps | null): void {
  depsForTests = deps ?? undefined
}

const lastRead = new Map<string, number>()
const inFlight = new Map<string, Promise<void>>()

/**
 * Read `account`'s extra usage and record it, or delete its reading. With
 * `minGapMs` a read is skipped when the account was read that recently, which
 * is what a turn asks for; a refresh already running for the account is shared.
 */
export function refreshExtraUsage(
  account: string,
  options: { minGapMs?: number; deps?: ExtraUsageDeps } = {},
): Promise<void> {
  const name = normalizeAccountName(account) || DEFAULT_ACCOUNT
  const deps = options.deps ?? depsForTests
  const now = (deps?.now ?? Date.now)()
  const running = inFlight.get(name)
  if (running) return running
  const last = lastRead.get(name)
  if (options.minGapMs !== undefined && last !== undefined && now - last < options.minGapMs) {
    return Promise.resolve()
  }
  lastRead.set(name, now)
  const run = (async () => {
    const result = await fetchExtraUsage(spawnConfigDirEnv(name), deps)
    if (result.kind === "reading") {
      recordExtraUsageReading(name, result.reading, (deps?.now ?? Date.now)())
      log.info("read the account's extra usage", {
        account: name,
        enabled: result.reading.enabled,
        usedMinor: result.reading.usedMinor ?? null,
        limitMinor: result.reading.limitMinor ?? null,
        currency: result.reading.currency ?? null,
      })
      return
    }
    recordExtraUsageReading(name, null, (deps?.now ?? Date.now)())
    log.debug("no extra usage reading for the account", {
      account: name,
      reason: result.kind === "refused" ? result.reason : "no-oauth-login",
    })
  })().finally(() => inFlight.delete(name))
  inFlight.set(name, run)
  return run
}

/**
 * Read every account now and then every `intervalMs` (an unref'd timer, so it
 * never keeps opencode alive). Returns the function that stops it. Accounts
 * with no claude.ai login (an API key) simply never get a reading.
 */
export function startExtraUsageWatch(options: {
  accounts: readonly string[]
  intervalMs: number
  deps?: ExtraUsageDeps
}): () => void {
  const accounts = [...new Set(options.accounts.map((account) => normalizeAccountName(account) || DEFAULT_ACCOUNT))]
  const readAll = () => {
    for (const account of accounts) void refreshExtraUsage(account, { deps: options.deps })
  }
  readAll()
  const timer = setInterval(readAll, options.intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

const WATCH_KEY = Symbol.for("opencode-claude-code-plugin.extra-usage-watch.v1")

interface WatchEntry {
  key: string
  stop: () => void
}

/**
 * Start the watch for `showExtraUsage`, once per opencode process: both
 * majors call this on every configuration pass (opencode 2 on every provider
 * reload) and every copy of the plugin a rebuild loads calls it too
 * (h #g268), so the running watch is kept on a process-wide key and replaced
 * only when the accounts or the interval changed. `intervalMs` null stops it.
 */
export function ensureExtraUsageWatch(
  accounts: readonly string[] | null | undefined,
  intervalMs: number | null,
): void {
  const registry = globalThis as unknown as Record<symbol, WatchEntry | undefined>
  const list = (accounts && accounts.length > 0 ? accounts : [DEFAULT_ACCOUNT])
    .map((account) => normalizeAccountName(account) || DEFAULT_ACCOUNT)
    .sort()
  const key = intervalMs === null ? "" : `${intervalMs}|${list.join(",")}`
  const running = registry[WATCH_KEY]
  if (running?.key === key) return
  running?.stop()
  registry[WATCH_KEY] = undefined
  if (intervalMs === null) return
  registry[WATCH_KEY] = { key, stop: startExtraUsageWatch({ accounts: list, intervalMs }) }
}

/** Test seam: forget when each account was last read. */
export function _resetExtraUsageRefreshes(): void {
  lastRead.clear()
  inFlight.clear()
  ensureExtraUsageWatch(null, null)
}
