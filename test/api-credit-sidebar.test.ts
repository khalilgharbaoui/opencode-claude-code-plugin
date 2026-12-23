/**
 * The `apiCredits` line in the sidebar's `Accounts` section
 * (`src/api-credit-sidebar.ts`, h #g343, h #g358): its wording and colours for
 * a Console balance with and without a renewal day, an unconfirmed grant and
 * an amount spent, how each gives up words to fit the row, an amount over the
 * grant, an unpriced call, a figure whose period ended, and where it goes among
 * the account lines (in place of `no reading yet`, under an account's usage
 * lines, as an account of its own) with the login line still last. No figure
 * changes nothing.
 *
 * Usage: npx tsx --test test/api-credit-sidebar.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"

import { accountUsageLines, lineText, NO_READING_TEXT, LOGIN_LINE } from "../src/account-sidebar.js"
import {
  API_CREDIT_LINE,
  apiCreditLine,
  creditState,
  formatBalanceAge,
  formatCreditDate,
  formatGrantUsd,
  withApiCreditLines,
} from "../src/api-credit-sidebar.js"
import type { ApiCreditFigure } from "../src/api-credit.js"
import type { AccountUsage, KnownAccounts, LoginExpiries } from "../src/account-usage.js"

const local = (year: number, month: number, day: number, hour = 0) => new Date(year, month - 1, day, hour).getTime()
const NOW = local(2026, 12, 12, 21)
const DAY_MS = 24 * 60 * 60 * 1000

/** A Console balance, counted down to a renewal day the operator set. */
function figure(over: Partial<ApiCreditFigure> = {}): ApiCreditFigure {
  return {
    basis: "balance",
    leftUsd: 95.4679,
    spentUsd: 0.5321,
    calls: 4,
    unpriced: 0,
    since: local(2026, 12, 11),
    until: local(2026, 12, 26),
    month: { start: Date.UTC(2026, 11, 1), spentUsd: 4.5321, calls: 24, unpriced: 0 },
    grantUsd: 100,
    renewalDay: 26,
    computedAt: NOW,
    ...over,
  }
}

/** A balance with nothing else set: no grant to measure it against, no renewal to end it. */
function openBalance(over: Partial<ApiCreditFigure> = {}): ApiCreditFigure {
  const { grantUsd: _grant, renewalDay: _day, until: _until, ...rest } = figure({ leftUsd: 72.36 })
  return { ...rest, ...over }
}

/** Nothing set: what the UTC month spent. */
function spent(over: Partial<ApiCreditFigure> = {}): ApiCreditFigure {
  const { leftUsd: _left, ...rest } = openBalance()
  return { ...rest, basis: "spent", spentUsd: 27.65, since: Date.UTC(2026, 11, 1), until: Date.UTC(2027, 0, 1), ...over }
}

const row = (value: ApiCreditFigure, width?: number, now = NOW) => lineText(apiCreditLine("api", value, now, width))

const known = (...names: string[]): KnownAccounts => new Map(names.map((name) => [name, { at: NOW }]))

test("the line names what is left of what, and when it renews", () => {
  const wide = apiCreditLine("api", figure(), NOW, 60)
  assert.equal(lineText(wide), "api · $95.47 of $100 left · resets 12-26")
  assert.equal(wide.window, API_CREDIT_LINE)
  assert.equal(wide.state, "ok")
  assert.deepEqual(
    wide.segments.map((segment) => segment.role),
    ["agent", "muted", "ok", "muted", "muted", "reset"],
  )
  assert.equal(formatGrantUsd(12.5), "$12.50")
  assert.equal(formatCreditDate(local(2027, 1, 3)), "01-03")
})

test("a narrow row gives up the word, then `of $100`, then the date, before it cuts", () => {
  assert.equal(lineText(apiCreditLine("api", figure(), NOW)), "api · $95.47 of $100 left · 12-26")
  assert.equal(lineText(apiCreditLine("api-credits", figure(), NOW, 36)), "api-credits · $95.47 left · 12-26")
  assert.equal(lineText(apiCreditLine("api", figure(), NOW, 20)), "api · $95.47 left")
  assert.equal(lineText(apiCreditLine("api", figure(), NOW, 12)), "api · $95.4…")
  for (const width of [8, 12, 20, 36, 60]) {
    assert.ok(Array.from(lineText(apiCreditLine("api", figure(), NOW, width))).length <= width)
  }
})

test("the colour follows how much of the grant is spent, and an unpriced call makes the amount a bound", () => {
  assert.equal(creditState(figure({ leftUsd: 26 })), "ok")
  assert.equal(creditState(figure({ leftUsd: 25 })), "warning")
  assert.equal(apiCreditLine("api", figure({ leftUsd: 25 }), NOW, 60).segments[2].role, "effort")
  assert.equal(creditState(figure({ leftUsd: 0 })), "limited")
  const over = apiCreditLine("api", figure({ leftUsd: -3.2 }), NOW, 60)
  assert.equal(lineText(over), "api · $3.20 over $100 · resets 12-26")
  assert.equal(over.segments[2].role, "error")
  assert.equal(over.state, "limited")
  assert.equal(lineText(apiCreditLine("api", figure({ unpriced: 2 }), NOW, 60)), "api · ≤$95.47 of $100 left · resets 12-26")
  assert.equal(lineText(apiCreditLine("api", figure({ leftUsd: -1, unpriced: 1 }), NOW, 60)), "api · ≥$1.00 over $100 · resets 12-26")
})

test("a balance with no renewal day is counted down with its age, a warning once transcripts may be gone (h #g358)", () => {
  const read = openBalance({ since: NOW - 3 * DAY_MS })
  assert.equal(row(read), "api · $72.36 left · balance 3d old")
  assert.equal(row(read, 30), "api · $72.36 left · 3d old")
  assert.equal(row(read, 20), "api · $72.36 left")
  assert.equal(row({ ...read, grantUsd: 100 }, 60), "api · $72.36 of $100 left · balance 3d old")
  const age = (days: number) => apiCreditLine("api", openBalance({ since: NOW - days * DAY_MS }), NOW, 60).segments.at(-1)
  assert.deepEqual(age(29), { text: "balance 29d old", role: "reset" })
  assert.deepEqual(age(30), { text: "balance 30d old", role: "effort" })
  assert.deepEqual([90_000, 5 * 60 * 60_000, -1].map(formatBalanceAge), ["1m", "5h", "0m"])
  // How much of it is spent is not known, so it warns only once it is gone.
  assert.equal(creditState(openBalance({ leftUsd: 0.5 })), "ok")
  assert.equal(creditState(openBalance({ leftUsd: 0 })), "limited")
  assert.equal(row(openBalance({ leftUsd: -2, since: NOW - DAY_MS })), "api · $2.00 over · balance 1d old")
})

test("the grant after a renewal is unconfirmed, and that is the last thing given up (h #g358)", () => {
  const grant = figure({ basis: "grant", leftUsd: 98.75, since: local(2026, 11, 26) })
  assert.equal(row(grant, 60), "api · $98.75 of $100 left · unconfirmed · resets 12-26")
  assert.equal(row(grant, 50), "api · $98.75 of $100 left · unconfirmed · 12-26")
  assert.equal(row(grant, 40), "api · $98.75 of $100 left · unconfirmed")
  assert.equal(row(grant), "api · $98.75 left · unconfirmed")
  assert.equal(row(grant, 20), "api · $98.75 left?")
  const word = apiCreditLine("api", grant, NOW).segments.at(-1)
  assert.deepEqual(word, { text: "unconfirmed", role: "effort" })
})

test("with nothing to count from the line says what was spent, never what is left, and names no reset (h #g358)", () => {
  assert.equal(row(spent()), "api · $27.65 spent this month (UTC)")
  assert.equal(row(spent(), 30), "api · $27.65 spent this month")
  assert.equal(row(spent(), 20), "api · $27.65 spent")
  assert.equal(row(spent({ unpriced: 1 }), 60), "api · ≥$27.65 spent this month (UTC)")
  const line = apiCreditLine("api", spent(), NOW)
  assert.deepEqual(line.segments.map((segment) => segment.role), ["agent", "muted", "cost", "muted"])
  assert.equal(line.state, "ok")
  for (const width of [12, 20, 36, 60]) assert.doesNotMatch(row(spent(), width), /left|reset|01-01/)
})

test("a figure whose period ended shows what the settings still say", () => {
  const renewed = apiCreditLine("api", figure({ leftUsd: 2 }), local(2026, 12, 27), 60)
  assert.equal(lineText(renewed), "api · $100.00 of $100 left · unconfirmed · resets 01-26")
  assert.equal(renewed.state, "ok")
  const { grantUsd: _grant, ...noGrant } = figure()
  assert.equal(row(noGrant, 36, local(2026, 12, 27)), "api · $4.53 spent this month (UTC)")
  assert.equal(row(spent(), 36, local(2027, 1, 15)), "api · $0.00 spent this month (UTC)")
})

test("no shape is ever wider than its row", () => {
  const shapes = [figure(), openBalance(), figure({ basis: "grant" }), spent(), figure({ leftUsd: -1234.5, unpriced: 1 })]
  for (const shape of shapes) {
    for (let width = 8; width <= 64; width += 1) assert.ok(Array.from(row(shape, width)).length <= width, `${row(shape, width)} at ${width}`)
  }
})

test("it replaces `no reading yet`, alphabetically among the other accounts", () => {
  const lines = accountUsageLines(new Map(), NOW, 36, known("api", "appical", "default"), new Map(), undefined, new Map([["api", figure()]]))
  assert.deepEqual(lines.map(lineText), [
    "api · $95.47 of $100 left · 12-26",
    `appical · ${NO_READING_TEXT}`,
    `default · ${NO_READING_TEXT}`,
  ])
  assert.equal(lines[0].detail, false)
})

test("under an account that has usage lines it is a detail line after them, and the login line stays last", () => {
  const usage: AccountUsage = new Map([
    ["work", new Map([["five_hour", { utilization: 0.28, resetsAt: local(2026, 12, 12, 23), status: "allowed", observedAt: NOW, noted: [] }]])],
  ])
  const logins: LoginExpiries = new Map([["work", { expiresAt: NOW + 2 * 24 * 60 * 60 * 1000, observedAt: NOW, warnDays: 10 }]])
  const lines = accountUsageLines(usage, NOW, 36, known("work"), logins, undefined, new Map([["work", figure()]]))
  assert.deepEqual(
    lines.map((line) => [line.window, line.detail]),
    [
      ["five_hour", false],
      [API_CREDIT_LINE, true],
      [LOGIN_LINE, true],
    ],
  )
  assert.equal(lineText(lines[1]), "       $95.47 of $100 left · 12-26")
})

test("an account no other line lists gets a line of its own, in order", () => {
  const out = withApiCreditLines(
    accountUsageLines(new Map(), NOW, 36, known("beta", "delta")),
    new Map([
      ["alpha", figure()],
      ["charlie", figure({ leftUsd: 10 })],
      ["zulu", figure()],
    ]),
    NOW,
  )
  assert.deepEqual(
    out.map((line) => line.account),
    ["alpha", "beta", "charlie", "delta", "zulu"],
  )
  assert.equal(out[2].state, "warning")
})

test("without a figure the account lines are exactly what they were", () => {
  const plain = accountUsageLines(new Map(), NOW, 36, known("api", "default"))
  assert.deepEqual(accountUsageLines(new Map(), NOW, 36, known("api", "default"), new Map(), undefined, new Map()), plain)
  assert.equal(withApiCreditLines(plain, new Map(), NOW), plain)
})
