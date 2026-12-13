/**
 * The funds store (`src/account-funds.ts`, h #g342): each claude.ai account's
 * paid extra usage as the usage endpoint last reported it, and the accounts
 * the operator chose to keep on extra usage until a window resets. The same
 * discipline as the other stores: merge-on-write, `0600` in `0700`, bounded,
 * an unreadable file is an empty store, nothing but names, numbers, a currency
 * code, reason tokens and times. Since h #g344 it also holds when each account
 * was last read by any process and when it may be read next.
 *
 * Usage: npx tsx --test test/account-funds.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, beforeEach, test } from "node:test"

import {
  CONSENT_RESET_SLACK_MS,
  EXTRA_USAGE_DEFAULT_FRESH_MS,
  EXTRA_USAGE_READ_STATE_MAX_AGE_MS,
  EXTRA_USAGE_READING_MAX_AGE_MS,
  MAX_FUNDS_ACCOUNTS,
  _setAccountFundsStorePathForTests,
  createAccountFundsReader,
  extraUsageReadingFor,
  claimExtraUsageRead,
  forgetExtraUsageReads,
  hasExtraUsageConsent,
  isExtraUsageReadingStale,
  recordExtraUsageConsent,
  recordExtraUsageLogin,
  recordExtraUsageOutcome,
  recordExtraUsageReading,
  snapshotFunds,
} from "../src/account-funds.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-account-funds-"))
let fileIndex = 0
let file = ""

beforeEach(() => {
  file = join(DIR, `state-${fileIndex++}`, "account-funds.json")
  _setAccountFundsStorePathForTests(file)
})

after(() => {
  _setAccountFundsStorePathForTests(null)
  rmSync(DIR, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 12, 20, 0, 0)
const HOUR = 60 * 60 * 1000
const MEASURED = { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR" }

test("a reading round-trips, in a 0600 file in a 0700 directory", () => {
  assert.equal(recordExtraUsageReading("appical", MEASURED, NOW), true)
  assert.deepEqual(extraUsageReadingFor("appical", NOW), { ...MEASURED, observedAt: NOW })
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(dirname(file)).mode & 0o777, 0o700)
  }
  const raw = JSON.parse(readFileSync(file, "utf8"))
  assert.deepEqual(Object.keys(raw).sort(), ["consents", "extra", "version"])
})

test("a reading older than twelve hours is gone, and null deletes one", () => {
  recordExtraUsageReading("appical", MEASURED, NOW)
  assert.ok(extraUsageReadingFor("appical", NOW + EXTRA_USAGE_READING_MAX_AGE_MS - 1))
  assert.equal(extraUsageReadingFor("appical", NOW + EXTRA_USAGE_READING_MAX_AGE_MS + 1), undefined)
  recordExtraUsageReading("appical", null, NOW)
  assert.equal(extraUsageReadingFor("appical", NOW), undefined)
})

test("two writers merge, and junk names, shapes and currencies are dropped", () => {
  recordExtraUsageReading("appical", MEASURED, NOW)
  recordExtraUsageReading("default", { enabled: false, decimals: 2 }, NOW)
  assert.deepEqual([...snapshotFunds(NOW).extra.keys()].sort(), ["appical", "default"])
  assert.equal(recordExtraUsageReading("../evil", MEASURED, NOW), false)

  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      extra: {
        appical: { ...MEASURED, currency: "euro", observedAt: NOW },
        broken: { enabled: "yes", decimals: 2, observedAt: NOW },
        negative: { enabled: true, usedMinor: -5, decimals: 2, observedAt: NOW },
        "Bad Name": { ...MEASURED, observedAt: NOW },
      },
      consents: { appical: { until: "later", at: NOW } },
    }),
  )
  const store = snapshotFunds(NOW)
  assert.deepEqual([...store.extra.keys()].sort(), ["appical", "negative"])
  assert.equal(store.extra.get("appical")?.currency, undefined, "never a guessed currency")
  assert.equal(store.extra.get("negative")?.usedMinor, undefined)
  assert.equal(store.consents.size, 0)
})

test("an unreadable file is an empty store, and the store is bounded", () => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, "{half")
  assert.equal(snapshotFunds(NOW).extra.size, 0)
  for (let index = 0; index < MAX_FUNDS_ACCOUNTS + 5; index++) {
    recordExtraUsageReading(`account-${index}`, MEASURED, NOW)
  }
  assert.equal(snapshotFunds(NOW).extra.size, MAX_FUNDS_ACCOUNTS)
})

test("a consent holds for the window it was given for, read fresh off disk", () => {
  assert.equal(hasExtraUsageConsent("appical", NOW + HOUR, NOW), false)
  assert.equal(recordExtraUsageConsent("appical", NOW + HOUR, NOW), true)
  assert.equal(hasExtraUsageConsent("appical", NOW + HOUR, NOW), true)
  // The CLI may round the same reset differently between two events.
  assert.equal(hasExtraUsageConsent("appical", NOW + HOUR + CONSENT_RESET_SLACK_MS / 2, NOW), true)
  // Another window is another question.
  assert.equal(hasExtraUsageConsent("appical", NOW + 5 * HOUR, NOW), false)
  // Once it resets the consent is gone.
  assert.equal(hasExtraUsageConsent("appical", NOW + HOUR, NOW + HOUR + 1), false)
  assert.equal(recordExtraUsageConsent("appical", NOW - 1, NOW), false, "never for a window that is over")
})

test("the TUI's reader re-parses only when the file changed, and drops an old reading within a minute", () => {
  let clock = NOW
  const reader = createAccountFundsReader(() => file, () => clock)
  assert.equal(reader.read().extra.size, 0)
  recordExtraUsageReading("appical", MEASURED, NOW)
  const first = reader.read()
  assert.equal(first.extra.size, 1)
  assert.equal(reader.read(), first, "unchanged: the same store")
  clock = NOW + EXTRA_USAGE_READING_MAX_AGE_MS + 61_000
  assert.equal(reader.read().extra.size, 0)
})

// ---------------------------------------------------------------------------
// Reads shared by every process (h #g344)
// ---------------------------------------------------------------------------

test("a reading is current until its freshUntil, then stale, and kept for twelve hours", () => {
  recordExtraUsageReading("appical", { ...MEASURED, freshUntil: NOW + HOUR / 2 }, NOW)
  const reading = extraUsageReadingFor("appical", NOW)!
  assert.equal(reading.freshUntil, NOW + HOUR / 2)
  assert.equal(isExtraUsageReadingStale(reading, NOW + HOUR / 2), false)
  assert.equal(isExtraUsageReadingStale(reading, NOW + HOUR / 2 + 1), true)
  assert.ok(extraUsageReadingFor("appical", NOW + 11 * HOUR), "kept through a long backoff")
  assert.equal(EXTRA_USAGE_READING_MAX_AGE_MS, 12 * HOUR)
  // A reading from before the field counts as current for two default intervals.
  recordExtraUsageReading("default", MEASURED, NOW)
  const old = extraUsageReadingFor("default", NOW)!
  assert.equal(old.freshUntil, undefined)
  assert.equal(isExtraUsageReadingStale(old, NOW + EXTRA_USAGE_DEFAULT_FRESH_MS), false)
  assert.equal(isExtraUsageReadingStale(old, NOW + EXTRA_USAGE_DEFAULT_FRESH_MS + 1), true)
  // A freshUntil before the reading itself is dropped, not believed.
  recordExtraUsageReading("default", { ...MEASURED, freshUntil: NOW - 1 }, NOW)
  assert.equal(extraUsageReadingFor("default", NOW)?.freshUntil, undefined)
})

test("an attempt is recorded for every process, and a backoff, an API-key login and a recent attempt refuse the next", () => {
  assert.deepEqual(claimExtraUsageRead("appical", 60_000, NOW), { claimed: true })
  assert.deepEqual(snapshotFunds(NOW).reads.get("appical"), { attemptedAt: NOW })
  assert.deepEqual(claimExtraUsageRead("appical", 60_000, NOW + 30_000), { claimed: false, why: "recent" })
  assert.deepEqual(claimExtraUsageRead("appical", 60_000, NOW + 60_000), { claimed: true })

  recordExtraUsageOutcome("appical", { next: (previous) => ({ ...previous, notBefore: NOW + HOUR }) }, NOW + 60_000)
  assert.deepEqual(claimExtraUsageRead("appical", 0, NOW + HOUR - 1), { claimed: false, why: "backoff" })
  assert.deepEqual(claimExtraUsageRead("appical", 0, NOW + HOUR), { claimed: true })

  assert.equal(recordExtraUsageLogin("api", true, NOW), true)
  assert.equal(recordExtraUsageLogin("api", true, NOW + 1), false, "already marked")
  assert.deepEqual(claimExtraUsageRead("api", 0, NOW + 100 * HOUR), { claimed: false, why: "api-key" })
  assert.equal(recordExtraUsageLogin("api", false, NOW), true)
  assert.deepEqual(claimExtraUsageRead("api", 0, NOW + 100 * HOUR), { claimed: true })
  assert.deepEqual(claimExtraUsageRead("../evil", 0, NOW), { claimed: false, why: "recent" })
})

test("an outcome writes the reading and the read state in one go, and hands back the state before it", () => {
  const first = recordExtraUsageOutcome(
    "appical",
    { reading: MEASURED, next: () => ({ attemptedAt: NOW, refusal: "http-429", refusedAt: NOW, failures: 1 }) },
    NOW,
  )
  assert.equal(first, undefined)
  const second = recordExtraUsageOutcome("appical", { reading: undefined, next: (previous) => previous }, NOW)
  assert.equal(second?.refusal, "http-429")
  assert.equal(extraUsageReadingFor("appical", NOW)?.usedMinor, 14729, "undefined keeps the reading")
  recordExtraUsageOutcome("appical", { reading: null, next: () => ({}) }, NOW)
  assert.equal(extraUsageReadingFor("appical", NOW), undefined, "null deletes it")
  assert.equal(snapshotFunds(NOW).reads.has("appical"), false, "an empty state is not kept")
})

test("a read state with a bad field drops the field, and one untouched for thirty days goes", () => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    JSON.stringify({
      reads: {
        appical: { attemptedAt: NOW, refusal: "HTTP 429 Too Many", refusedAt: NOW, failures: "many", notBefore: -1 },
        default: { attemptedAt: NOW - EXTRA_USAGE_READ_STATE_MAX_AGE_MS - 1 },
        token: { attemptedAt: NOW, secret: "sk-ant-not-here" },
      },
    }),
  )
  const reads = snapshotFunds(NOW).reads
  assert.deepEqual(reads.get("appical"), { attemptedAt: NOW }, "only what is a time or a reason token")
  assert.equal(reads.has("default"), false)
  assert.deepEqual(reads.get("token"), { attemptedAt: NOW }, "an unknown field is never carried")
})

test("forgetting the readings keeps the consents, and writes nothing when there is nothing to forget", () => {
  assert.equal(forgetExtraUsageReads(NOW), true)
  assert.throws(() => statSync(file), "no file was created")
  recordExtraUsageReading("appical", MEASURED, NOW)
  claimExtraUsageRead("appical", 0, NOW)
  recordExtraUsageConsent("appical", NOW + HOUR, NOW)
  assert.equal(forgetExtraUsageReads(NOW), true)
  const store = snapshotFunds(NOW)
  assert.equal(store.extra.size, 0)
  assert.equal(store.reads.size, 0)
  assert.equal(store.consents.size, 1)
})
