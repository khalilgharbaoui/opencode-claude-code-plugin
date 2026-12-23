/**
 * The sidebar's `Accounts` lines (`src/account-sidebar.ts`, h #g244, h #g248,
 * h #g266): what is left of each account's five-hour window, the detail lines
 * under it (the weekly window at any level, the weekly window of the model the
 * viewed session last spawned, and the most pressing other window, h #g326),
 * how each reads, which
 * colour each piece takes, that every account registered at startup is listed
 * from the first draw, that an account the store knows nothing about is
 * not, and the login line an account whose claude.ai login is about to end
 * gets under it (h #g301).
 *
 * Usage: npx tsx --test test/account-sidebar.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"

import {
  EXTRA_USAGE_LEVEL,
  EXTRA_USAGE_LINE,
  LOGIN_ENDED_TEXT,
  LOGIN_LINE,
  NO_READING_TEXT,
  accountUsageLines,
  formatResetClock,
  lineText,
  percentLeft,
  pressingWindow,
  resetSpellings,
  shortWindowName,
  type AccountUsageLine,
} from "../src/account-sidebar.js"
import type { AccountUsage, KnownAccounts, LoginExpiries, WindowUsage } from "../src/account-usage.js"
import { EXTRA_USAGE_STATUS } from "../src/account-usage.js"
import { formatMinor, type ExtraUsageReading } from "../src/account-funds.js"
import { API_CREDIT_LINE } from "../src/api-credit-sidebar.js"
import type { ApiCreditFigure } from "../src/api-credit.js"
import { SIDEBAR_ROW_WIDTH } from "../src/subagent-sidebar.js"

const NOW = new Date(2026, 9, 17, 15, 30).getTime()
const AT_18 = new Date(2026, 9, 17, 18, 0).getTime()
const TOMORROW = new Date(2026, 9, 18, 1, 20).getTime()
const OCT_21 = new Date(2026, 9, 21, 12, 0).getTime()

function reading(over: Partial<WindowUsage> = {}): WindowUsage {
  return { utilization: 0.72, resetsAt: AT_18, status: "allowed_warning", observedAt: NOW, noted: [], ...over }
}

function usage(entries: Record<string, Record<string, WindowUsage>>): AccountUsage {
  return new Map(
    Object.entries(entries).map(([account, windows]) => [account, new Map(Object.entries(windows))]),
  )
}

/** What the server half registered at startup. */
function known(entries: Record<string, { tier?: string }>): KnownAccounts {
  return new Map(Object.entries(entries).map(([account, record]) => [account, { ...record, at: NOW }]))
}

const roleOf = (line: AccountUsageLine, text: string) => line.segments.find((segment) => segment.text === text)?.role
const painted = (line: AccountUsageLine) => line.segments.map((segment) => [segment.text, segment.role])

test("one line per account: name, what is left of the five-hour window, and the local reset", () => {
  const lines = accountUsageLines(usage({ appical: { five_hour: reading() } }), NOW)
  assert.equal(lines.length, 1)
  assert.equal(lineText(lines[0]), "appical · 5h 28% left · resets 18:00")
  assert.equal(lines[0].state, "ok")
  assert.equal(lines[0].detail, false)
})

test("what is left is whole percent, never below zero", () => {
  assert.equal(percentLeft(0.72), 28)
  assert.equal(percentLeft(0), 100)
  assert.equal(percentLeft(0.9), 10)
  // The CLI documents utilization above 1 for usage past a window's cap.
  assert.equal(percentLeft(1.2), 0)
})

test("a reset on another day carries its date in the usage note's notation, with or without the year", () => {
  assert.equal(formatResetClock(OCT_21, NOW), "2026-10-21 12:00")
  assert.equal(formatResetClock(OCT_21, NOW, false), "10-21 12:00")
  assert.equal(formatResetClock(AT_18, NOW), "18:00")
  assert.deepEqual(resetSpellings(reading({ resetsAt: OCT_21 }), NOW), [
    "resets 2026-10-21 12:00",
    "2026-10-21 12:00",
    "10-21 12:00",
  ])
  assert.deepEqual(resetSpellings(reading(), NOW), ["resets 18:00", "18:00"])
  assert.deepEqual(resetSpellings(reading({ resetsAt: undefined, resetsText: "6pm" }), NOW), ["resets 6pm", "6pm"])
  assert.deepEqual(resetSpellings(reading({ resetsAt: undefined }), NOW), [])
})

test("a reset on another day fits the row by dropping the word, then the year, the same way on every line", () => {
  const appical = (over: Partial<WindowUsage> = {}) => ({ five_hour: reading({ resetsAt: TOMORROW, ...over }) })
  // `resets 2026-10-18 01:20` would be 47 cells with the name, the date alone 40; without the year it fits.
  assert.equal(lineText(accountUsageLines(usage({ appical: appical() }), NOW)[0]), "appical · 5h 28% left · 10-18 01:20")
  // Given the room, the word stays.
  assert.equal(
    lineText(accountUsageLines(usage({ appical: appical() }), NOW, 60)[0]),
    "appical · 5h 28% left · resets 2026-10-18 01:20",
  )
  // One line that needs the shortest spelling takes the year off every line, so the column reads alike.
  const two = accountUsageLines(
    usage({ appical: appical(), default: appical({ utilization: null, status: "allowed" }) }),
    NOW,
  )
  assert.deepEqual(two.map(lineText), ["appical · 5h 28% left · 10-18 01:20", "default · 5h ok · 10-18 01:20"])
  // A reset today keeps its word beside them while its own line fits.
  const mixed = accountUsageLines(usage({ appical: appical(), default: { five_hour: reading() } }), NOW)
  assert.deepEqual(mixed.map(lineText), ["appical · 5h 28% left · 10-18 01:20", "default · 5h 28% left · resets 18:00"])
})

test("a reset today that does not fit drops its word rather than being cut (h #g321)", () => {
  // Measured in the sidebar: `default · 5h 100% left · resets 21:10` is 37 cells
  // against a 36-cell row, and with one spelling it was cut to `resets 21:…`.
  const full = reading({ utilization: 0, resetsAt: AT_18 })
  const [line] = accountUsageLines(usage({ default: { five_hour: full } }), NOW)
  assert.equal(lineText(line), "default · 5h 100% left · 18:00")
  assert.equal(lineText(line).includes("…"), false)
  // The time keeps its own colour without the word.
  assert.deepEqual(line.segments.slice(-1), [{ text: "18:00", role: "reset" }])
  // The interactive transport's phrase already fell back this way.
  assert.deepEqual(resetSpellings(reading({ resetsAt: undefined, resetsText: "6pm" }), NOW), ["resets 6pm", "6pm"])
  // Only the line that would be cut drops it: a neighbour today keeps its word,
  // and a line with a date keeps the spelling it would have had.
  const tomorrow = new Date(2026, 9, 18, 1, 20).getTime()
  const lines = accountUsageLines(
    usage({ default: { five_hour: full }, home: { five_hour: reading() }, work: { five_hour: reading({ resetsAt: tomorrow }) } }),
    NOW,
    60,
  )
  assert.deepEqual(lines.map(lineText), [
    "default · 5h 100% left · resets 18:00",
    "home · 5h 28% left · resets 18:00",
    "work · 5h 28% left · resets 2026-10-18 01:20",
  ])
  const narrow = accountUsageLines(usage({ default: { five_hour: full }, home: { five_hour: reading() } }), NOW)
  assert.deepEqual(narrow.map(lineText), ["default · 5h 100% left · 18:00", "home · 5h 28% left · resets 18:00"])
})

test("window names are short, an unknown one is shown as itself and `unknown` as nothing", () => {
  assert.equal(shortWindowName("five_hour"), "5h")
  assert.equal(shortWindowName("seven_day"), "7d")
  assert.equal(shortWindowName("seven_day_opus"), "7d opus")
  assert.equal(shortWindowName("brand_new"), "brand new")
  assert.equal(shortWindowName("unknown"), "")
})

test("the most pressing window is the refused one first, else the fullest, and can leave one out", () => {
  const windows = new Map([
    ["five_hour", reading({ utilization: 0.4 })],
    ["seven_day", reading({ utilization: 0.81 })],
  ])
  assert.equal(pressingWindow(windows, NOW)?.[0], "seven_day")
  windows.set("seven_day_opus", reading({ utilization: null, status: "rejected" }))
  assert.equal(pressingWindow(windows, NOW)?.[0], "seven_day_opus")
  windows.set("five_hour", reading({ utilization: null, status: "rejected" }))
  assert.equal(pressingWindow(windows, NOW, "five_hour")?.[0], "seven_day_opus")
})

test("a refusal reads `limited`, the interactive transport's included, with whatever reset it named", () => {
  const lines = accountUsageLines(
    usage({
      appical: { five_hour: reading({ utilization: null, status: "rejected" }) },
      default: {
        unknown: reading({ utilization: null, status: "rejected", resetsAt: undefined, resetsText: "6pm" }),
      },
    }),
    NOW,
  )
  assert.deepEqual(lines.map(lineText), ["appical · 5h limited · resets 18:00", "default · limited · resets 6pm"])
  assert.deepEqual(lines.map((line) => line.state), ["limited", "limited"])
  assert.equal(roleOf(lines[0], "5h limited"), "error")
})

test("the level and the reset time are different roles, and the word `resets` stays muted", () => {
  const [line] = accountUsageLines(usage({ appical: { five_hour: reading() } }), NOW)
  assert.deepEqual(painted(line), [
    ["appical", "agent"],
    [" · ", "muted"],
    ["5h 28% left", "ok"],
    [" · ", "muted"],
    ["resets ", "muted"],
    ["18:00", "reset"],
  ])
  // A refusal colours the level, never the time: the time is what the operator waits for.
  const [limited] = accountUsageLines(
    usage({ appical: { five_hour: reading({ utilization: null, status: "rejected" }) } }),
    NOW,
  )
  assert.deepEqual(painted(limited).slice(2), [
    ["5h limited", "error"],
    [" · ", "muted"],
    ["resets ", "muted"],
    ["18:00", "reset"],
  ])
  // With the word dropped, the whole date and time is the reset's.
  const [dated] = accountUsageLines(usage({ appical: { five_hour: reading({ resetsAt: TOMORROW }) } }), NOW)
  assert.deepEqual(painted(dated).slice(3), [[" · ", "muted"], ["10-18 01:20", "reset"]])
  // The interactive transport's phrase splits the same way, given the room; at the row's width it is cut.
  const phrase = usage({ appical: { five_hour: reading({ resetsAt: undefined, resetsText: "6pm (Europe/Amsterdam)" }) } })
  const [phrased] = accountUsageLines(phrase, NOW, 60)
  assert.deepEqual(painted(phrased).slice(4), [["resets ", "muted"], ["6pm (Europe/Amsterdam)", "reset"]])
  assert.equal(lineText(accountUsageLines(phrase, NOW)[0]), "appical · 5h 28% left · 6pm (Europe…")
})

test("every account registered at startup is listed from the first draw: its tier and `no reading yet` until one arrives", () => {
  const lines = accountUsageLines(
    usage({ appical: { five_hour: reading() } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ default: { tier: "Max 20x" }, appical: { tier: "Max 5x" } }),
  )
  assert.deepEqual(lines.map(lineText), ["appical · 5h 28% left · resets 18:00", "default · Max 20x · no reading yet"])
  assert.deepEqual(lines.map((line) => line.state), ["ok", "none"])
  assert.equal(lines[1].window, "")
  assert.deepEqual(painted(lines[1]), [
    ["default", "agent"],
    [" · ", "muted"],
    ["Max 20x", "tier"],
    [" · ", "muted"],
    [NO_READING_TEXT, "muted"],
  ])
  // An account with a reading shows the reading, never its tier.
  assert.equal(roleOf(lines[0], "Max 5x"), undefined)
  // Without a tier the line says only that no reading has arrived.
  assert.equal(
    lineText(accountUsageLines(new Map(), NOW, SIDEBAR_ROW_WIDTH, known({ default: {} }))[0]),
    "default · no reading yet",
  )
  // An account the store knows only from a reading (one from before this install registered any) is still listed.
  assert.deepEqual(
    accountUsageLines(usage({ old: { five_hour: reading() } }), NOW, SIDEBAR_ROW_WIDTH, known({ default: {} })).map(lineText),
    ["default · no reading yet", "old · 5h 28% left · resets 18:00"],
  )
})

test("a registered account whose five-hour window has reset has all of a fresh one, with no reset time", () => {
  const over = accountUsageLines(
    usage({ appical: { five_hour: reading({ resetsAt: NOW - 1, utilization: 0.97 }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ appical: { tier: "Max 20x" } }),
  )
  assert.deepEqual(over.map(lineText), ["appical · 5h 100% left"])
  assert.equal(over[0].state, "ok")
  assert.equal(over[0].window, "five_hour")
  assert.equal(roleOf(over[0], "5h 100% left"), "ok")
  // A refusal that has reset is over too.
  assert.deepEqual(
    accountUsageLines(
      usage({ appical: { five_hour: reading({ resetsAt: NOW - 1, utilization: null, status: "rejected" }) } }),
      NOW,
      SIDEBAR_ROW_WIDTH,
      known({ appical: {} }),
    ).map(lineText),
    ["appical · 5h 100% left"],
  )
})

test("a registered account whose only window has reset reads `no reading yet` again, and gives up its tier before it is cut", () => {
  const over = accountUsageLines(
    usage({ appical: { seven_day: reading({ resetsAt: NOW - 1 }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ appical: { tier: "Max 20x" } }),
  )
  assert.deepEqual(over.map(lineText), ["appical · Max 20x · no reading yet"])
  assert.equal(over[0].state, "none")
  // `appical-work · Max 20x · no reading yet` is 39 cells; at 30 the tier goes and the rest stays whole.
  const tight = accountUsageLines(new Map(), NOW, 30, known({ "appical-work": { tier: "Max 20x" } }))
  assert.equal(lineText(tight[0]), "appical-work · no reading yet")
  // A line with no reading does not move the reset column of the lines that have one.
  const mixed = accountUsageLines(
    usage({ appical: { five_hour: reading({ resetsAt: TOMORROW }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ workstation: { tier: "Enterprise" } }),
  )
  assert.deepEqual(mixed.map(lineText), ["appical · 5h 28% left · 10-18 01:20", "workstation · no reading yet"])
})

test("a weekly window gets a second line even below 75% used", () => {
  const lines = accountUsageLines(
    usage({
      appical: {
        five_hour: reading({ utilization: 0.3, status: "allowed" }),
        seven_day: reading({ utilization: 0.81, status: "allowed", resetsAt: OCT_21 }),
      },
    }),
    NOW,
  )
  assert.deepEqual(lines.map(lineText), ["appical · 5h 70% left · resets 18:00", "          7d 19% left · 10-21 12:00"])
  assert.deepEqual(
    lines.map((line) => [line.window, line.state, line.detail]),
    [
      ["five_hour", "ok", false],
      ["seven_day", "warning", true],
    ],
  )
  assert.equal(roleOf(lines[0], "5h 70% left"), "ok", "a weekly warning does not dim the five-hour level")
  assert.equal(roleOf(lines[1], "7d 19% left"), "effort")
  // Weekly headroom stays visible below the warning level too.
  const calm = accountUsageLines(
    usage({ appical: { five_hour: reading({ utilization: 0.3 }), seven_day: reading({ utilization: 0.5 }) } }),
    NOW,
  )
  assert.deepEqual(calm.map(lineText), ["appical · 5h 70% left · resets 18:00", "          7d 50% left · resets 18:00"])
})

test("the weekly window and the active model's weekly window keep separate reset dates within the sidebar width", () => {
  const data = usage({ default: {
    five_hour: reading({ utilization: 0.1 }),
    seven_day: reading({ utilization: 0.4, resetsAt: OCT_21 }),
    seven_day_opus: reading({ utilization: 0.2, resetsAt: TOMORROW }),
    seven_day_sonnet: reading({ utilization: 0.3 }),
  } })
  const render = (model?: string) => accountUsageLines(data, NOW, SIDEBAR_ROW_WIDTH, new Map(), new Map(), { model })
  const lines = render("claude-opus-5-5")
  assert.deepEqual(lines.map(lineText), [
    "default · 5h 90% left · resets 18:00",
    "          7d 60% left · 10-21 12:00",
    "      7d opus 80% left · 10-18 01:20",
  ])
  assert.ok(lines.every((line) => Array.from(lineText(line)).length <= SIDEBAR_ROW_WIDTH))
  assert.equal(roleOf(lines[2], "7d opus 80% left"), "ok")
  // A fast twin is the same family.
  assert.deepEqual(render("claude-opus-5-5-fast").map((line) => line.window), ["five_hour", "seven_day", "seven_day_opus"])
  assert.deepEqual(render("claude-sonnet-5-5").map((line) => line.window), ["five_hour", "seven_day", "seven_day_sonnet"])
  // A family Claude Code reports no weekly window for (2.1.322: Fable, Haiku) adds nothing.
  assert.deepEqual(render("claude-fable-5-2").map((line) => line.window), ["five_hour", "seven_day"])
  assert.deepEqual(render("claude-haiku-5-5").map((line) => line.window), ["five_hour", "seven_day"])
})

test("missing, expired and unknown model readings do not become invented headroom", () => {
  const data = usage({ default: {
    five_hour: reading(),
    seven_day: reading({ resetsAt: NOW }),
    seven_day_opus: reading({ resetsAt: NOW - 1 }),
    seven_day_overage_included: reading({ utilization: 0.4 }),
  } })
  const render = (model?: string) => accountUsageLines(data, NOW, SIDEBAR_ROW_WIDTH, new Map(), new Map(), { model })
  assert.deepEqual(render("claude-opus-5-5").map((line) => line.window), ["five_hour"])
  assert.deepEqual(render("unknown").map((line) => line.window), ["five_hour"])
  data.get("default")!.set("seven_day_opus", reading({ utilization: null }))
  assert.ok(render("claude-opus-5-5").some((line) => lineText(line).includes("7d opus ok")))
})

test("active model usage belongs only to its spawned account and windows are not duplicated", () => {
  const windows = { five_hour: reading(), seven_day_opus: reading({ utilization: 0.1 }) }
  const lines = accountUsageLines(usage({ default: windows, work: windows }), NOW, 36, new Map(), new Map(), {
    model: "claude-opus-5-5@work", account: "work",
  })
  assert.deepEqual(lines.filter((line) => line.window === "seven_day_opus").map((line) => line.account), ["work"])
  const onlyModel = accountUsageLines(usage({ work: { seven_day_opus: reading() } }), NOW, 36, new Map(), new Map(), {
    model: "claude-opus-5-5", account: "work",
  })
  assert.equal(onlyModel.length, 1)
})

test("a refused model window stays visible and dims five-hour headroom", () => {
  const lines = accountUsageLines(usage({ default: {
    five_hour: reading(), seven_day: reading({ utilization: 0.1 }),
    seven_day_opus: reading({ status: "rejected", utilization: 1 }),
  } }), NOW, 36, new Map(), new Map(), { model: "claude-opus-5-5" })
  assert.deepEqual(lines.map((line) => line.window), ["five_hour", "seven_day", "seven_day_opus"])
  assert.equal(roleOf(lines[0], "5h 28% left"), "muted")
  assert.equal(lines[2].state, "limited")
})

test("extra-usage reset keeps its full date beside the newly visible weekly row", () => {
  const lines = accountUsageLines(usage({ default: {
    five_hour: reading({ utilization: 0.43 }),
    seven_day: reading({ utilization: 0.44, resetsAt: OCT_21 }),
    seven_day_overage_included: reading({ utilization: 0.77, resetsAt: OCT_21 }),
  } }), NOW)
  assert.deepEqual(lines.map(lineText), [
    "default · 5h 57% left · resets 18:00",
    "          7d 56% left · 10-21 12:00",
    "     7d extra 23% left · 10-21 12:00",
  ])
  assert.ok(lines.every((line) => !lineText(line).includes("…")))
})

test("a refused weekly window mutes the five-hour level, which is no room to work in", () => {
  const lines = accountUsageLines(
    usage({
      default: {
        five_hour: reading({ utilization: 0.1, status: "allowed" }),
        seven_day: reading({ utilization: null, status: "rejected", resetsAt: OCT_21 }),
      },
    }),
    NOW,
  )
  assert.deepEqual(lines.map(lineText), ["default · 5h 90% left · resets 18:00", "          7d limited · 10-21 12:00"])
  assert.equal(roleOf(lines[0], "5h 90% left"), "muted")
  assert.equal(roleOf(lines[1], "7d limited"), "error")
  assert.equal(lines[1].state, "limited")
  // The same under a five-hour window that has reset.
  const rolled = accountUsageLines(
    usage({
      default: {
        five_hour: reading({ resetsAt: NOW - 1 }),
        seven_day: reading({ utilization: null, status: "rejected", resetsAt: OCT_21 }),
      },
    }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ default: {} }),
  )
  assert.deepEqual(rolled.map(lineText), ["default · 5h 100% left", "          7d limited · 10-21 12:00"])
  assert.equal(roleOf(rolled[0], "5h 100% left"), "muted")
})

test("an account with no five-hour reading shows its most pressing window instead, in what is left", () => {
  const lines = accountUsageLines(usage({ appical: { seven_day: reading({ utilization: 0.9 }) } }), NOW)
  assert.deepEqual(lines.map(lineText), ["appical · 7d 10% left · resets 18:00"])
  assert.equal(lines[0].state, "warning")
  assert.equal(lines[0].detail, false)
  // A reset today that does not fit with its word drops the word and keeps the
  // time (h #g321); before, the whole reset went, word and all.
  const opus = accountUsageLines(usage({ appical: { seven_day_opus: reading({ utilization: 0.9 }) } }), NOW)
  assert.deepEqual(opus.map(lineText), ["appical · 7d opus 10% left · 18:00"])
  // One that does not fit even without the word still takes the word with it
  // rather than leave it hanging.
  const longer = accountUsageLines(usage({ appical: { seven_day_opus: reading({ utilization: 0.9 }) } }), NOW, 29)
  assert.deepEqual(longer.map(lineText), ["appical · 7d opus 10% left"])
})

test("unknown utilization is `ok`, never 100% left, and 75% used or more takes the warning colour", () => {
  const lines = accountUsageLines(
    usage({
      a: { five_hour: reading({ utilization: null, status: "allowed" }) },
      b: { five_hour: reading({ utilization: 0.75 }) },
    }),
    NOW,
  )
  assert.equal(lineText(lines[0]), "a · 5h ok · resets 18:00")
  assert.equal(roleOf(lines[0], "5h ok"), "ok", "under the warning level the reading is green, the word `ok` included")
  assert.equal(lineText(lines[1]), "b · 5h 25% left · resets 18:00")
  assert.equal(lines[1].state, "warning")
  assert.equal(roleOf(lines[1], "5h 25% left"), "effort")
})

test("nothing is drawn for an account the store knows nothing about: an empty store, or an unregistered account whose reset passed", () => {
  assert.deepEqual(accountUsageLines(new Map(), NOW), [])
  assert.deepEqual(
    accountUsageLines(usage({ appical: { five_hour: reading({ resetsAt: NOW - 1 }) } }), NOW),
    [],
  )
})

test("no line runs past the sidebar's width, a long name's detail line included", () => {
  const lines = accountUsageLines(
    usage({
      "a-very-long-account-name-indeed": {
        five_hour: reading(),
        seven_day_overage_included: reading({ status: "rejected", resetsAt: OCT_21 }),
      },
    }),
    NOW,
    24,
  )
  assert.equal(lines.length, 2)
  for (const line of lines) assert.ok(Array.from(lineText(line)).length <= 24, lineText(line))
  // Give up indentation before clipping the detail's level.
  assert.match(lineText(lines[1]), /^ {2}7d extra limited/)
})

// ---------------------------------------------------------------------------
// The login line (h #g301)
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000

function logins(entries: Record<string, { expiresAt: number; warnDays?: number }>): LoginExpiries {
  return new Map(
    Object.entries(entries).map(([account, record]) => [
      account,
      { expiresAt: record.expiresAt, observedAt: NOW, warnDays: record.warnDays ?? 10 },
    ]),
  )
}

test("an account whose login ends inside its window gets a login line under it, the date in the warning colour", () => {
  const ends = new Date(2026, 9, 26, 9, 39).getTime()
  const lines = accountUsageLines(
    usage({ appical: { five_hour: reading({ utilization: 0.3 }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ appical: {} }),
    logins({ appical: { expiresAt: ends } }),
  )
  assert.equal(lines.length, 2)
  assert.equal(lineText(lines[0]), "appical · 5h 70% left · resets 18:00")
  assert.equal(lines[1].window, LOGIN_LINE)
  assert.equal(lines[1].detail, true)
  assert.equal(lines[1].state, "warning")
  // Set in under the level like the weekly line; the year is the part given up.
  assert.equal(lineText(lines[1]), "          login ends by 10-26 09:39")
  assert.ok(lineText(lines[1]).length <= SIDEBAR_ROW_WIDTH)
  assert.equal(roleOf(lines[1], "login ends by "), "muted")
  assert.equal(roleOf(lines[1], "10-26 09:39"), "effort")
})

test("a short name leaves room for the year", () => {
  const ends = new Date(2026, 9, 26, 9, 39).getTime()
  const lines = accountUsageLines(new Map(), NOW, SIDEBAR_ROW_WIDTH, known({ a: {} }), logins({ a: { expiresAt: ends } }))
  assert.equal(lineText(lines[1]), "    login ends by 2026-10-26 09:39")
})

test("a login outside its window, or with the window off, adds nothing", () => {
  const far = NOW + 20 * DAY
  assert.equal(
    accountUsageLines(new Map(), NOW, SIDEBAR_ROW_WIDTH, known({ appical: {} }), logins({ appical: { expiresAt: far } }))
      .length,
    1,
  )
  const near = NOW + 2 * DAY
  assert.equal(
    accountUsageLines(
      new Map(),
      NOW,
      SIDEBAR_ROW_WIDTH,
      known({ appical: {} }),
      logins({ appical: { expiresAt: near, warnDays: 0 } }),
    ).length,
    1,
  )
})

test("a date that has passed says the login may have ended, in the error colour", () => {
  const lines = accountUsageLines(
    new Map(),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ default: { tier: "Max 20x" } }),
    logins({ default: { expiresAt: NOW - DAY } }),
  )
  assert.equal(lineText(lines[0]), "default · Max 20x · no reading yet")
  assert.equal(lines[1].state, "limited")
  assert.equal(lineText(lines[1]).trim(), LOGIN_ENDED_TEXT)
  assert.equal(roleOf(lines[1], LOGIN_ENDED_TEXT), "error")
})

test("the login line goes under an account's last line, and an unlisted account gets none", () => {
  const lines = accountUsageLines(
    usage({
      appical: {
        five_hour: reading({ utilization: 0.3 }),
        seven_day: reading({ utilization: 0.9, resetsAt: OCT_21 }),
      },
      default: { five_hour: reading({ utilization: 0.1 }) },
    }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ appical: {}, default: {} }),
    logins({ appical: { expiresAt: NOW + 5 * DAY }, gone: { expiresAt: NOW + DAY } }),
  )
  assert.deepEqual(
    lines.map((line) => [line.account, line.window]),
    [
      ["appical", "five_hour"],
      ["appical", "seven_day"],
      ["appical", LOGIN_LINE],
      ["default", "five_hour"],
    ],
  )
})

// ---------------------------------------------------------------------------
// Paid extra usage (h #g342)
// ---------------------------------------------------------------------------

/** The reading measured on a Team login on 2026-12-12: EUR 147.29 of EUR 300.00. */
function extraReading(over: Partial<ExtraUsageReading> = {}): ExtraUsageReading {
  return { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR", observedAt: NOW, ...over }
}

test("minor units read as money: the endpoint's own decimals and currency, never a guessed symbol", () => {
  assert.equal(formatMinor(14729, 2, "EUR"), "€147.29")
  assert.equal(formatMinor(30000, 2, "EUR"), "€300")
  assert.equal(formatMinor(4200, 2, "USD"), "$42")
  assert.equal(formatMinor(14729, 2, "CHF"), "147.29 CHF")
  assert.equal(formatMinor(14729, 2), "147.29")
})

test("a window served on extra usage reads `extra usage` in the warning colour, never 0% left", () => {
  const lines = accountUsageLines(
    usage({ appical: { five_hour: reading({ utilization: 1.01, status: EXTRA_USAGE_STATUS }) } }),
    NOW,
  )
  // 39 cells with the word, so a reset today drops it (h #g321).
  assert.equal(lineText(lines[0]), `appical · 5h ${EXTRA_USAGE_LEVEL} · 18:00`)
  assert.equal(lines[0].state, "warning")
  assert.equal(roleOf(lines[0], `5h ${EXTRA_USAGE_LEVEL}`), "effort")
  assert.ok(lineText(lines[0]).length <= SIDEBAR_ROW_WIDTH)
})

test("a week paid from extra usage is listed under the account and mutes five-hour headroom", () => {
  const lines = accountUsageLines(
    usage({
      appical: {
        five_hour: reading({ utilization: 0.1 }),
        seven_day: reading({ utilization: 1, resetsAt: OCT_21, status: EXTRA_USAGE_STATUS }),
      },
    }),
    NOW,
  )
  assert.equal(roleOf(lines[0], "5h 90% left"), "muted")
  assert.match(lineText(lines[1]), /7d extra usage/)
})

test("the extra-usage line goes under the account: amount, limit, and `in use` while it pays", () => {
  const extra = new Map([["appical", extraReading()]])
  const served = accountUsageLines(
    usage({ appical: { five_hour: reading({ utilization: 1.01, status: EXTRA_USAGE_STATUS }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ appical: {} }),
    new Map(),
    undefined,
    new Map(),
    extra,
  )
  assert.deepEqual(served.map((line) => line.window), ["five_hour", EXTRA_USAGE_LINE])
  const line = served[1]
  assert.equal(lineText(line).trim(), "extra €147.29 of €300 · in use")
  assert.equal(line.detail, true)
  assert.equal(line.state, "warning")
  assert.equal(roleOf(line, "€147.29"), "cost")
  assert.equal(roleOf(line, "€300"), "tier")
  assert.equal(roleOf(line, "in use"), "effort")
  assert.equal(roleOf(line, "extra "), "muted")
  assert.ok(lineText(line).length <= SIDEBAR_ROW_WIDTH)

  // With headroom on the plan, the amount alone.
  const idle = accountUsageLines(usage({ appical: { five_hour: reading() } }), NOW, SIDEBAR_ROW_WIDTH, new Map(), new Map(), undefined, new Map(), extra)
  assert.equal(lineText(idle[1]).trim(), "extra €147.29 of €300")
  assert.equal(idle[1].state, "ok")
})

test("extra usage switched off, at its limit, and for an account nothing lists", () => {
  const lines = (reading_: ExtraUsageReading) =>
    accountUsageLines(
      usage({ default: { five_hour: reading() } }),
      NOW,
      SIDEBAR_ROW_WIDTH,
      new Map(),
      new Map(),
      undefined,
      new Map(),
      new Map([["default", reading_], ["gone", extraReading()]]),
    )
  const off = lines(extraReading({ enabled: false, usedMinor: undefined, limitMinor: undefined, currency: undefined }))
  assert.equal(lineText(off[1]).trim(), "extra usage off")
  assert.equal(roleOf(off[1], "extra usage off"), "muted")
  assert.equal(off.length, 2, "an unlisted account gets no line")

  const full = lines(extraReading({ usedMinor: 30000, limitReached: true }))
  assert.equal(lineText(full[1]).trim(), "extra €300 of €300 · limit reached")
  assert.equal(full[1].state, "limited")
  assert.equal(roleOf(full[1], "limit reached"), "error")
})

test("a reading kept through a backoff is muted with the time it was read, giving up the limit before the time (h #g344)", () => {
  const lines = (reading_: ExtraUsageReading, width: number = SIDEBAR_ROW_WIDTH) =>
    accountUsageLines(
      usage({ appical: { five_hour: reading({ utilization: 1.01, status: EXTRA_USAGE_STATUS }) } }),
      NOW,
      width,
      new Map(),
      new Map(),
      undefined,
      new Map(),
      new Map([["appical", reading_]]),
    )
  const readAt = NOW - 50 * 60_000
  const old = extraReading({ observedAt: readAt, freshUntil: NOW - 20 * 60_000 })
  const clock = formatResetClock(readAt, NOW, false)

  const narrow = lines(old)[1]
  assert.equal(lineText(narrow).trim(), `extra €147.29 · as of ${clock}`)
  assert.ok(lineText(narrow).length <= SIDEBAR_ROW_WIDTH, lineText(narrow))
  assert.ok(narrow.segments.every((segment) => segment.role === "muted"), "every piece muted, nothing reads as current")
  assert.equal(narrow.state, "ok", "no `in use` or warning on an old figure")

  assert.equal(lineText(lines(old, 60)[1]).trim(), `extra €147.29 of €300 · as of ${clock}`, "the limit when it fits")
  const off = lines(extraReading({ enabled: false, observedAt: readAt, freshUntil: NOW - 1 }))[1]
  assert.equal(lineText(off).trim(), `extra usage off · as of ${clock}`)

  // Still current: unchanged.
  const current = lines(extraReading({ observedAt: readAt, freshUntil: NOW + 1 }))[1]
  assert.equal(lineText(current).trim(), "extra €147.29 of €300 · in use")
  // Read on another day: the date too.
  const yesterday = NOW - 20 * 60 * 60_000
  assert.match(
    lineText(lines(extraReading({ observedAt: yesterday, freshUntil: yesterday + 1 }))[1]),
    /as of \d\d-\d\d \d\d:\d\d$|as of \d\d:\d\d$/,
  )
})

test("the extra-usage line sits above the login line, and gives up indentation before its amounts", () => {
  const lines = accountUsageLines(
    usage({ "a-very-long-account-name": { five_hour: reading({ status: EXTRA_USAGE_STATUS, utilization: 1.01 }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    new Map(),
    logins({ "a-very-long-account-name": { expiresAt: NOW + 2 * DAY } }),
    undefined,
    new Map(),
    new Map([["a-very-long-account-name", extraReading({ usedMinor: 1234567, limitMinor: 5000000 })]]),
  )
  assert.deepEqual(lines.map((line) => line.window), ["five_hour", EXTRA_USAGE_LINE, LOGIN_LINE])
  assert.equal(lineText(lines[1]).trim(), "extra €12345.67 of €50000 · in use")
  for (const line of lines) assert.ok(lineText(line).length <= SIDEBAR_ROW_WIDTH, lineText(line))
})

test("an API-key account's credit and a claude.ai account's extra usage show side by side", () => {
  const credit: ApiCreditFigure = {
    basis: "balance",
    leftUsd: 95.4679,
    spentUsd: 4.5321,
    calls: 24,
    unpriced: 0,
    since: NOW - DAY,
    until: new Date(2026, 9, 26).getTime(),
    month: { start: Date.UTC(2026, 9, 1), spentUsd: 4.5321, calls: 24, unpriced: 0 },
    grantUsd: 100,
    renewalDay: 26,
    computedAt: NOW,
  }
  const lines = accountUsageLines(
    usage({ appical: { five_hour: reading({ utilization: 1.01, status: EXTRA_USAGE_STATUS }) } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ api: {}, appical: {} }),
    logins({ api: { expiresAt: NOW + 2 * DAY }, appical: { expiresAt: NOW + 2 * DAY } }),
    undefined,
    new Map([["api", credit]]),
    new Map([["appical", extraReading()]]),
  )
  assert.deepEqual(
    lines.map((line) => [line.account, line.window]),
    [
      ["api", API_CREDIT_LINE],
      ["api", LOGIN_LINE],
      ["appical", "five_hour"],
      ["appical", EXTRA_USAGE_LINE],
      ["appical", LOGIN_LINE],
    ],
  )
  assert.equal(lineText(lines[0]), "api · $95.47 of $100 left · 10-26")
  assert.equal(lineText(lines[3]).trim(), "extra €147.29 of €300 · in use")
  for (const line of lines) assert.ok(lineText(line).length <= SIDEBAR_ROW_WIDTH, lineText(line))

  // Each reading belongs to its own account: neither line moves to the other.
  const swapped = accountUsageLines(
    usage({ appical: { five_hour: reading() } }),
    NOW,
    SIDEBAR_ROW_WIDTH,
    known({ api: {}, appical: {} }),
    new Map(),
    undefined,
    new Map([["api", credit]]),
    new Map([["appical", extraReading()]]),
  )
  assert.equal(swapped.filter((line) => line.window === API_CREDIT_LINE && line.account === "api").length, 1)
  assert.equal(swapped.filter((line) => line.window === EXTRA_USAGE_LINE && line.account === "appical").length, 1)
  assert.equal(swapped.some((line) => line.account === "api" && line.window === EXTRA_USAGE_LINE), false)
})
