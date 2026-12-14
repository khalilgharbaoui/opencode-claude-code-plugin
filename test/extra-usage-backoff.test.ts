/**
 * Reading extra usage without tripping the endpoint's rate limit (h #g344):
 * which refusals keep the reading and back off (429 with and without
 * `retry-after`, 5xx, a timeout, an expired login), which delete it (401,
 * 403, another shape, no claude.ai login), recovery after a backoff, reads
 * shared by every process through the store, the turn's one-minute floor
 * counted over every process, an API-key account never read, the option off
 * forgetting everything, and a refusal logged at INFO once per change.
 *
 * Two processes are two in-memory states over one store file:
 * `_resetExtraUsageRefreshes()` between them forgets this process's own
 * attempts and leaves the store alone, which is what another process sees.
 * Nothing here reads a real Keychain or calls the real endpoint.
 *
 * Usage: npx tsx --test test/extra-usage-backoff.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"

import {
  _setAccountFundsStorePathForTests,
  claimExtraUsageRead,
  extraUsageClaimStands,
  recordExtraUsageConsent,
  recordExtraUsageReading,
  snapshotFunds,
} from "../src/account-funds.js"
import {
  EXTRA_USAGE_LOGIN_RECHECK_MS,
  EXTRA_USAGE_MAX_BACKOFF_MS,
  EXTRA_USAGE_MAX_RETRY_AFTER_MS,
  EXTRA_USAGE_TURN_REFRESH_MS,
  _resetExtraUsageRefreshes,
  _setExtraUsageDepsForTests,
  credentialServiceName,
  ensureExtraUsageWatch,
  isTransientRefusal,
  noteExtraUsageLogin,
  parseRetryAfter,
  refreshExtraUsage,
  runExtraUsagePass,
  spawnConfigDirEnv,
  type ExtraUsageDeps,
} from "../src/extra-usage-fetch.js"
import { _resetLoggerForTests, configureLogger } from "../src/logger.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-extra-usage-backoff-"))
let fileIndex = 0
let file = ""

beforeEach(() => {
  file = join(DIR, `state-${fileIndex++}`, "account-funds.json")
  _setAccountFundsStorePathForTests(file)
  _resetExtraUsageRefreshes()
})

after(() => {
  _setAccountFundsStorePathForTests(null)
  _setExtraUsageDepsForTests(null)
  _resetExtraUsageRefreshes()
  rmSync(DIR, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 13, 0, 26, 0)
const MINUTE = 60_000
const INTERVAL = 15 * MINUTE

const LOGIN = JSON.stringify({ claudeAiOauth: { accessToken: "test-login-value", expiresAt: NOW + 24 * 60 * MINUTE } })
const EXPIRED = JSON.stringify({ claudeAiOauth: { accessToken: "test-login-value", expiresAt: NOW - MINUTE } })
/** An API-key login's Keychain item: no claudeAiOauth (measured on this Mac, h #g342). */
const API_KEY_ITEM = JSON.stringify({ mcpOAuth: {} })

const ANSWER = {
  extra_usage: {
    is_enabled: true,
    monthly_limit: 30000,
    used_credits: 14729,
    currency: "EUR",
    decimal_places: 2,
    spend_limit_reached: false,
  },
}

interface Reply {
  status?: number
  retryAfter?: string
  body?: unknown
  throws?: string
}

/**
 * A scripted endpoint and Keychain on a clock the test moves. Each request
 * takes the next reply, or the last one once the script runs out.
 */
function harness(options: { replies?: Reply[]; keychain?: (service: string) => string | undefined } = {}) {
  const state = {
    clock: NOW,
    replies: [...(options.replies ?? [{}])],
    requests: 0,
    keychainReads: 0,
  }
  const deps: ExtraUsageDeps = {
    platform: "darwin",
    now: () => state.clock,
    claimSettleMs: 0,
    readKeychain: async (service) => {
      state.keychainReads += 1
      return options.keychain ? options.keychain(service) : LOGIN
    },
    readCredentialsFile: async () => undefined,
    fetchImpl: (async () => {
      state.requests += 1
      const reply = state.replies.length > 1 ? state.replies.shift()! : state.replies[0]
      if (reply.throws) {
        const error = new Error(reply.throws)
        if (reply.throws === "timeout") error.name = "TimeoutError"
        throw error
      }
      const status = reply.status ?? 200
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: new Headers(reply.retryAfter === undefined ? {} : { "retry-after": reply.retryAfter }),
        json: async () => reply.body ?? ANSWER,
      }
    }) as unknown as typeof fetch,
  }
  const pass = (accounts: string[] = ["appical"]) => runExtraUsagePass(accounts, { intervalMs: INTERVAL, deps })
  /** Another opencode process: none of this one's own attempts, the same store. */
  const otherProcess = () => _resetExtraUsageRefreshes()
  return { state, deps, pass, otherProcess }
}

const readState = (account = "appical") => snapshotFunds(NOW).reads.get(account)
const readingOf = (account = "appical") => snapshotFunds(NOW).extra.get(account)

test("the refusal classes: busy or unreachable keeps the reading, anything that says something about the account does not", () => {
  for (const reason of ["http-429", "http-408", "http-500", "http-503", "timeout", "request-failed", "login-expired"]) {
    assert.equal(isTransientRefusal(reason), true, reason)
  }
  for (const reason of ["http-401", "http-403", "http-404", "http-400", "unexpected-shape", "no-oauth-login"]) {
    assert.equal(isTransientRefusal(reason), false, reason)
  }
})

test("retry-after reads whole seconds and HTTP dates; anything else is absent", () => {
  assert.equal(parseRetryAfter("120", NOW), 120_000)
  assert.equal(parseRetryAfter(" 0 ", NOW), 0)
  assert.equal(parseRetryAfter(new Date(NOW + 10 * MINUTE).toUTCString(), NOW), 10 * MINUTE)
  assert.equal(parseRetryAfter(new Date(NOW - MINUTE).toUTCString(), NOW), 0, "a date in the past")
  for (const value of [undefined, null, "", "soon", "-5"]) assert.equal(parseRetryAfter(value, NOW), undefined, String(value))
})

test("a 429 with no retry-after keeps the reading and backs off from the interval, doubling, capped", async () => {
  const h = harness({ replies: [{}, { status: 429 }] })
  await h.pass()
  assert.equal(readingOf()?.usedMinor, 14729)
  assert.equal(readingOf()?.freshUntil, NOW + 2 * INTERVAL, "current for two intervals")

  h.state.clock = NOW + INTERVAL
  await h.pass()
  assert.equal(h.state.requests, 2)
  assert.equal(readingOf()?.usedMinor, 14729, "the reading stays")
  assert.deepEqual(readState(), {
    attemptedAt: NOW + INTERVAL,
    refusal: "http-429",
    refusedAt: NOW + INTERVAL,
    failures: 1,
    notBefore: NOW + 2 * INTERVAL,
  })

  // A turn inside the backoff reads nothing, however long since its last read.
  h.state.clock = NOW + INTERVAL + 5 * MINUTE
  await refreshExtraUsage("appical", { deps: h.deps, minGapMs: EXTRA_USAGE_TURN_REFRESH_MS })
  assert.equal(h.state.requests, 2)

  // Each refusal in a row doubles the wait, up to the cap.
  const waits: number[] = []
  for (let step = 0; step < 4; step++) {
    h.state.clock = readState()!.notBefore!
    const before = h.state.requests
    await h.pass()
    assert.equal(h.state.requests, before + 1)
    waits.push(readState()!.notBefore! - h.state.clock)
  }
  assert.deepEqual(waits, [2 * INTERVAL, EXTRA_USAGE_MAX_BACKOFF_MS, EXTRA_USAGE_MAX_BACKOFF_MS, EXTRA_USAGE_MAX_BACKOFF_MS])
  assert.equal(readState()!.failures, 5)
  assert.equal(readingOf()?.usedMinor, 14729, "kept through every one")
})

test("retry-after is honoured when it asks for longer than the backoff, in seconds or as an HTTP date, up to six hours", async () => {
  const HOUR = 60 * MINUTE
  const h = harness({
    replies: [
      // What the endpoint answered on 2026-12-12 at 23:51 UTC, while it kept refusing.
      { status: 429, retryAfter: "0" },
      { status: 429, retryAfter: "7200" },
      { status: 503, retryAfter: new Date(NOW + 5 * HOUR).toUTCString() },
      { status: 429, retryAfter: "86400" },
    ],
  })
  recordExtraUsageReading("appical", { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR" }, NOW)
  // Turns, so only the one-minute floor and the backoff decide.
  const turn = () => refreshExtraUsage("appical", { deps: h.deps, minGapMs: EXTRA_USAGE_TURN_REFRESH_MS, intervalMs: INTERVAL })

  await turn()
  assert.equal(readState()!.notBefore, NOW + INTERVAL, "`retry-after: 0` never shortens the backoff")
  h.state.clock = NOW + 2 * MINUTE
  await turn()
  assert.equal(h.state.requests, 1, "past the floor, inside the backoff")

  h.state.clock = NOW + INTERVAL
  await turn()
  assert.equal(readState()!.notBefore, NOW + INTERVAL + 2 * HOUR, "two hours asked, longer than the 30-minute backoff")

  h.state.clock = NOW + INTERVAL + 2 * HOUR
  await turn()
  assert.equal(readState()!.refusal, "http-503")
  assert.equal(readState()!.notBefore, NOW + 5 * HOUR, "the date, not now plus a backoff")

  h.state.clock = NOW + 5 * HOUR
  await turn()
  assert.equal(readState()!.notBefore, NOW + 5 * HOUR + EXTRA_USAGE_MAX_RETRY_AFTER_MS, "a day is read as six hours")
  assert.equal(h.state.requests, 4)
  assert.equal(snapshotFunds(NOW + 5 * HOUR).extra.get("appical")?.usedMinor, 14729, "kept through every one")
})

test("a 5xx, a timeout and a network error keep the reading the same way", async () => {
  for (const reply of [{ status: 502 }, { throws: "timeout" }, { throws: "ECONNRESET" }] as Reply[]) {
    _resetExtraUsageRefreshes()
    _setAccountFundsStorePathForTests(join(DIR, `state-${fileIndex++}`, "account-funds.json"))
    const h = harness({ replies: [{}, reply] })
    await h.pass()
    h.state.clock = NOW + INTERVAL
    await h.pass()
    const expected = reply.status ? "http-502" : reply.throws === "timeout" ? "timeout" : "request-failed"
    assert.equal(readState()?.refusal, expected)
    assert.equal(readState()?.notBefore, NOW + 2 * INTERVAL, expected)
    assert.equal(readingOf()?.usedMinor, 14729, `${expected} keeps the reading`)
  }
})

test("a 401, a 403 and an answer of another shape delete the reading, and wait for nothing more than the interval", async () => {
  for (const reply of [{ status: 401 }, { status: 403 }, { body: { five_hour: {} } }] as Reply[]) {
    _resetExtraUsageRefreshes()
    _setAccountFundsStorePathForTests(join(DIR, `state-${fileIndex++}`, "account-funds.json"))
    const h = harness({ replies: [{}, reply] })
    await h.pass()
    h.state.clock = NOW + INTERVAL
    await h.pass()
    assert.equal(readingOf(), undefined, "nothing that may not be the account's is left on screen")
    assert.equal(readState()?.notBefore, undefined, "no backoff")
    assert.equal(readState()?.failures, undefined)
    h.state.clock = NOW + 2 * INTERVAL
    await h.pass()
    assert.equal(h.state.requests, 3, "read again at the next interval")
  }
})

test("no claude.ai login deletes the reading and is looked at again only after six hours", async () => {
  let item: string | undefined = LOGIN
  const h = harness({ keychain: () => item })
  await h.pass()
  assert.ok(readingOf())

  item = undefined
  h.state.clock = NOW + INTERVAL
  await h.pass()
  assert.equal(readingOf(), undefined)
  assert.equal(readState()?.refusal, "no-oauth-login")
  assert.equal(readState()?.notBefore, NOW + INTERVAL + EXTRA_USAGE_LOGIN_RECHECK_MS)

  const keychainReads = h.state.keychainReads
  for (let step = 2; step < 20; step++) {
    h.state.clock = NOW + step * INTERVAL
    h.otherProcess()
    await h.pass()
  }
  assert.equal(h.state.keychainReads, keychainReads, "not even the Keychain is asked while the wait runs")

  item = LOGIN
  h.state.clock = NOW + INTERVAL + EXTRA_USAGE_LOGIN_RECHECK_MS
  await h.pass()
  assert.equal(readingOf()?.usedMinor, 14729)
  assert.equal(readState()?.refusal, undefined, "a reading clears the refusal")
})

test("an expired access token keeps the reading, makes no request and waits only for the next interval", async () => {
  let item = LOGIN
  const h = harness({ keychain: () => item })
  await h.pass()
  item = EXPIRED
  h.state.clock = NOW + INTERVAL
  await h.pass()
  assert.equal(h.state.requests, 1, "never sent, never refreshed")
  assert.equal(readingOf()?.usedMinor, 14729)
  assert.equal(readState()?.refusal, "login-expired")
  assert.equal(readState()?.notBefore, undefined)

  // Claude Code's next turn on the account refreshes it; the next pass reads.
  item = LOGIN
  h.state.clock = NOW + 2 * INTERVAL
  await h.pass()
  assert.equal(h.state.requests, 2)
})

test("an API-key Keychain item is believed over an expired credentials file", async () => {
  const h = harness({ keychain: () => API_KEY_ITEM })
  h.deps.readCredentialsFile = async () => EXPIRED
  await h.pass()
  assert.equal(readState()?.refusal, "no-oauth-login", "not login-expired, which would ask every interval")
})

test("after a backoff, a reading replaces the refusal and is current again", async () => {
  const h = harness({ replies: [{}, { status: 429 }, { status: 429 }, {}] })
  await h.pass()
  h.state.clock = NOW + INTERVAL
  await h.pass()
  h.state.clock = readState()!.notBefore!
  await h.pass()
  assert.equal(readState()!.failures, 2)
  const recovered = readState()!.notBefore!
  h.state.clock = recovered
  await h.pass()
  assert.equal(h.state.requests, 4)
  assert.deepEqual(readState(), { attemptedAt: recovered })
  assert.equal(snapshotFunds(recovered).extra.get("appical")?.observedAt, recovered)
  assert.equal(snapshotFunds(recovered).extra.get("appical")?.freshUntil, recovered + 2 * INTERVAL)
})

test("two processes over one store read each account once per interval, whichever passes first", async () => {
  const h = harness()
  const accounts = ["appical", "default"]
  await h.pass(accounts) // process A
  h.otherProcess()
  h.state.clock = NOW + 1_000
  await h.pass(accounts) // process B, a second later
  assert.equal(h.state.requests, 2, "one read per account, not two")

  // Inside the interval neither reads; past it, the first to pass does.
  h.otherProcess()
  h.state.clock = NOW + 10 * MINUTE
  await h.pass(accounts)
  assert.equal(h.state.requests, 2)
  h.state.clock = NOW + INTERVAL + 1_000
  await h.pass(accounts) // B first this time
  h.otherProcess()
  h.state.clock = NOW + INTERVAL + 2_000
  await h.pass(accounts) // then A
  assert.equal(h.state.requests, 4)
})

test("two processes that record their attempt in the same instant: the newer one reads, the other skips", async () => {
  // Both passed the check before either wrote; the later write is the one left.
  assert.deepEqual(claimExtraUsageRead("appical", 0, NOW), { claimed: true })
  assert.deepEqual(claimExtraUsageRead("appical", 0, NOW + 1), { claimed: true })
  assert.equal(extraUsageClaimStands("appical", NOW, NOW + 2), false)
  assert.equal(extraUsageClaimStands("appical", NOW + 1, NOW + 2), true)

  // Through a real refresh: another process's attempt lands while this one settles.
  const h = harness()
  h.deps.claimSettleMs = 20
  h.state.clock = NOW + 10
  const refresh = refreshExtraUsage("default", { deps: h.deps })
  claimExtraUsageRead("default", 0, NOW + 11)
  await refresh
  assert.equal(h.state.requests, 0, "the other process reads it")
})

test("a turn's read inside the one-minute floor is skipped, counted over every process", async () => {
  const h = harness()
  await h.pass() // process A's watch
  h.otherProcess()
  h.state.clock = NOW + 30_000
  await refreshExtraUsage("appical", { deps: h.deps, minGapMs: EXTRA_USAGE_TURN_REFRESH_MS }) // B's turn
  assert.equal(h.state.requests, 1)
  h.state.clock = NOW + EXTRA_USAGE_TURN_REFRESH_MS + 1_000
  await refreshExtraUsage("appical", { deps: h.deps, minGapMs: EXTRA_USAGE_TURN_REFRESH_MS })
  assert.equal(h.state.requests, 2)
})

test("an account whose turns log in with an API key is never read, until a turn shows its claude.ai login", async () => {
  const apiService = credentialServiceName(spawnConfigDirEnv("api"))
  let apiReads = 0
  const h = harness({
    keychain: (service) => {
      if (service !== apiService) return LOGIN
      apiReads += 1
      return API_KEY_ITEM
    },
  })
  _setExtraUsageDepsForTests(h.deps)
  try {
    // Nothing is recorded while the watch is off in this process.
    noteExtraUsageLogin("api", "ANTHROPIC_API_KEY", NOW)
    assert.equal(readState("api"), undefined)

    ensureExtraUsageWatch(["api", "appical"], INTERVAL)
    await new Promise((resolve) => setTimeout(resolve, 20))
    noteExtraUsageLogin("api", "ANTHROPIC_API_KEY", NOW)
    assert.equal(readState("api")?.apiKeyAt, NOW)

    const before = apiReads
    assert.equal(before, 1, "the watch's first pass found no claude.ai login")
    for (let step = 1; step < 40; step++) {
      h.state.clock = NOW + step * INTERVAL
      h.otherProcess()
      await h.pass(["api"])
    }
    assert.equal(apiReads, before, "not one Keychain call in ten hours")

    ensureExtraUsageWatch(["api", "appical"], INTERVAL)
    noteExtraUsageLogin("api", "oauth", NOW)
    assert.equal(readState("api")?.apiKeyAt, undefined)
    assert.equal(readState("api")?.notBefore, undefined, "and the login check's wait is lifted")
    h.state.clock = NOW + 41 * INTERVAL
    await h.pass(["api"])
    assert.equal(apiReads, before + 1)
  } finally {
    ensureExtraUsageWatch(null, null)
    _setExtraUsageDepsForTests(null)
  }
})

test("turning showExtraUsage off forgets every reading and read state, and keeps the gate's consents", async () => {
  const h = harness()
  await h.pass()
  recordExtraUsageConsent("appical", Date.now() + 60 * MINUTE)
  assert.ok(snapshotFunds(NOW).reads.size > 0)
  ensureExtraUsageWatch(null, null)
  const store = snapshotFunds(NOW)
  assert.equal(store.extra.size, 0)
  assert.equal(store.reads.size, 0)
  assert.equal(snapshotFunds().consents.size, 1)
})

test("the store holds names, times and reason tokens, never the login", async () => {
  const h = harness({ replies: [{ status: 429, retryAfter: "60" }] })
  await h.pass()
  const raw = readFileSync(file, "utf8")
  assert.doesNotMatch(raw, /test-login-value|Bearer|claudeAiOauth/)
  const reads = JSON.parse(raw).reads.appical
  assert.deepEqual(Object.keys(reads).sort(), ["attemptedAt", "failures", "notBefore", "refusal", "refusedAt"])
})

test("a refusal is logged at INFO once per change of reason, with its reason token and when it is read again", async () => {
  const logDir = mkdtempSync(join(tmpdir(), "opencode-extra-usage-backoff-log-"))
  const priorFile = process.env.OPENCODE_CLAUDE_CODE_LOG_FILE
  const priorDir = process.env.OPENCODE_CLAUDE_CODE_LOG_DIR
  try {
    process.env.OPENCODE_CLAUDE_CODE_LOG_FILE = "1"
    process.env.OPENCODE_CLAUDE_CODE_LOG_DIR = logDir
    configureLogger({ file: true, dir: logDir, level: "info", mode: "silent" })
    const h = harness({ replies: [{ status: 429, retryAfter: "1800" }, { status: 429 }, { status: 401 }] })
    await h.pass()
    h.state.clock = NOW + 30 * MINUTE
    h.otherProcess()
    await h.pass() // the same reason, from another process: not logged again
    h.state.clock = readState()!.notBefore!
    await h.pass()
    assert.equal(h.state.requests, 3)
    const lines = readFileSync(join(logDir, "plugin.log"), "utf8")
      .split("\n")
      .filter((line) => line.includes("could not read the account's extra usage"))
    assert.equal(lines.length, 2, lines.join("\n"))
    assert.match(lines[0], /INFO/)
    assert.match(lines[0], /"reason":"http-429"/)
    assert.match(lines[0], /"kept":true/)
    assert.match(lines[0], /"retryInMs":1800000/)
    assert.match(lines[1], /"reason":"http-401"/)
    assert.match(lines[1], /"kept":false/)
  } finally {
    if (priorFile === undefined) delete process.env.OPENCODE_CLAUDE_CODE_LOG_FILE
    else process.env.OPENCODE_CLAUDE_CODE_LOG_FILE = priorFile
    if (priorDir === undefined) delete process.env.OPENCODE_CLAUDE_CODE_LOG_DIR
    else process.env.OPENCODE_CLAUDE_CODE_LOG_DIR = priorDir
    _resetLoggerForTests()
    rmSync(logDir, { recursive: true, force: true })
  }
})
