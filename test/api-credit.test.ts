/**
 * `apiCredits`' pure half (`src/api-credit.ts`, h #g343): the billing cycle
 * (a renewal day past a month's end, a year boundary), the figure from a set
 * of calls with and without a Console balance, a figure read after its cycle
 * renewed, what in a figure is assumed (h #g358), and the store: round trip, merge, the startup replace, the login
 * kind, bounds, modes, a broken file, and the TUI's changed-only reader.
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
  assumedParts,
  createApiCreditReader,
  creditCycle,
  currentFigure,
  figureFromCalls,
  keepApiCreditFigures,
  readApiCreditStore,
  recordApiCreditLogin,
  writeApiCreditFigure,
  type ApiCreditFigure,
} from "../src/api-credit.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-api-credit-"))
let file = ""
let counter = 0

beforeEach(() => {
  counter += 1
  file = join(DIR, `state-${counter}`, "api-credit.json")
  _setApiCreditStorePathForTests(file)
})

after(() => {
  _setApiCreditStorePathForTests(null)
  rmSync(DIR, { recursive: true, force: true })
})

const local = (year: number, month: number, day: number, hour = 0) => new Date(year, month - 1, day, hour).getTime()

function figure(over: Partial<ApiCreditFigure> = {}): ApiCreditFigure {
  return {
    grantUsd: 100,
    leftUsd: 95.47,
    spentUsd: 4.53,
    calls: 24,
    unpriced: 0,
    renewalDay: 26,
    cycleStart: local(2026, 11, 26),
    resetsAt: local(2026, 12, 26),
    computedAt: local(2026, 12, 12, 21),
    ...over,
  }
}

test("an assumed setting makes the amount an estimate until a Console balance, an assumed day the date always (h #g358)", () => {
  const both: ApiCreditFigure["prefilled"] = ["grantUsd", "renewalDay"]
  assert.deepEqual(assumedParts(figure()), { amount: false, date: false })
  assert.deepEqual(assumedParts(figure({ prefilled: both })), { amount: true, date: true })
  assert.deepEqual(assumedParts(figure({ prefilled: ["grantUsd"] })), { amount: true, date: false })
  const balance = figure({ prefilled: both, calibratedAt: local(2026, 12, 11) })
  assert.deepEqual(assumedParts(balance), { amount: false, date: true })
  // The balance ends with the cycle it was read in.
  assert.deepEqual(assumedParts(currentFigure(balance, local(2026, 12, 27))), { amount: true, date: true })
})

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

test("the figure is the grant minus every call in the cycle, and counts unpriced calls", () => {
  const now = local(2026, 12, 12, 21)
  const result = figureFromCalls(
    [
      { at: local(2026, 11, 25, 23), cost: 50 },
      { at: local(2026, 11, 26, 1), cost: 1.5 },
      { at: local(2026, 12, 11, 13), cost: 2.25 },
      { at: local(2026, 12, 12, 1), cost: null },
    ],
    { grantUsd: 100, renewalDay: 26, prefilled: ["grantUsd"] },
    now,
  )
  assert.equal(result.calls, 3)
  assert.equal(result.unpriced, 1)
  assert.equal(result.spentUsd, 3.75)
  assert.equal(result.leftUsd, 96.25)
  assert.equal(result.cycleStart, local(2026, 11, 26))
  assert.equal(result.resetsAt, local(2026, 12, 26))
  assert.deepEqual(result.prefilled, ["grantUsd"])
  assert.equal(result.calibratedAt, undefined)
  assert.equal(result.computedAt, now)
})

test("a Console balance read inside the cycle is counted down by the calls after it", () => {
  const now = local(2026, 12, 12, 21)
  const calls = [
    { at: local(2026, 11, 30), cost: 2 },
    { at: local(2026, 12, 10), cost: 1 },
    { at: local(2026, 12, 12, 10), cost: 0.5 },
    { at: local(2026, 12, 12, 11), cost: null },
  ]
  const calibrated = figureFromCalls(
    calls,
    { grantUsd: 100, renewalDay: 26, calibration: { balanceUsd: 98.04, at: local(2026, 12, 11) } },
    now,
  )
  assert.equal(calibrated.calibratedAt, local(2026, 12, 11))
  assert.equal(calibrated.leftUsd, 98.04 - 0.5)
  assert.equal(calibrated.unpriced, 1)
  assert.equal(calibrated.spentUsd, 3.5)
  assert.equal(calibrated.calls, 4)

  // A balance from the cycle before, or from the future, does not apply.
  for (const at of [local(2026, 11, 20), now + 60_000]) {
    const ignored = figureFromCalls(calls, { grantUsd: 100, renewalDay: 26, calibration: { balanceUsd: 10, at } }, now)
    assert.equal(ignored.calibratedAt, undefined)
    assert.equal(ignored.leftUsd, 100 - 3.5)
  }
})

test("a figure read after its cycle ended shows the whole grant of the next cycle", () => {
  const stored = figure({ calibratedAt: local(2026, 12, 1), prefilled: ["renewalDay"] })
  assert.equal(currentFigure(stored, local(2026, 12, 25, 23)), stored)
  const renewed = currentFigure(stored, local(2026, 12, 27))
  assert.equal(renewed.leftUsd, 100)
  assert.equal(renewed.spentUsd, 0)
  assert.equal(renewed.calls, 0)
  assert.equal(renewed.cycleStart, local(2026, 12, 26))
  assert.equal(renewed.resetsAt, local(2027, 1, 26))
  assert.equal(renewed.calibratedAt, undefined)
  assert.deepEqual(renewed.prefilled, ["renewalDay"])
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
      version: 1,
      accounts: {
        api: figure(),
        "Bad Name": figure(),
        nogrant: figure({ grantUsd: 0 }),
        badday: figure({ renewalDay: 32 }),
        backwards: figure({ resetsAt: 1, cycleStart: 2 }),
        text: { ...figure(), leftUsd: "95" },
      },
      logins: { api: { kind: "api-key", at: 1 }, other: { kind: "token", at: 1 } },
    }),
  )
  _setApiCreditStorePathForTests(shaped)
  const store = readApiCreditStore()
  assert.deepEqual([...store.figures.keys()], ["api"])
  assert.deepEqual([...store.logins.keys()], ["api"])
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
