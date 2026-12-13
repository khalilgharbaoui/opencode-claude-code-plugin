/**
 * Reading a claude.ai account's paid extra usage (`showExtraUsage`, h #g342):
 * the Keychain service name, the token's sources and refusals, the endpoint's
 * answer, the store the read leaves behind, the throttle, the process-wide
 * watch, and that the token is never written anywhere.
 *
 * No test here reads a real Keychain or calls the real endpoint: every read
 * goes through injected deps.
 *
 * Usage: npx tsx --test test/extra-usage-fetch.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, test } from "node:test"

import { _setAccountFundsStorePathForTests, snapshotFunds } from "../src/account-funds.js"
import {
  DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES,
  EXTRA_USAGE_BETA,
  _resetExtraUsageRefreshes,
  _setExtraUsageDepsForTests,
  credentialServiceName,
  ensureExtraUsageWatch,
  fetchExtraUsage,
  parseExtraUsage,
  readOauthAccessToken,
  refreshExtraUsage,
  resolveShowExtraUsage,
  spawnConfigDirEnv,
  tokenFromCredentials,
  type ExtraUsageDeps,
} from "../src/extra-usage-fetch.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-extra-usage-"))
let fileIndex = 0
let file = ""

beforeEach(() => {
  file = join(DIR, `state-${fileIndex++}`, "account-funds.json")
  _setAccountFundsStorePathForTests(file)
  _resetExtraUsageRefreshes()
})

after(() => {
  _setAccountFundsStorePathForTests(null)
  _resetExtraUsageRefreshes()
  rmSync(DIR, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 12, 20, 0, 0)
const TOKEN = "test-access-token-never-stored"

/** The `extra_usage` block measured on a Team login on 2026-12-12. */
const MEASURED = {
  five_hour: { utilization: 101, resets_at: "2026-12-12T23:00:00Z" },
  extra_usage: {
    is_enabled: true,
    monthly_limit: 30000,
    used_credits: 14729,
    utilization: 49.1,
    currency: "EUR",
    decimal_places: 2,
    disabled_reason: null,
    user_disabled: false,
    spend_limit_reached: false,
  },
}

function credentials(expiresAt?: number, token = TOKEN): string {
  return JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "test-refresh", ...(expiresAt ? { expiresAt } : {}) } })
}

function fakeDeps(over: Partial<ExtraUsageDeps> & { body?: unknown; status?: number } = {}) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = []
  const deps: ExtraUsageDeps = {
    platform: "darwin",
    now: () => NOW,
    claimSettleMs: 0,
    readKeychain: async () => credentials(NOW + 3_600_000),
    readCredentialsFile: async () => undefined,
    fetchImpl: (async (url: string, init: { headers: Record<string, string> }) => {
      requests.push({ url, headers: init.headers })
      const status = over.status ?? 200
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => over.body ?? MEASURED,
      }
    }) as unknown as typeof fetch,
    ...over,
  }
  return { deps, requests }
}

test("resolveShowExtraUsage: true is 15 minutes, a number is minutes clamped to 5 to 60, anything else off", () => {
  assert.equal(resolveShowExtraUsage(true), DEFAULT_EXTRA_USAGE_INTERVAL_MINUTES * 60_000)
  assert.equal(resolveShowExtraUsage(30), 30 * 60_000)
  assert.equal(resolveShowExtraUsage(1), 5 * 60_000)
  assert.equal(resolveShowExtraUsage(600), 60 * 60_000)
  for (const off of [undefined, false, 0, -5, "yes", Number.NaN, null]) assert.equal(resolveShowExtraUsage(off), null, String(off))
})

test("the Keychain service is Claude Code's own: plain with no config dir, else hashed on the exact value", () => {
  assert.equal(credentialServiceName(undefined), "Claude Code-credentials")
  const dir = "/Users/someone/.claude-appical"
  const hash = createHash("sha256").update(dir).digest("hex").slice(0, 8)
  assert.equal(credentialServiceName(dir), `Claude Code-credentials-${hash}`)
  assert.notEqual(credentialServiceName(`${dir}/`), credentialServiceName(dir), "the exact value, not a normalised path")
})

test("a spawn's CLAUDE_CONFIG_DIR: the account's own directory, the environment's for the default account", () => {
  const before = process.env.CLAUDE_CONFIG_DIR
  try {
    delete process.env.CLAUDE_CONFIG_DIR
    assert.equal(spawnConfigDirEnv("default"), undefined)
    assert.match(spawnConfigDirEnv("appical")!, /\.claude-appical$/)
    process.env.CLAUDE_CONFIG_DIR = "/tmp/custom-claude"
    assert.equal(spawnConfigDirEnv("default"), "/tmp/custom-claude")
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = before
  }
})

test("a token is taken only from a claude.ai login that has not expired", () => {
  assert.equal(tokenFromCredentials(credentials(NOW + 3_600_000), NOW), TOKEN)
  assert.equal(tokenFromCredentials(credentials(), NOW), TOKEN, "no expiry: try it, a 401 shows nothing")
  assert.equal(tokenFromCredentials(credentials(NOW - 1), NOW), undefined, "expired: never refreshed")
  assert.equal(tokenFromCredentials(credentials(NOW + 30_000), NOW), undefined, "ends within a minute")
  // An API-key login's item holds no claudeAiOauth (measured on this Mac).
  assert.equal(tokenFromCredentials(JSON.stringify({ mcpOAuth: {} }), NOW), undefined)
  assert.equal(tokenFromCredentials("not json", NOW), undefined)
  assert.equal(tokenFromCredentials(undefined, NOW), undefined)
})

test("the Keychain is read first on macOS, the config dir's file otherwise and as the fallback", async () => {
  const asked: string[] = []
  const files: string[] = []
  const deps: ExtraUsageDeps = {
    platform: "darwin",
    now: () => NOW,
    readKeychain: async (service) => {
      asked.push(service)
      return undefined
    },
    readCredentialsFile: async (path) => {
      files.push(path)
      return credentials(NOW + 3_600_000, "from-file")
    },
  }
  assert.equal(await readOauthAccessToken("/x/.claude-work", deps), "from-file")
  assert.deepEqual(asked, [credentialServiceName("/x/.claude-work")])
  assert.deepEqual(files, [join("/x/.claude-work", ".credentials.json")])

  // A current Keychain item wins over a stale file (the home dir's was months old).
  assert.equal(
    await readOauthAccessToken("/x/.claude-work", { ...deps, readKeychain: async () => credentials(NOW + 60 * 60_000, "from-keychain") }),
    "from-keychain",
  )

  asked.length = 0
  assert.equal(await readOauthAccessToken("/x/.claude-work", { ...deps, platform: "linux" }), "from-file")
  assert.deepEqual(asked, [], "no Keychain off macOS")
})

test("the measured answer becomes a reading in minor units", () => {
  assert.deepEqual(parseExtraUsage(MEASURED), {
    enabled: true,
    usedMinor: 14729,
    limitMinor: 30000,
    decimals: 2,
    currency: "EUR",
  })
  // The Max login with extra usage off (measured the same day): nulls, no currency.
  assert.deepEqual(
    parseExtraUsage({ extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, currency: null, decimal_places: 2 } }),
    { enabled: false, decimals: 2 },
  )
  assert.equal(parseExtraUsage({ extra_usage: { ...MEASURED.extra_usage, spend_limit_reached: true } })?.limitReached, true)
  for (const shape of [null, {}, { extra_usage: null }, { extra_usage: { is_enabled: "yes" } }, "text"]) {
    assert.equal(parseExtraUsage(shape), null)
  }
})

test("one request with the token as a bearer and Claude Code's beta header", async () => {
  const { deps, requests } = fakeDeps()
  const result = await fetchExtraUsage("/x/.claude-work", deps)
  assert.equal(result.kind, "reading")
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, "https://api.anthropic.com/api/oauth/usage")
  assert.equal(requests[0].headers.Authorization, `Bearer ${TOKEN}`)
  assert.equal(requests[0].headers["anthropic-beta"], EXTRA_USAGE_BETA)
})

test("no token means no request; an HTTP error, a throw and another shape are refusals", async () => {
  const none = fakeDeps({ readKeychain: async () => undefined })
  assert.deepEqual(await fetchExtraUsage(undefined, none.deps), { kind: "no-token" })
  assert.equal(none.requests.length, 0)

  assert.deepEqual(await fetchExtraUsage(undefined, fakeDeps({ status: 401 }).deps), { kind: "refused", reason: "http-401" })
  assert.deepEqual(await fetchExtraUsage(undefined, fakeDeps({ body: { five_hour: {} } }).deps), {
    kind: "refused",
    reason: "unexpected-shape",
  })
  const throwing = fakeDeps({
    fetchImpl: (async () => {
      throw new Error("ECONNRESET")
    }) as unknown as typeof fetch,
  })
  assert.deepEqual(await fetchExtraUsage(undefined, throwing.deps), { kind: "refused", reason: "request-failed" })
})

test("a read records the reading, a 401 deletes it, and the token is never written", async () => {
  await refreshExtraUsage("appical", { deps: fakeDeps().deps })
  const reading = snapshotFunds(NOW).extra.get("appical")
  assert.equal(reading?.usedMinor, 14729)
  assert.equal(reading?.currency, "EUR")
  assert.equal(reading?.observedAt, NOW)
  assert.doesNotMatch(readFileSync(file, "utf8"), /test-access-token|test-refresh|Bearer/)

  await refreshExtraUsage("appical", { deps: fakeDeps({ status: 401 }).deps })
  assert.equal(snapshotFunds(NOW).extra.has("appical"), false, "nothing old left on screen")
})

test("a turn's read waits out the gap, and a read already running is shared", async () => {
  const { deps, requests } = fakeDeps()
  await refreshExtraUsage("appical", { deps, minGapMs: 60_000 })
  await refreshExtraUsage("appical", { deps, minGapMs: 60_000 })
  assert.equal(requests.length, 1, "inside the gap")
  await refreshExtraUsage("appical", { deps: { ...deps, now: () => NOW + 61_000 }, minGapMs: 60_000 })
  assert.equal(requests.length, 2, "past it")

  _resetExtraUsageRefreshes()
  await Promise.all([refreshExtraUsage("default", { deps }), refreshExtraUsage("default", { deps })])
  assert.equal(requests.length, 3, "two callers, one request")
})

test("the watch is started once per process and replaced only when its accounts or interval change", async () => {
  const { deps, requests } = fakeDeps()
  _setExtraUsageDepsForTests(deps)
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  try {
    ensureExtraUsageWatch(["appical", "default"], 15 * 60_000)
    await settle()
    assert.equal(requests.length, 2, "one read per account at once")
    ensureExtraUsageWatch(["default", "appical"], 15 * 60_000)
    await settle()
    assert.equal(requests.length, 2, "the same watch, whatever the order")
    ensureExtraUsageWatch(["appical", "work"], 15 * 60_000)
    await settle()
    // Restarted, it reads only what no process read this interval (h #g344).
    assert.equal(requests.length, 3, "a changed account list restarts it")
    ensureExtraUsageWatch(null, null)
    // A null account list is the one default account.
    _resetExtraUsageRefreshes()
    _setAccountFundsStorePathForTests(join(DIR, `state-${fileIndex++}`, "account-funds.json"))
    _setExtraUsageDepsForTests(deps)
    ensureExtraUsageWatch(null, 15 * 60_000)
    await settle()
    assert.equal(requests.length, 4)
    assert.ok(snapshotFunds(NOW).extra.has("default"))
  } finally {
    ensureExtraUsageWatch(null, null)
    _setExtraUsageDepsForTests(null)
  }
})

// ---------------------------------------------------------------------------
// A rebuild loaded without a restart (h #g268, h #g269, h #g344)
// ---------------------------------------------------------------------------

/** The keys as an opencode process holds them: literal, so a renamed key fails here. */
const V1 = Symbol.for("opencode-claude-code-plugin.extra-usage-watch.v1")
const V2 = Symbol.for("opencode-claude-code-plugin.extra-usage-watch.v2")
type Registry = Record<symbol, { key: string; stop: () => void; intervalMs?: number } | undefined>
const registry = globalThis as unknown as Registry

test("v0.83.0's watch, left on the v1 key by an older copy of the plugin, is stopped and replaced", async () => {
  const { deps, requests } = fakeDeps()
  _setExtraUsageDepsForTests(deps)
  let stopped = 0
  // v0.83.0's entry, with the very key string this build writes for the same settings.
  registry[V1] = { key: `${15 * 60_000}|appical,default`, stop: () => (stopped += 1) }
  try {
    ensureExtraUsageWatch(["appical", "default"], 15 * 60_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(stopped, 1, "the old watch's timer is stopped")
    assert.equal(registry[V1], undefined, "and its entry cleared")
    const running = registry[V2]
    assert.ok(running, "this build's watch runs on the v2 key")
    assert.equal(running.key, `${15 * 60_000}|appical,default`)
    assert.equal(running.intervalMs, 15 * 60_000)
    assert.equal(requests.length, 2, "and read both accounts")

    // A second pass with the same settings keeps it: same entry, no restart.
    ensureExtraUsageWatch(["default", "appical"], 15 * 60_000)
    assert.equal(registry[V2], running)
    assert.equal(stopped, 1)
  } finally {
    ensureExtraUsageWatch(null, null)
    registry[V1] = undefined
    _setExtraUsageDepsForTests(null)
  }
})

test("an old watch whose stop throws is cleared, and this build's watch still starts", async () => {
  const { deps, requests } = fakeDeps()
  _setExtraUsageDepsForTests(deps)
  registry[V1] = {
    key: `${15 * 60_000}|default`,
    stop: () => {
      throw new Error("an older build broke")
    },
  }
  try {
    assert.doesNotThrow(() => ensureExtraUsageWatch(null, 15 * 60_000))
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(registry[V1], undefined)
    assert.ok(registry[V2])
    assert.equal(requests.length, 1)
  } finally {
    ensureExtraUsageWatch(null, null)
    registry[V1] = undefined
    _setExtraUsageDepsForTests(null)
  }
})

test("an old watch put back on the v1 key after this build started is stopped at the next pass", () => {
  _setExtraUsageDepsForTests(fakeDeps().deps)
  try {
    ensureExtraUsageWatch(null, 15 * 60_000)
    const running = registry[V2]
    let stopped = 0
    registry[V1] = { key: `${15 * 60_000}|default`, stop: () => (stopped += 1) }
    ensureExtraUsageWatch(null, 15 * 60_000)
    assert.equal(stopped, 1)
    assert.equal(registry[V1], undefined)
    assert.equal(registry[V2], running, "this build's watch is untouched")
  } finally {
    ensureExtraUsageWatch(null, null)
    registry[V1] = undefined
    _setExtraUsageDepsForTests(null)
  }
})
