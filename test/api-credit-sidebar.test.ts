/**
 * The `apiCredits` line in the sidebar's `Accounts` section
 * (`src/api-credit-sidebar.ts`, h #g343): its wording and colours, how it
 * gives up words to fit the row, an amount over the grant, an unpriced call,
 * a figure whose cycle renewed, the `~` on what is assumed rather than set
 * (h #g358), and where it goes among the account lines (in
 * place of `no reading yet`, under an account's usage lines, as an account of
 * its own) with the login line still last. No figure changes nothing.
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
  formatCreditDate,
  formatGrantUsd,
  withApiCreditLines,
} from "../src/api-credit-sidebar.js"
import type { ApiCreditFigure } from "../src/api-credit.js"
import type { AccountUsage, KnownAccounts, LoginExpiries } from "../src/account-usage.js"

const local = (year: number, month: number, day: number, hour = 0) => new Date(year, month - 1, day, hour).getTime()
const NOW = local(2026, 12, 12, 21)

function figure(over: Partial<ApiCreditFigure> = {}): ApiCreditFigure {
  return {
    grantUsd: 100,
    leftUsd: 95.4679,
    spentUsd: 4.5321,
    calls: 24,
    unpriced: 0,
    renewalDay: 26,
    cycleStart: local(2026, 11, 26),
    resetsAt: local(2026, 12, 26),
    computedAt: NOW,
    ...over,
  }
}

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

test("what rests on an assumed grant or renewal day is marked as an estimate, within the row (h #g358)", () => {
  const assumed = figure({ prefilled: ["grantUsd", "renewalDay"] })
  assert.equal(lineText(apiCreditLine("api", assumed, NOW, 60)), "api · ~$95.47 of $100 left · resets ~12-26")
  const row = lineText(apiCreditLine("api", assumed, NOW))
  assert.equal(row, "api · ~$95.47 of $100 left · ~12-26")
  assert.ok(Array.from(row).length <= 36)
  // The day alone moves both: the amount is what was spent since that day.
  assert.equal(lineText(apiCreditLine("api", figure({ prefilled: ["renewalDay"] }), NOW)), row)
  assert.equal(lineText(apiCreditLine("api", figure({ prefilled: ["grantUsd"] }), NOW, 60)), "api · ~$95.47 of $100 left · resets 12-26")
  // Counted down from a Console balance the amount is real; the day still is not.
  const balance = figure({ prefilled: ["grantUsd", "renewalDay"], calibratedAt: NOW - 1000 })
  assert.equal(lineText(apiCreditLine("api", balance, NOW)), "api · $95.47 of $100 left · ~12-26")
  // Until the assumed day passes, which ends the balance's cycle too.
  assert.equal(lineText(apiCreditLine("api", balance, local(2026, 12, 27))), "api · ~$100.00 of $100 left · ~01-26")
  assert.equal(lineText(apiCreditLine("api", { ...assumed, unpriced: 1 }, NOW, 60)), "api · ≤~$95.47 of $100 left · resets ~12-26")
  assert.equal(lineText(apiCreditLine("api", { ...assumed, leftUsd: -3 }, NOW)), "api · ~$3.00 over $100 · ~12-26")
})

test("a figure whose cycle renewed shows the whole grant and the next date", () => {
  const renewed = apiCreditLine("api", figure({ leftUsd: 2 }), local(2026, 12, 27), 60)
  assert.equal(lineText(renewed), "api · $100.00 of $100 left · resets 01-26")
  assert.equal(renewed.state, "ok")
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
