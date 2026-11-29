/**
 * The prompt-cache keepalive (`cacheKeepalive`, h #g330).
 *
 * Claude Code keeps a headless conversation's cache warm for nobody: its own
 * idle compaction runs in the TUI and never in a `--print` child (h #g304),
 * so after an hour of idle the next turn rewrites the whole context. Over 30
 * days on the maintainer's machine that was 253 calls, a median context of
 * 307,773 tokens, and $708.78 at API prices. A `side_question` on the live
 * process reads the conversation's cache and writes almost nothing to it
 * (h #g299), and the measurement in h #g330 shows it renews a 1-hour cache,
 * so after a served turn this module schedules one at 0.9 of the TTL the
 * turn's last API call wrote, counted from that call, and again after each
 * ping, up to a cap per idle stretch. Two by the numbers: more than about six
 * pings per stretch costs more than the rebuilds it avoids.
 *
 * Every decision is a pure function with an injected clock; the scheduler
 * holds one entry per session key and asks its deps about the world at fire
 * time. It imports nothing that touches the session manager, which imports
 * it to cancel an entry wherever a key's process changes.
 */

import { log } from "./logger.js"

/** `cacheKeepalive: true`: pings per idle stretch. */
export const DEFAULT_KEEPALIVE_PINGS = 2
/** The most pings per idle stretch a number may ask for; more is refused. */
export const MAX_KEEPALIVE_PINGS = 4
/** When a ping goes out, as a fraction of the TTL, counted from the last call. */
export const KEEPALIVE_TTL_FRACTION = 0.9
/** The 1-hour TTL, which is what a subscription login writes by default. */
export const ONE_HOUR_CACHE_TTL_MS = 3_600_000
/**
 * How close to the cache's expiry a ping is still sent. A timer that fires
 * late (a Mac that slept, h #g316) and finds less than this left skips: a ping
 * that lands after the expiry rewrites the whole context, which is the cost
 * it exists to avoid. Capped at 5% of the TTL so the test seam's short TTL
 * keeps the same shape.
 */
export const KEEPALIVE_EXPIRY_MARGIN_MS = 60_000
/** How long a ping may take before it counts as failed. */
export const KEEPALIVE_PING_TIMEOUT_MS = 60_000
/** A ping that finds another side question in flight tries again this much later. */
export const KEEPALIVE_ASIDE_RETRY_MS = 15_000
/** opencode's own warming prompt, word for word, so both read the same. */
export const KEEPALIVE_QUESTION =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

/**
 * The test seam: the length of a 1-hour TTL in milliseconds, so a fake CLI
 * can be pinged within a test (the way `CLAUDE_CODE_RESULT_FALLBACK_MS`
 * works). Every rule keeps its shape: the ping at 0.9 of it, the expiry at
 * all of it.
 */
export const KEEPALIVE_TTL_ENV = "CLAUDE_CODE_CACHE_KEEPALIVE_TTL_MS"

export type CacheTtl = "1h" | "5m"

export type KeepaliveSkipReason =
  | "interactive-transport"
  | "default-affinity"
  | "failed-turn"
  | "no-usage"
  | "ttl-5m"
  | "ttl-unknown"
  | "account-limited"
  | "process-gone"
  | "busy"
  | "cache-expired"
  | "child-session"
  | "parent-unknown"
  | "ping-failed"

const warnedOptionValues = new Set<string>()

/**
 * The pings per idle stretch the option asks for; 0 is off. `true` is the
 * default of two, an integer from 1 to the cap is itself, a larger integer is
 * refused down to the cap with one WARN, and anything else is off with one
 * WARN.
 */
export function resolveCacheKeepalive(value: unknown): number {
  if (value === undefined || value === null || value === false || value === 0) return 0
  if (value === true) return DEFAULT_KEEPALIVE_PINGS
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    if (value <= MAX_KEEPALIVE_PINGS) return value
    if (firstWarning(`cap:${value}`)) {
      log.warn("cacheKeepalive asks for more pings than the cap; using the cap", {
        requested: value,
        cap: MAX_KEEPALIVE_PINGS,
      })
    }
    return MAX_KEEPALIVE_PINGS
  }
  if (firstWarning(`invalid:${String(value)}`)) {
    log.warn("cacheKeepalive is not true, false or a whole number; keepalive is off", {
      valueType: typeof value,
    })
  }
  return 0
}

function firstWarning(key: string): boolean {
  if (warnedOptionValues.has(key)) return false
  warnedOptionValues.add(key)
  return true
}

/** The length of a TTL in milliseconds, the 1-hour one through the test seam. */
export function cacheTtlMs(ttl: CacheTtl, env: NodeJS.ProcessEnv = process.env): number {
  if (ttl === "5m") return 300_000
  const override = Number(env[KEEPALIVE_TTL_ENV])
  return Number.isFinite(override) && override > 0 ? override : ONE_HOUR_CACHE_TTL_MS
}

/** The margin a ping keeps from the expiry; see `KEEPALIVE_EXPIRY_MARGIN_MS`. */
export function keepaliveExpiryMarginMs(ttlMs: number): number {
  return Math.min(KEEPALIVE_EXPIRY_MARGIN_MS, ttlMs * 0.05)
}

/**
 * Which TTL a call's usage wrote, read off `cache_creation` as Claude Code
 * 2.1.322 reports it (`ephemeral_1h_input_tokens`, `ephemeral_5m_input_tokens`).
 * Any 5-minute write means the conversation's newest entries expire in five
 * minutes, so it wins. A call that wrote nothing says nothing, and the caller
 * falls back to what the process last wrote.
 */
export function cacheTtlWritten(usage: unknown): CacheTtl | undefined {
  if (!usage || typeof usage !== "object") return undefined
  const split = (usage as { cache_creation?: unknown }).cache_creation
  if (!split || typeof split !== "object") return undefined
  const count = (value: unknown): number => (typeof value === "number" && value > 0 ? value : 0)
  if (count((split as { ephemeral_5m_input_tokens?: unknown }).ephemeral_5m_input_tokens) > 0) return "5m"
  if (count((split as { ephemeral_1h_input_tokens?: unknown }).ephemeral_1h_input_tokens) > 0) return "1h"
  return undefined
}

/** The context a call read and wrote: what a ping on it will read. */
export function callContextTokens(usage: unknown): number {
  if (!usage || typeof usage !== "object") return 0
  const value = (key: string): number => {
    const raw = (usage as Record<string, unknown>)[key]
    return typeof raw === "number" && raw > 0 ? raw : 0
  }
  return value("input_tokens") + value("cache_read_input_tokens") + value("cache_creation_input_tokens")
}

export interface KeepalivePlanInput {
  cap: number
  interactive: boolean
  affinity: string
  /** The turn failed, or ended on an error. */
  failed: boolean
  ttl: CacheTtl | undefined
  /** When the turn's last API call was sent. */
  lastCallAt: number | undefined
  accountLimited: boolean
  /**
   * Whether the conversation is a subagent's, when that is already known (an
   * earlier turn asked); undefined is checked again at fire time.
   */
  childSession?: boolean
}

export type KeepalivePlan =
  | { schedule: true; fireAt: number; expiresAt: number; ttlMs: number }
  | { schedule: false; reason: KeepaliveSkipReason }

/**
 * Whether a served turn gets a keepalive, and when its first ping fires. The
 * caller has already left out compaction keys and an option that is off.
 */
export function planKeepalive(input: KeepalivePlanInput, env: NodeJS.ProcessEnv = process.env): KeepalivePlan {
  if (input.interactive) return { schedule: false, reason: "interactive-transport" }
  if (input.affinity === "default") return { schedule: false, reason: "default-affinity" }
  if (input.failed) return { schedule: false, reason: "failed-turn" }
  if (input.lastCallAt === undefined) return { schedule: false, reason: "no-usage" }
  if (input.ttl === undefined) return { schedule: false, reason: "ttl-unknown" }
  // A 5-minute cache would take a ping every four and a half minutes, and no
  // measurement here says that pays (h #g330): 1-hour caches only.
  if (input.ttl === "5m") return { schedule: false, reason: "ttl-5m" }
  if (input.accountLimited) return { schedule: false, reason: "account-limited" }
  if (input.childSession === true) return { schedule: false, reason: "child-session" }
  const ttlMs = cacheTtlMs(input.ttl, env)
  return {
    schedule: true,
    fireAt: input.lastCallAt + ttlMs * KEEPALIVE_TTL_FRACTION,
    expiresAt: input.lastCallAt + ttlMs,
    ttlMs,
  }
}

export interface KeepaliveFireInput {
  now: number
  /** When the cache the last call wrote or read runs out. */
  expiresAt: number
  ttlMs: number
  /** The key still runs the process the ping was scheduled for. */
  processCurrent: boolean
  /** A turn, a parked proxy call or an open plan-mode question. */
  busy: boolean
  /** Whether the conversation is a subagent's, or undefined while unknown. */
  childSession: boolean | undefined
  accountLimited: boolean
}

export type KeepaliveFireDecision = { ping: true } | { ping: false; reason: KeepaliveSkipReason }

/** Whether a ping that is due goes out. */
export function keepaliveFireDecision(input: KeepaliveFireInput): KeepaliveFireDecision {
  if (!input.processCurrent) return { ping: false, reason: "process-gone" }
  if (input.busy) return { ping: false, reason: "busy" }
  // Never after the cache has expired: that ping would rewrite the whole
  // context. A timer that fired late after a sleep lands here.
  if (input.now + keepaliveExpiryMarginMs(input.ttlMs) >= input.expiresAt) {
    return { ping: false, reason: "cache-expired" }
  }
  if (input.childSession === true) return { ping: false, reason: "child-session" }
  if (input.childSession === undefined) return { ping: false, reason: "parent-unknown" }
  if (input.accountLimited) return { ping: false, reason: "account-limited" }
  return { ping: true }
}

/** When the next ping fires after one answered at `sentAt`, or null at the cap. */
export function nextKeepalive(input: {
  pings: number
  cap: number
  sentAt: number
  ttlMs: number
}): { fireAt: number; expiresAt: number } | null {
  if (input.pings >= input.cap) return null
  return {
    fireAt: input.sentAt + input.ttlMs * KEEPALIVE_TTL_FRACTION,
    expiresAt: input.sentAt + input.ttlMs,
  }
}

// ---------------------------------------------------------------------------
// The scheduler
// ---------------------------------------------------------------------------

export interface KeepaliveDeps {
  /** The process the key runs now, read without touching LRU order or timers. */
  currentProcess(key: string): object | undefined
  /** A turn in flight, a parked proxy call or an open plan-mode question. */
  isBusy(key: string, process: object): boolean
  /** Another side question (a `/btw`, opencode's warming) is in flight on it. */
  asidePending(process: object): boolean
  /** Whether the conversation is a subagent's; undefined while unknown. */
  childSession(): boolean | undefined
  isAccountLimited(account: string): boolean
  /** Send the side question; resolves once it is answered. */
  ping(process: object): Promise<void>
  now?(): number
  setTimer?(fn: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
}

interface KeepaliveEntry {
  key: string
  process: object
  account: string
  cap: number
  ttlMs: number
  pings: number
  lastCallAt: number
  fireAt: number
  contextTokens: number
  timer: unknown
  deps: KeepaliveDeps
}

const entries = new Map<string, KeepaliveEntry>()
let sentCount = 0
let generateCount = 0
const skipped = new Map<KeepaliveSkipReason, number>()

function nowOf(deps: KeepaliveDeps): number {
  return deps.now ? deps.now() : Date.now()
}

function disarm(entry: KeepaliveEntry): void {
  if (entry.timer === undefined) return
  if (entry.deps.clearTimer) entry.deps.clearTimer(entry.timer)
  else clearTimeout(entry.timer as ReturnType<typeof setTimeout>)
  entry.timer = undefined
}

function arm(entry: KeepaliveEntry, fireAt: number): void {
  disarm(entry)
  entry.fireAt = fireAt
  const delay = Math.max(0, fireAt - nowOf(entry.deps))
  const run = (): void => {
    entry.timer = undefined
    void fire(entry)
  }
  if (entry.deps.setTimer) {
    entry.timer = entry.deps.setTimer(run, delay)
  } else {
    const timer = setTimeout(run, delay)
    timer.unref()
    entry.timer = timer
  }
}

function noteSkip(reason: KeepaliveSkipReason): void {
  skipped.set(reason, (skipped.get(reason) ?? 0) + 1)
}

function end(entry: KeepaliveEntry, reason: KeepaliveSkipReason, error?: unknown): void {
  disarm(entry)
  if (entries.get(entry.key) === entry) entries.delete(entry.key)
  noteSkip(reason)
  log.info("skipped a cache keepalive ping", {
    sessionKey: entry.key,
    reason,
    pings: entry.pings,
    cap: entry.cap,
    ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
  })
}

async function fire(entry: KeepaliveEntry): Promise<void> {
  if (entries.get(entry.key) !== entry) return
  const { deps } = entry
  const now = nowOf(deps)
  const current = deps.currentProcess(entry.key) === entry.process
  if (current && !deps.isBusy(entry.key, entry.process) && deps.asidePending(entry.process)) {
    // A `/btw` or opencode's own warming ping is reading the cache right now.
    // Wait it out rather than end the stretch: a warming ping that finishes
    // restarts this entry's clock (`noteGenerateKeepalive`).
    if (now + KEEPALIVE_ASIDE_RETRY_MS + keepaliveExpiryMarginMs(entry.ttlMs) < entry.lastCallAt + entry.ttlMs) {
      arm(entry, now + KEEPALIVE_ASIDE_RETRY_MS)
      return
    }
  }
  const decision = keepaliveFireDecision({
    now,
    expiresAt: entry.lastCallAt + entry.ttlMs,
    ttlMs: entry.ttlMs,
    processCurrent: current,
    busy: current && (deps.isBusy(entry.key, entry.process) || deps.asidePending(entry.process)),
    childSession: deps.childSession(),
    accountLimited: deps.isAccountLimited(entry.account),
  })
  if (!decision.ping) {
    end(entry, decision.reason)
    return
  }
  const sentAt = now
  try {
    await deps.ping(entry.process)
  } catch (error) {
    if (entries.get(entry.key) === entry) end(entry, "ping-failed", error)
    return
  }
  sentCount += 1
  // A new turn, an exit or a switch took the key while the ping was out. The
  // ping still read (and renewed) the cache and was billed, so it is counted
  // and logged; whatever replaced this entry owns the clock now.
  if (entries.get(entry.key) !== entry) {
    log.info("sent a cache keepalive ping", {
      sessionKey: entry.key,
      source: "keepalive",
      ping: entry.pings + 1,
      cap: entry.cap,
      contextTokens: entry.contextTokens,
      ttlMs: entry.ttlMs,
      ms: nowOf(deps) - sentAt,
      superseded: true,
    })
    return
  }
  recordPing(entry, sentAt, "keepalive", nowOf(deps) - sentAt)
}

function recordPing(
  entry: KeepaliveEntry,
  sentAt: number,
  source: "keepalive" | "generate",
  ms?: number,
): void {
  entry.pings += 1
  entry.lastCallAt = sentAt
  const next = nextKeepalive({ pings: entry.pings, cap: entry.cap, sentAt, ttlMs: entry.ttlMs })
  log.info("sent a cache keepalive ping", {
    sessionKey: entry.key,
    source,
    ping: entry.pings,
    cap: entry.cap,
    contextTokens: entry.contextTokens,
    ttlMs: entry.ttlMs,
    ...(ms === undefined ? {} : { ms }),
    ...(next ? { nextInMs: Math.max(0, next.fireAt - nowOf(entry.deps)) } : { last: true }),
  })
  if (!next) {
    disarm(entry)
    entries.delete(entry.key)
    return
  }
  arm(entry, next.fireAt)
}

export interface KeepaliveScheduleInput extends KeepalivePlanInput {
  key: string
  process: object
  account: string
  /** The last call's usage, for the INFO line's token count. */
  usage: unknown
  deps: KeepaliveDeps
}

/**
 * After a served turn: plan the stretch and arm its first ping. Replaces any
 * entry the key had, because this turn's last call restarted the clock.
 */
export function scheduleKeepalive(input: KeepaliveScheduleInput, env: NodeJS.ProcessEnv = process.env): KeepalivePlan {
  cancelKeepalive(input.key)
  const plan = planKeepalive(input, env)
  if (!plan.schedule) {
    noteSkip(plan.reason)
    log.debug("no cache keepalive for this turn", { sessionKey: input.key, reason: plan.reason })
    return plan
  }
  const entry: KeepaliveEntry = {
    key: input.key,
    process: input.process,
    account: input.account,
    cap: input.cap,
    ttlMs: plan.ttlMs,
    pings: 0,
    lastCallAt: input.lastCallAt!,
    fireAt: plan.fireAt,
    contextTokens: callContextTokens(input.usage),
    timer: undefined,
    deps: input.deps,
  }
  entries.set(input.key, entry)
  arm(entry, plan.fireAt)
  return plan
}

/** Drop a key's entry: a new process took the key, or the old one left. */
export function cancelKeepalive(key: string): void {
  const entry = entries.get(key)
  if (!entry) return
  disarm(entry)
  entries.delete(key)
}

/** Drop the entry of whichever key this process serves: a turn is starting on it. */
export function cancelKeepaliveForProcess(process: object): void {
  for (const entry of entries.values()) {
    if (entry.process === process) cancelKeepalive(entry.key)
  }
}

/** Drop every entry of one opencode session: a compaction runs for it. */
export function cancelKeepalivesForSession(affinity: string): void {
  if (!affinity || affinity === "default") return
  for (const key of [...entries.keys()]) {
    if (key.includes(`::${affinity}::`)) cancelKeepalive(key)
  }
}

/**
 * opencode's own warming answered a `session.generate` ping on this key's
 * process (h #g299). It read the cache exactly as a keepalive ping does, so it
 * counts as one and restarts the clock: the two never ping twice.
 */
export function noteGenerateKeepalive(key: string, process: object, sentAt: number): void {
  const entry = entries.get(key)
  if (!entry || entry.process !== process) return
  generateCount += 1
  recordPing(entry, sentAt, "generate")
}

export interface KeepaliveScheduledRow {
  sessionKey: string
  nextAt: number
  pings: number
  cap: number
  ttlMs: number
  expiresAt: number
}

export interface KeepaliveSnapshot {
  sent: number
  /** opencode warming pings counted as keepalive pings. */
  generate: number
  skipped: { reason: KeepaliveSkipReason; count: number }[]
  scheduled: KeepaliveScheduledRow[]
}

/** What this process has done, for `/claude-code-doctor`; read-only. */
export function snapshotKeepalive(): KeepaliveSnapshot {
  return {
    sent: sentCount,
    generate: generateCount,
    skipped: [...skipped]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    scheduled: [...entries.values()]
      .map((entry) => ({
        sessionKey: entry.key,
        nextAt: entry.fireAt,
        pings: entry.pings,
        cap: entry.cap,
        ttlMs: entry.ttlMs,
        expiresAt: entry.lastCallAt + entry.ttlMs,
      }))
      .sort((a, b) => a.nextAt - b.nextAt),
  }
}

/** Whether a key has a ping armed (read-only, for tests). */
export function isKeepaliveScheduled(key: string): boolean {
  return entries.has(key)
}

export function _resetKeepaliveForTests(): void {
  for (const entry of entries.values()) disarm(entry)
  entries.clear()
  sentCount = 0
  generateCount = 0
  skipped.clear()
  warnedOptionValues.clear()
}
