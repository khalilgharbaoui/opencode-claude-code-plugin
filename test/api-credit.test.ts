/**
 * `apiCredits`' pure half (`src/api-credit.ts`, h #g343, h #g358): the credit
 * cycle (a renewal day past a month's end, a year boundary) and the UTC month,
 * what a figure is counted from (a Console balance, the operator's grant, or
 * nothing but what was spent), the figure from a set of calls for each, a
 * figure read after its period ended, one operator's settings before and after
 * their renewal, and the store: round trip, merge, the startup replace, the
 * login kind, bounds, modes, a broken file, a figure of the older shape, and
 * the TUI's changed-only reader.
 *
 * Usage: npx tsx --test test/api-credit.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, beforeEach, test } from "node:test"
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  MAX_API_CREDIT_ACCOUNTS,
  _setApiCreditStorePathForTests,
  apiCreditStorePath,
  countingSince,
  createApiCreditReader,
  creditCycle,
  creditPeriod,
  currentFigure,
  figureFromCalls,
  keepApiCreditFigures,
  readApiCreditStore,
  recordApiCreditLogin,
  utcMonth,
  writeApiCreditFigure,
  type ApiCreditFigure,
  type ApiCreditTerms,
} from "../src/api-credit.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-api-credit-"))
let file = ""
let counter = 0

beforeEach(() => {
  counter += 1
  file = join(DIR, `state-${counter}`, "api-credit.v2.json")
  _setApiCreditStorePathForTests(file)
})

after(() => {
  _setApiCreditStorePathForTests(null)
  rmSync(DIR, { recursive: true, force: true })
})

const local = (year: number, month: number, day: number, hour = 0) => new Date(year, month - 1, day, hour).getTime()

/** A Console balance read on 11 December, counted down to the renewal on the 26th. */
function figure(over: Partial<ApiCreditFigure> = {}): ApiCreditFigure {
  return {
    basis: "balance",
    leftUsd: 95.47,
    spentUsd: 0.53,
    calls: 4,
    unpriced: 0,
    since: local(2026, 12, 11),
    until: local(2026, 12, 26),
    month: { start: Date.UTC(2026, 11, 1), spentUsd: 4.53, calls: 24, unpriced: 0 },
    grantUsd: 100,
    renewalDay: 26,
    computedAt: local(2026, 12, 12, 21),
    ...over,
  }
}

const near = (actual: number | undefined, expected: number) =>
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`)

test("a cycle runs from local midnight on the renewal day to the next month's", () => {
  assert.deepEqual(creditCycle(26, local(2026, 12, 12, 21)), { start: local(2026, 11, 26), end: local(2026, 12, 26) })
  assert.deepEqual(creditCycle(26, local(2026, 12, 26)), { start: local(2026, 12, 26), end: local(2027, 1, 26) })
  assert.deepEqual(creditCycle(26, local(2026, 12, 25, 23)), { start: local(2026, 11, 26), end: local(2026, 12, 26) })
})

test("a renewal day past a month's end is that month's last day", () => {
  assert.deepEqual(creditCycle(31, local(2026, 2, 15)), { start: local(2026, 1, 31), end: local(2026, 2, 28) })
  assert.deepEqual(creditCycle(31, local(2028, 2, 29, 12)), { start: local(2028, 2, 29), end: local(2028, 3, 31) })
  assert.deepEqual(creditCycle(31, local(2026, 4, 30, 9)), { start: local(2026, 4, 30), end: local(2026, 5, 31) })
  assert.deepEqual(creditCycle(30, local(2026, 3, 1)), { start: local(2026, 2, 28), end: local(2026, 3, 30) })
})

test("a cycle crosses a year boundary both ways", () => {
  assert.deepEqual(creditCycle(15, local(2027, 1, 3)), { start: local(2026, 12, 15), end: local(2027, 1, 15) })
  assert.deepEqual(creditCycle(1, local(2026, 12, 31, 23)), { start: local(2026, 12, 1), end: local(2027, 1, 1) })
})

test("the calendar month is UTC's, as the Console's spend limits are", () => {
  assert.deepEqual(utcMonth(Date.UTC(2026, 11, 31, 23, 59)), { start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1) })
  assert.deepEqual(utcMonth(Date.UTC(2027, 0, 1)), { start: Date.UTC(2027, 0, 1), end: Date.UTC(2027, 1, 1) })
})

test("what is left is counted only from what the operator said, and nothing is filled in (h #g358)", () => {
  const now = local(2026, 12, 12, 21)
  const read = { balanceUsd: 98.04, at: local(2026, 12, 11) }
  const month = { basis: "spent", since: Date.UTC(2026, 11, 1), until: Date.UTC(2027, 0, 1) }
  const cycle = { basis: "grant", since: local(2026, 11, 26), until: local(2026, 12, 26) }
  // Half a statement is none: a grant with no day, a day with no grant.
  for (const terms of [{}, { grantUsd: 100 }, { renewalDay: 26 }]) assert.deepEqual(creditPeriod(terms, now), month)
  assert.deepEqual(creditPeriod({ grantUsd: 100, renewalDay: 26 }, now), cycle)
  // A balance holds until the renewal they named, or for good when they named none.
  assert.deepEqual(creditPeriod({ calibration: read }, now), { basis: "balance", since: read.at })
  assert.deepEqual(creditPeriod({ calibration: read }, local(2027, 6, 1)), { basis: "balance", since: read.at })
  assert.deepEqual(creditPeriod({ renewalDay: 26, calibration: read }, now), { basis: "balance", since: read.at, until: local(2026, 12, 26) })
  assert.equal(creditPeriod({ renewalDay: 26, calibration: read }, local(2026, 12, 26)).basis, "spent")
  assert.equal(creditPeriod({ grantUsd: 100, renewalDay: 26, calibration: read }, local(2026, 12, 26)).basis, "grant")
  // One from the future, or from a cycle that is over, is not used.
  for (const at of [now + 60_000, local(2026, 11, 20)]) {
    assert.deepEqual(creditPeriod({ grantUsd: 100, renewalDay: 26, calibration: { balanceUsd: 10, at } }, now), cycle)
  }
})

test("the count reaches back to the period's start or the UTC month's, whichever is older, and never moves back", () => {
  const now = local(2026, 12, 12, 21)
  assert.equal(countingSince({}, now), Date.UTC(2026, 11, 1))
  assert.equal(countingSince({ grantUsd: 100, renewalDay: 26 }, now), local(2026, 11, 26))
  assert.equal(countingSince({ calibration: { balanceUsd: 5, at: local(2026, 9, 9) } }, now), local(2026, 9, 9))
  for (const terms of [
    { grantUsd: 100, renewalDay: 3, calibration: { balanceUsd: 72.36, at: local(2026, 12, 23, 3) } },
    { grantUsd: 100, renewalDay: 28 },
    { calibration: { balanceUsd: 5, at: local(2026, 12, 23) } },
  ] as ApiCreditTerms[]) {
    let last = 0
    for (let day = 0; day < 120; day += 1) {
      const from = countingSince(terms, local(2026, 12, 23, 12) + day * 24 * 60 * 60 * 1000)
      assert.ok(from >= last)
      last = from
    }
  }
})

/** Calls around one cycle (26 November to 26 December) and one UTC month (December). */
const CALLS = [
  { at: local(2026, 11, 25, 23), cost: 50 },
  { at: local(2026, 11, 27), cost: 2 },
  { at: local(2026, 12, 10), cost: 1 },
  { at: local(2026, 12, 12, 10), cost: 0.5 },
  { at: local(2026, 12, 12, 11), cost: null },
]

test("a figure from the operator's grant counts the cycle's calls, the unpriced ones too", () => {
  const now = local(2026, 12, 12, 21)
  assert.deepEqual(figureFromCalls(CALLS, { grantUsd: 100, renewalDay: 26 }, now), {
    basis: "grant",
    leftUsd: 96.5,
    spentUsd: 3.5,
    calls: 4,
    unpriced: 1,
    since: local(2026, 11, 26),
    until: local(2026, 12, 26),
    month: { start: Date.UTC(2026, 11, 1), spentUsd: 1.5, calls: 3, unpriced: 1 },
    grantUsd: 100,
    renewalDay: 26,
    computedAt: now,
  })
})

test("a figure from a Console balance counts only the calls after it was read", () => {
  const now = local(2026, 12, 12, 21)
  const at = local(2026, 12, 11)
  const figured = figureFromCalls(CALLS, { grantUsd: 100, renewalDay: 26, calibration: { balanceUsd: 98.04, at } }, now)
  assert.equal(figured.basis, "balance")
  near(figured.leftUsd, 98.04 - 0.5)
  assert.deepEqual([figured.spentUsd, figured.calls, figured.unpriced], [0.5, 2, 1])
  assert.deepEqual([figured.since, figured.until], [at, local(2026, 12, 26)])
  assert.equal(figured.month.spentUsd, 1.5)
  // With no renewal day it never ends, and there is no grant to name.
  const open = figureFromCalls(CALLS, { calibration: { balanceUsd: 1, at } }, local(2027, 3, 1))
  near(open.leftUsd, 0.5)
  assert.equal("until" in open || "grantUsd" in open || "renewalDay" in open, false)
})

test("with nothing to count from the figure is what the UTC month spent, and says nothing about what is left", () => {
  const now = local(2026, 12, 12, 21)
  for (const terms of [{}, { grantUsd: 100 }, { renewalDay: 26 }]) {
    const figured = figureFromCalls(CALLS, terms, now)
    assert.equal(figured.basis, "spent")
    assert.equal("leftUsd" in figured, false)
    assert.deepEqual([figured.spentUsd, figured.calls, figured.unpriced], [1.5, 3, 1])
    assert.deepEqual([figured.since, figured.until], [Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)])
  }
})

test("the maintainer's own settings read right up to their renewal, and unconfirmed from it on", () => {
  const terms: ApiCreditTerms = {
    grantUsd: 100,
    renewalDay: 3,
    calibration: { balanceUsd: 72.36, at: Date.parse("2026-12-23T03:41:02+01:00") },
  }
  const renewal = local(2027, 1, 3)
  const calls = [
    { at: Date.parse("2026-12-23T01:00:00Z"), cost: 27.03 },
    { at: Date.parse("2026-12-24T12:00:00Z"), cost: 10 },
    { at: Date.parse("2027-01-01T12:00:00Z"), cost: 5 },
    { at: renewal + 60 * 60 * 1000, cost: 1.25 },
  ]
  const at = (now: number) => figureFromCalls(calls.filter((call) => call.at <= now), terms, now)

  const before = at(Date.parse("2026-12-24T13:00:00Z"))
  assert.deepEqual([before.basis, before.until], ["balance", renewal])
  near(before.leftUsd, 62.36)
  near(before.month.spentUsd, 37.03)
  // A new calendar month is not a renewal.
  const newYear = at(renewal - 1)
  assert.equal(newYear.basis, "balance")
  near(newYear.leftUsd, 57.36)
  near(newYear.month.spentUsd, 5)

  // At the renewal the balance is over. The sidebar's own roll-over, with no
  // call since, and a count by the ledger say the same.
  const rolled = currentFigure(newYear, renewal)
  assert.deepEqual([rolled.basis, rolled.leftUsd, rolled.since, rolled.until], ["grant", 100, renewal, local(2027, 2, 3)])
  assert.deepEqual({ ...at(renewal), computedAt: 0 }, { ...rolled, computedAt: 0 })
  const later = at(renewal + 2 * 60 * 60 * 1000)
  assert.equal(later.basis, "grant")
  near(later.leftUsd, 98.75)

  // A newer balance confirms it, and takes over.
  const confirmed: ApiCreditTerms = { ...terms, calibration: { balanceUsd: 98, at: renewal + 90 * 60 * 1000 } }
  const again = figureFromCalls(calls, confirmed, renewal + 2 * 60 * 60 * 1000)
  assert.deepEqual([again.basis, again.leftUsd, again.until], ["balance", 98, local(2027, 2, 3)])
})

test("a figure read after its period ended says what is known without it", () => {
  const stored = figure()
  assert.equal(currentFigure(stored, local(2026, 12, 25, 23)), stored)
  // The operator's grant is whole again, and nobody has seen it arrive.
  const renewed = currentFigure(stored, local(2026, 12, 27))
  assert.deepEqual(renewed, {
    ...stored,
    basis: "grant",
    leftUsd: 100,
    spentUsd: 0,
    calls: 0,
    since: local(2026, 12, 26),
    until: local(2027, 1, 26),
  })
  // A renewal day alone says when the balance ended, not what came after it.
  const { grantUsd: _grant, ...noGrant } = stored
  const spent = currentFigure(noGrant, local(2026, 12, 27))
  assert.equal(spent.basis, "spent")
  assert.equal("leftUsd" in spent, false)
  assert.deepEqual([spent.spentUsd, spent.calls], [4.53, 24])
  // And in a month with no call since, nothing was spent.
  const next = currentFigure(noGrant, local(2027, 1, 15))
  assert.deepEqual([next.basis, next.spentUsd, next.calls, next.since], ["spent", 0, 0, Date.UTC(2027, 0, 1)])
  assert.deepEqual(next.month, { start: Date.UTC(2027, 0, 1), spentUsd: 0, calls: 0, unpriced: 0 })
  // A balance with no renewal day has no end to pass.
  const { until: _until, renewalDay: _day, ...open } = stored
  assert.equal(currentFigure(open, local(2027, 9, 1)), open)
})

test("the store round-trips a figure, 0600 in a 0700 directory, and nothing else", () => {
  assert.equal(writeApiCreditFigure("api", figure()), true)
  const store = readApiCreditStore()
  assert.deepEqual(store.figures.get("api"), figure())
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(join(file, "..")).mode & 0o777, 0o700)
  }
  const raw = JSON.parse(readFileSync(file, "utf8"))
  assert.deepEqual(Object.keys(raw).sort(), ["accounts", "version"])
  assert.deepEqual(Object.keys(raw.accounts.api).sort(), Object.keys(figure()).sort())
})

test("another process's newer figure for the same account is kept; other accounts merge", () => {
  writeApiCreditFigure("api", figure({ computedAt: 2000, leftUsd: 90 }))
  writeApiCreditFigure("api", figure({ computedAt: 1000, leftUsd: 99 }))
  writeApiCreditFigure("work-api", figure({ computedAt: 1500, grantUsd: 200, leftUsd: 150 }))
  const figures = readApiCreditStore().figures
  assert.equal(figures.get("api")?.leftUsd, 90)
  assert.equal(figures.get("work-api")?.leftUsd, 150)
})

test("the startup replace keeps only the accounts whose line is on, and writes nothing when nothing changes", () => {
  writeApiCreditFigure("api", figure())
  writeApiCreditFigure("old", figure())
  assert.equal(keepApiCreditFigures(new Set(["api"])), true)
  assert.deepEqual([...readApiCreditStore().figures.keys()], ["api"])
  const before = statSync(file).mtimeMs
  assert.equal(keepApiCreditFigures(new Set(["api", "other"])), true)
  assert.equal(statSync(file).mtimeMs, before)
})

test("a subscription or no credential takes the figure away; an API key keeps it", () => {
  writeApiCreditFigure("api", figure())
  assert.equal(recordApiCreditLogin("api", "api-key", 10), true)
  assert.ok(readApiCreditStore().figures.has("api"))
  assert.equal(recordApiCreditLogin("api", "subscription", 20), true)
  const store = readApiCreditStore()
  assert.equal(store.figures.has("api"), false)
  assert.deepEqual(store.logins.get("api"), { kind: "subscription", at: 20 })
  assert.equal(recordApiCreditLogin("api", "subscription", 30), true)
  assert.equal(readApiCreditStore().logins.get("api")?.at, 20, "an unchanged kind is not rewritten")
  assert.equal(recordApiCreditLogin("Not A Name", "api-key"), false)
})

test("a broken file, a wrongly shaped entry and junk names read as nothing", () => {
  writeFileSync(join(DIR, "broken.json"), "{not json")
  _setApiCreditStorePathForTests(join(DIR, "broken.json"))
  assert.equal(readApiCreditStore().figures.size, 0)
  const shaped = join(DIR, "shaped.json")
  writeFileSync(
    shaped,
    JSON.stringify({
      version: 2,
      accounts: {
        api: figure(),
        "Bad Name": figure(),
        nogrant: figure({ grantUsd: 0 }),
        badday: figure({ renewalDay: 32 }),
        backwards: figure({ until: 1, since: 2 }),
        text: { ...figure(), leftUsd: "95" },
        spentleft: figure({ basis: "spent" }),
        noleft: figure({ leftUsd: undefined }),
        nomonth: figure({ month: undefined }),
        // What a build before h #g358 stored.
        older: { grantUsd: 100, leftUsd: 0.8, spentUsd: 99.2, calls: 900, unpriced: 0, renewalDay: 26, cycleStart: 1, resetsAt: 2, computedAt: 1 },
      },
      logins: { api: { kind: "api-key", at: 1 }, other: { kind: "token", at: 1 } },
    }),
  )
  _setApiCreditStorePathForTests(shaped)
  const store = readApiCreditStore()
  assert.deepEqual([...store.figures.keys()], ["api"])
  assert.deepEqual([...store.logins.keys()], ["api"])
})

test("the store is not the file an older build still writes its figures to", () => {
  _setApiCreditStorePathForTests(null)
  assert.match(apiCreditStorePath(), /opencode-claude-code-plugin[\\/]api-credit\.v2\.json$/)
})

test("the store holds at most MAX_API_CREDIT_ACCOUNTS accounts, the newest", () => {
  for (let index = 0; index <= MAX_API_CREDIT_ACCOUNTS; index += 1) {
    writeApiCreditFigure(`account-${index}`, figure({ computedAt: index + 1 }))
  }
  const figures = readApiCreditStore().figures
  assert.equal(figures.size, MAX_API_CREDIT_ACCOUNTS)
  assert.equal(figures.has("account-0"), false)
  assert.ok(figures.has(`account-${MAX_API_CREDIT_ACCOUNTS}`))
})

test("the TUI's reader hands back the same map until the file changes", () => {
  const reader = createApiCreditReader(() => file)
  assert.equal(reader.read().size, 0)
  writeApiCreditFigure("api", figure())
  const first = reader.read()
  assert.equal(first.get("api")?.leftUsd, 95.47)
  assert.equal(reader.read(), first)
  writeApiCreditFigure("api", figure({ leftUsd: 94, computedAt: figure().computedAt + 1 }))
  const second = reader.read()
  assert.notEqual(second, first)
  assert.equal(second.get("api")?.leftUsd, 94)
})
