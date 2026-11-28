import "./isolate.js"
import assert from "node:assert/strict"
import { beforeEach, test } from "node:test"
import {
  DEFAULT_KEEPALIVE_PINGS,
  KEEPALIVE_ASIDE_RETRY_MS,
  KEEPALIVE_TTL_ENV,
  MAX_KEEPALIVE_PINGS,
  ONE_HOUR_CACHE_TTL_MS,
  _resetKeepaliveForTests,
  cacheTtlMs,
  cacheTtlWritten,
  callContextTokens,
  cancelKeepalive,
  cancelKeepaliveForProcess,
  cancelKeepalivesForSession,
  isKeepaliveScheduled,
  keepaliveExpiryMarginMs,
  keepaliveFireDecision,
  nextKeepalive,
  noteGenerateKeepalive,
  planKeepalive,
  resolveCacheKeepalive,
  scheduleKeepalive,
  snapshotKeepalive,
  type KeepaliveDeps,
  type KeepalivePlanInput,
} from "../src/cache-keepalive.js"

const HOUR = ONE_HOUR_CACHE_TTL_MS
const MINUTE = 60_000
const NO_ENV: NodeJS.ProcessEnv = {}

beforeEach(() => _resetKeepaliveForTests())

test("the option: true is two pings, a whole number up to the cap is itself, anything else is off", () => {
  assert.equal(resolveCacheKeepalive(undefined), 0)
  assert.equal(resolveCacheKeepalive(false), 0)
  assert.equal(resolveCacheKeepalive(0), 0)
  assert.equal(resolveCacheKeepalive(true), DEFAULT_KEEPALIVE_PINGS)
  assert.equal(DEFAULT_KEEPALIVE_PINGS, 2)
  assert.equal(resolveCacheKeepalive(1), 1)
  assert.equal(resolveCacheKeepalive(3), 3)
  assert.equal(resolveCacheKeepalive(MAX_KEEPALIVE_PINGS), MAX_KEEPALIVE_PINGS)
  assert.equal(resolveCacheKeepalive(9), MAX_KEEPALIVE_PINGS, "refused down to the cap")
  assert.equal(resolveCacheKeepalive(-1), 0)
  assert.equal(resolveCacheKeepalive(1.5), 0)
  assert.equal(resolveCacheKeepalive("yes"), 0)
})

test("the TTL is read off the last call's cache_creation split, and a 5-minute write wins", () => {
  assert.equal(cacheTtlWritten({ cache_creation: { ephemeral_1h_input_tokens: 84226, ephemeral_5m_input_tokens: 0 } }), "1h")
  assert.equal(cacheTtlWritten({ cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 12 } }), "5m")
  assert.equal(cacheTtlWritten({ cache_creation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 3 } }), "5m")
  assert.equal(cacheTtlWritten({ cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 } }), undefined)
  assert.equal(cacheTtlWritten({ cache_creation_input_tokens: 500 }), undefined, "no split says nothing")
  assert.equal(cacheTtlWritten(undefined), undefined)
  assert.equal(callContextTokens({ input_tokens: 2, cache_read_input_tokens: 11162, cache_creation_input_tokens: 84226 }), 95390)
  assert.equal(callContextTokens(null), 0)
})

test("the 1-hour TTL can be shortened through the test seam, and the margin scales with it", () => {
  assert.equal(cacheTtlMs("1h", NO_ENV), HOUR)
  assert.equal(cacheTtlMs("1h", { [KEEPALIVE_TTL_ENV]: "2000" }), 2000)
  assert.equal(cacheTtlMs("1h", { [KEEPALIVE_TTL_ENV]: "nonsense" }), HOUR)
  assert.equal(cacheTtlMs("5m", { [KEEPALIVE_TTL_ENV]: "2000" }), 300_000)
  assert.equal(keepaliveExpiryMarginMs(HOUR), MINUTE)
  assert.equal(keepaliveExpiryMarginMs(2000), 100)
})

const servedTurn: KeepalivePlanInput = {
  cap: 2,
  interactive: false,
  affinity: "ses_a",
  failed: false,
  ttl: "1h",
  lastCallAt: 1_000_000,
  accountLimited: false,
}

test("a served turn's first ping fires at 0.9 of the TTL, counted from its last call", () => {
  const plan = planKeepalive(servedTurn, NO_ENV)
  assert.deepEqual(plan, {
    schedule: true,
    fireAt: 1_000_000 + 54 * MINUTE,
    expiresAt: 1_000_000 + HOUR,
    ttlMs: HOUR,
  })
})

test("a turn that cannot be kept warm is refused with its own reason", () => {
  const reason = (change: Partial<KeepalivePlanInput>) => {
    const plan = planKeepalive({ ...servedTurn, ...change }, NO_ENV)
    return plan.schedule ? "scheduled" : plan.reason
  }
  assert.equal(reason({ interactive: true }), "interactive-transport")
  assert.equal(reason({ affinity: "default" }), "default-affinity")
  assert.equal(reason({ failed: true }), "failed-turn")
  assert.equal(reason({ lastCallAt: undefined }), "no-usage")
  assert.equal(reason({ ttl: undefined }), "ttl-unknown")
  assert.equal(reason({ ttl: "5m" }), "ttl-5m")
  assert.equal(reason({ accountLimited: true }), "account-limited")
  assert.equal(reason({ childSession: true }), "child-session")
  assert.equal(reason({ childSession: false }), "scheduled")
  assert.equal(reason({ childSession: undefined }), "scheduled", "unknown is asked again at fire time")
})

test("a due ping goes out only to the same idle process, before the cache expires", () => {
  const due = {
    now: 54 * MINUTE,
    expiresAt: HOUR,
    ttlMs: HOUR,
    processCurrent: true,
    busy: false,
    childSession: false as boolean | undefined,
    accountLimited: false,
  }
  assert.deepEqual(keepaliveFireDecision(due), { ping: true })
  assert.deepEqual(keepaliveFireDecision({ ...due, processCurrent: false }), { ping: false, reason: "process-gone" })
  assert.deepEqual(keepaliveFireDecision({ ...due, busy: true }), { ping: false, reason: "busy" })
  assert.deepEqual(keepaliveFireDecision({ ...due, childSession: true }), { ping: false, reason: "child-session" })
  assert.deepEqual(keepaliveFireDecision({ ...due, childSession: undefined }), { ping: false, reason: "parent-unknown" })
  assert.deepEqual(keepaliveFireDecision({ ...due, accountLimited: true }), { ping: false, reason: "account-limited" })
  // A timer that fired late after a sleep: a little late still pings, past
  // the expiry (or within the margin of it) never does.
  assert.deepEqual(keepaliveFireDecision({ ...due, now: 57 * MINUTE }), { ping: true })
  assert.deepEqual(keepaliveFireDecision({ ...due, now: 59 * MINUTE + 1 }), { ping: false, reason: "cache-expired" })
  assert.deepEqual(keepaliveFireDecision({ ...due, now: 3 * HOUR }), { ping: false, reason: "cache-expired" })
})

test("each ping restarts the clock until the cap", () => {
  assert.deepEqual(nextKeepalive({ pings: 1, cap: 2, sentAt: 10, ttlMs: HOUR }), {
    fireAt: 10 + 54 * MINUTE,
    expiresAt: 10 + HOUR,
  })
  assert.equal(nextKeepalive({ pings: 2, cap: 2, sentAt: 10, ttlMs: HOUR }), null)
})

// ---------------------------------------------------------------------------
// The scheduler, on a fake clock
// ---------------------------------------------------------------------------

function fakeWorld(start = 1_000_000) {
  let now = start
  let nextId = 0
  const timers = new Map<number, { at: number; fn: () => void }>()
  const world = {
    process: { name: "claude" } as object,
    busy: false,
    aside: false,
    child: false as boolean | undefined,
    limited: false,
    pingFails: false,
    /** Hold each ping open until the test calls `releasePing`. */
    holdPings: false,
    releasePing: undefined as (() => void) | undefined,
    pings: [] as number[],
    timers,
    get now() {
      return now
    },
    deps: undefined as unknown as KeepaliveDeps,
    /** Move the clock, running every timer that comes due, in order. */
    async advance(ms: number) {
      const until = now + ms
      for (;;) {
        const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        timers.delete(due[0])
        now = Math.max(now, due[1].at)
        due[1].fn()
        for (let spin = 0; spin < 5; spin++) await new Promise((resolve) => setImmediate(resolve))
      }
      now = until
    },
    /** Jump the clock without running timers, as a sleeping Mac does. */
    sleep(ms: number) {
      now += ms
    },
  }
  world.deps = {
    currentProcess: () => world.process,
    isBusy: () => world.busy,
    asidePending: () => world.aside,
    childSession: () => world.child,
    isAccountLimited: () => world.limited,
    ping: async () => {
      world.pings.push(now)
      if (world.holdPings) {
        await new Promise<void>((resolve) => {
          world.releasePing = resolve
        })
      }
      if (world.pingFails) throw new Error("Claude Code closed before answering /btw.")
    },
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++nextId
      timers.set(id, { at: now + ms, fn })
      return id
    },
    clearTimer: (id) => {
      timers.delete(id as number)
    },
  }
  return world
}

function schedule(world: ReturnType<typeof fakeWorld>, change: Partial<Parameters<typeof scheduleKeepalive>[0]> = {}) {
  return scheduleKeepalive(
    {
      ...servedTurn,
      lastCallAt: world.now,
      key: "/w::claude-opus-5-5::tools::ses_a::context=[\"claude-code\",\"build\"]",
      process: world.process,
      account: "default",
      usage: { input_tokens: 2, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 7_773 },
      deps: world.deps,
      ...change,
    },
    NO_ENV,
  )
}
const KEY = "/w::claude-opus-5-5::tools::ses_a::context=[\"claude-code\",\"build\"]"

test("two pings at 54 minutes each, then the stretch ends at the cap", async () => {
  const world = fakeWorld()
  const start = world.now
  schedule(world)
  assert.equal(isKeepaliveScheduled(KEY), true)
  await world.advance(54 * MINUTE - 1)
  assert.deepEqual(world.pings, [], "not before 0.9 of the TTL")
  await world.advance(1)
  assert.deepEqual(world.pings, [start + 54 * MINUTE])
  const row = snapshotKeepalive().scheduled[0]
  assert.equal(row.pings, 1)
  assert.equal(row.nextAt, start + 108 * MINUTE, "restarted from the ping")
  assert.equal(row.expiresAt, start + 114 * MINUTE)
  await world.advance(54 * MINUTE)
  assert.deepEqual(world.pings, [start + 54 * MINUTE, start + 108 * MINUTE])
  assert.equal(isKeepaliveScheduled(KEY), false, "the cap ends the stretch")
  await world.advance(5 * HOUR)
  assert.equal(world.pings.length, 2)
  assert.equal(snapshotKeepalive().sent, 2)
})

test("a cap of one sends one ping", async () => {
  const world = fakeWorld()
  schedule(world, { cap: 1 })
  await world.advance(3 * HOUR)
  assert.equal(world.pings.length, 1)
})

test("a new turn cancels the stretch, and its own result plans the next one", async () => {
  const world = fakeWorld()
  schedule(world)
  await world.advance(30 * MINUTE)
  cancelKeepaliveForProcess(world.process)
  assert.equal(isKeepaliveScheduled(KEY), false)
  await world.advance(2 * HOUR)
  assert.deepEqual(world.pings, [])
  const restart = world.now
  schedule(world)
  await world.advance(54 * MINUTE)
  assert.deepEqual(world.pings, [restart + 54 * MINUTE])
  assert.equal(snapshotKeepalive().skipped.length, 0, "a cancel is not a skip")
})

test("a ping a new turn overtook is still counted as sent, and arms nothing after it", async () => {
  const world = fakeWorld()
  schedule(world)
  world.holdPings = true
  await world.advance(54 * MINUTE)
  assert.equal(world.pings.length, 1, "the ping went out")
  // The operator's next message starts a turn while the ping is still out.
  cancelKeepaliveForProcess(world.process)
  world.releasePing?.()
  for (let spin = 0; spin < 5; spin++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(snapshotKeepalive().sent, 1, "it read and renewed the cache, so it counts")
  assert.equal(snapshotKeepalive().skipped.length, 0, "an overtaken ping is not a skip")
  assert.equal(isKeepaliveScheduled(KEY), false, "the new turn owns the clock")
  await world.advance(3 * HOUR)
  assert.equal(world.pings.length, 1, "nothing was armed after it")
})

test("cancelKeepalive and a compaction drop the entry", async () => {
  const world = fakeWorld()
  schedule(world)
  cancelKeepalive(KEY)
  assert.equal(isKeepaliveScheduled(KEY), false)
  schedule(world)
  cancelKeepalivesForSession("ses_other")
  assert.equal(isKeepaliveScheduled(KEY), true, "another session's compaction leaves it")
  cancelKeepalivesForSession("ses_a")
  assert.equal(isKeepaliveScheduled(KEY), false)
  cancelKeepalivesForSession("default")
  await world.advance(2 * HOUR)
  assert.deepEqual(world.pings, [])
})

test("a busy process at fire time is skipped, and nothing is rescheduled", async () => {
  const world = fakeWorld()
  schedule(world)
  world.busy = true
  await world.advance(54 * MINUTE)
  assert.deepEqual(world.pings, [])
  assert.equal(isKeepaliveScheduled(KEY), false)
  assert.deepEqual(snapshotKeepalive().skipped, [{ reason: "busy", count: 1 }])
})

test("a timer that fires after the cache expired never pings", async () => {
  const world = fakeWorld()
  schedule(world)
  // The Mac slept through the due time: the timer runs on wake, an hour late.
  world.sleep(2 * HOUR)
  await world.advance(0)
  assert.deepEqual(world.pings, [])
  assert.deepEqual(snapshotKeepalive().skipped, [{ reason: "cache-expired", count: 1 }])
})

test("a timer that fires a little late, still inside the TTL, pings", async () => {
  const world = fakeWorld()
  const start = world.now
  schedule(world)
  world.sleep(57 * MINUTE)
  await world.advance(0)
  assert.deepEqual(world.pings, [start + 57 * MINUTE])
  assert.equal(snapshotKeepalive().scheduled[0].nextAt, start + 111 * MINUTE)
})

test("a subagent's conversation, an unknown parent and a limited account are skipped at fire time", async () => {
  for (const [change, reason] of [
    [{ child: true }, "child-session"],
    [{ child: undefined }, "parent-unknown"],
    [{ limited: true }, "account-limited"],
  ] as const) {
    _resetKeepaliveForTests()
    const world = fakeWorld()
    schedule(world)
    Object.assign(world, change)
    await world.advance(54 * MINUTE)
    assert.deepEqual(world.pings, [], reason)
    assert.deepEqual(snapshotKeepalive().skipped, [{ reason, count: 1 }])
  }
})

test("a process that was replaced under the key is never pinged", async () => {
  const world = fakeWorld()
  schedule(world)
  world.process = { name: "respawned" }
  await world.advance(54 * MINUTE)
  assert.deepEqual(world.pings, [])
  assert.deepEqual(snapshotKeepalive().skipped, [{ reason: "process-gone", count: 1 }])
})

test("a ping that fails ends the stretch", async () => {
  const world = fakeWorld()
  schedule(world)
  world.pingFails = true
  await world.advance(3 * HOUR)
  assert.equal(world.pings.length, 1)
  assert.equal(isKeepaliveScheduled(KEY), false)
  assert.deepEqual(snapshotKeepalive().skipped, [{ reason: "ping-failed", count: 1 }])
})

test("another side question in flight is waited out rather than ending the stretch", async () => {
  const world = fakeWorld()
  const start = world.now
  schedule(world)
  world.aside = true
  await world.advance(54 * MINUTE)
  assert.deepEqual(world.pings, [])
  assert.equal(isKeepaliveScheduled(KEY), true)
  world.aside = false
  await world.advance(KEEPALIVE_ASIDE_RETRY_MS)
  assert.deepEqual(world.pings, [start + 54 * MINUTE + KEEPALIVE_ASIDE_RETRY_MS])
})

test("an answered opencode warming ping counts as a keepalive ping and restarts the clock", async () => {
  const world = fakeWorld()
  const start = world.now
  schedule(world)
  await world.advance(4 * MINUTE)
  noteGenerateKeepalive(KEY, world.process, world.now)
  const row = snapshotKeepalive().scheduled[0]
  assert.equal(row.pings, 1)
  assert.equal(row.nextAt, start + 58 * MINUTE)
  noteGenerateKeepalive(KEY, { name: "another process" }, world.now)
  assert.equal(snapshotKeepalive().scheduled[0].pings, 1, "only its own process counts")
  await world.advance(4 * MINUTE)
  noteGenerateKeepalive(KEY, world.process, world.now)
  assert.equal(isKeepaliveScheduled(KEY), false, "two warming pings reach the cap of two")
  await world.advance(3 * HOUR)
  assert.deepEqual(world.pings, [], "and the keepalive never pings on top of them")
  assert.equal(snapshotKeepalive().generate, 2)
})

test("a refused plan is counted by reason and arms nothing", () => {
  const world = fakeWorld()
  const plan = schedule(world, { interactive: true })
  assert.deepEqual(plan, { schedule: false, reason: "interactive-transport" })
  assert.equal(isKeepaliveScheduled(KEY), false)
  assert.equal(world.timers.size, 0)
  assert.deepEqual(snapshotKeepalive().skipped, [{ reason: "interactive-transport", count: 1 }])
})

test("a new served turn replaces the key's stretch, counting from its own last call", async () => {
  const world = fakeWorld()
  schedule(world)
  await world.advance(10 * MINUTE)
  const second = world.now
  schedule(world)
  assert.equal(world.timers.size, 1)
  await world.advance(54 * MINUTE)
  assert.deepEqual(world.pings, [second + 54 * MINUTE])
})
