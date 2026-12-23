/**
 * The source file opencode-quota reads for the plugin's accounts: the
 * document built from the usage record, held to Quota's version 1 rules
 * (restated here from its `parseFile`), and the write and removal in Quota's
 * own folder, which nothing here may create.
 *
 * Every test points the publisher at its own scratch folder, so nothing here
 * can touch the operator's `$XDG_STATE_HOME` even outside `npm test`.
 *
 * Usage: npx tsx --test test/quota-source.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, beforeEach, test } from "node:test"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"

import {
  MAX_USAGE_ACCOUNTS,
  MAX_USAGE_WINDOWS,
  _setAccountUsageStorePathForTests,
  recordRateLimitObservation,
  type AccountUsage,
  type WindowUsage,
} from "../src/account-usage.js"
import {
  QUOTA_PUBLISH_DELAY_MS,
  _flushQuotaSourceForTests,
  _quotaSourcePublishPendingForTests,
  _setQuotaSourcesDirForTests,
  buildQuotaSource,
  configureQuotaSource,
  publishQuotaSource,
  quotaSourcesDir,
  removeQuotaSource,
  resolvePublishToOpencodeQuota,
} from "../src/quota-source.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-quota-source-"))
let caseIndex = 0
let root = ""
let sources = ""

beforeEach(() => {
  root = join(DIR, `case-${caseIndex++}`)
  sources = join(root, "opencode", "opencode-quota", "sources")
  _setQuotaSourcesDirForTests(sources)
})

after(() => {
  _setQuotaSourcesDirForTests(null)
  rmSync(DIR, { recursive: true, force: true })
})

const NOW = Date.UTC(2026, 11, 18, 12, 0, 0)
const MINUTE = 60 * 1000
const HOUR = 60 * MINUTE
const iso = (ms: number) => new Date(ms).toISOString()

function reading(over: Partial<WindowUsage> = {}): WindowUsage {
  return {
    utilization: 0.5,
    resetsAt: NOW + HOUR,
    status: "allowed",
    observedAt: NOW - 10 * MINUTE,
    noted: [],
    ...over,
  }
}

/** A reading with no reset time, the way the store keeps one: no `resetsAt` key at all. */
function untimed(over: Partial<WindowUsage> = {}): WindowUsage {
  const { resetsAt: _resetsAt, ...rest } = reading(over)
  return rest
}

function usageOf(accounts: Record<string, Record<string, WindowUsage>>): AccountUsage {
  return new Map(
    Object.entries(accounts).map(([account, windows]) => [account, new Map(Object.entries(windows))]),
  )
}

// ---------------------------------------------------------------------------
// Quota's version 1 rules, restated from opencode-quota's `parseFile`
// (src/lib/external-sources.ts) and `validateRows` (src/core/validate.ts)
// ---------------------------------------------------------------------------

const SLUG = /^[a-z0-9][a-z0-9_-]{0,47}$/
const ROW_ID = /^[a-z0-9_]{1,48}$/
const PROVIDER_ID = /^[\w.-]{1,128}$/
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const QUOTA_WINDOWS = ["rpm", "hour", "five_hour", "session", "day", "week", "month", "year", "mcp", "code_review"]

function assertLabel(value: unknown, where: string): void {
  assert.equal(typeof value, "string", `${where}: label`)
  const text = (value as string).trim()
  assert.ok(text.length > 0 && Array.from(text).length <= 80, `${where}: label length`)
}

function assertTime(value: unknown, where: string): void {
  assert.ok(typeof value === "string" && ISO_TIME.test(value) && Number.isFinite(Date.parse(value)), `${where}: time`)
}

function assertQuotaAccepts(doc: unknown): void {
  const source = doc as Record<string, unknown>
  assert.equal(source.version, 1)
  assertLabel(source.label, "source")
  assertTime(source.updatedAt, "source updatedAt")
  assert.ok(Array.isArray(source.accounts) && source.accounts.length <= 32, "at most 32 accounts")
  const accountIds = new Set<string>()
  let rowCount = 0
  for (const account of source.accounts as Array<Record<string, unknown>>) {
    const where = `account ${String(account.id)}`
    assert.ok(typeof account.id === "string" && SLUG.test(account.id), `${where}: id`)
    assert.ok(!accountIds.has(account.id as string), `${where}: duplicate`)
    accountIds.add(account.id as string)
    if (account.label !== undefined) assertLabel(account.label, where)
    if (account.opencodeProviderId !== undefined) {
      assert.ok(
        typeof account.opencodeProviderId === "string" && PROVIDER_ID.test(account.opencodeProviderId),
        `${where}: opencodeProviderId`,
      )
    }
    assert.ok(Array.isArray(account.rows), `${where}: rows`)
    const rowIds = new Set<string>()
    for (const row of account.rows as Array<Record<string, unknown>>) {
      rowCount++
      const at = `${where} row ${String(row.id)}`
      assert.ok(typeof row.id === "string" && ROW_ID.test(row.id), `${at}: id`)
      assert.ok(!rowIds.has(row.id as string), `${at}: duplicate`)
      rowIds.add(row.id as string)
      assertLabel(row.label, at)
      assert.notEqual(row.value === undefined, row.percentRemaining === undefined, `${at}: one of value or percentRemaining`)
      if (row.percentRemaining !== undefined) {
        assert.ok(
          typeof row.percentRemaining === "number" &&
            Number.isFinite(row.percentRemaining) &&
            row.percentRemaining >= 0 &&
            row.percentRemaining <= 100,
          `${at}: percentRemaining within 0..100`,
        )
      }
      if (row.window !== undefined) assert.ok(QUOTA_WINDOWS.includes(row.window as string), `${at}: window`)
      for (const field of ["observedAt", "resetsAt", "expiresAt"]) {
        if (row[field] !== undefined) assertTime(row[field], `${at} ${field}`)
      }
    }
  }
  assert.ok(rowCount <= 256, "at most 256 rows")
}

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

test("an account with a five-hour reading is listed with what is left; one with no reading is not", () => {
  const usage = usageOf({
    eng: {
      five_hour: reading({
        utilization: 0.42,
        resetsAt: Date.UTC(2026, 11, 18, 15, 0, 0),
        observedAt: Date.UTC(2026, 11, 18, 11, 50, 0),
      }),
    },
  })
  assert.deepEqual(buildQuotaSource(usage, true, NOW), {
    version: 1,
    label: "Claude Code",
    updatedAt: "2026-12-18T12:00:00.000Z",
    accounts: [
      {
        id: "eng",
        label: "Eng",
        opencodeProviderId: "claude-code-eng",
        rows: [
          {
            id: "five_hour",
            label: "5h",
            window: "five_hour",
            percentRemaining: 58,
            observedAt: "2026-12-18T11:50:00.000Z",
            resetsAt: "2026-12-18T15:00:00.000Z",
          },
        ],
      },
    ],
  })
})

test("a refusal with no number is 0% left until its reset, and gone from the reset on", () => {
  const usage = usageOf({
    work: {
      five_hour: reading({
        utilization: null,
        status: "rejected",
        resetsAt: Date.UTC(2026, 11, 18, 15, 0, 0),
        observedAt: NOW - 5 * MINUTE,
      }),
    },
  })
  const [row] = buildQuotaSource(usage, true, NOW).accounts[0].rows
  assert.equal(row.percentRemaining, 0)
  assert.equal(row.resetsAt, "2026-12-18T15:00:00.000Z")
  assert.equal("expiresAt" in row, false)
  assert.equal(buildQuotaSource(usage, true, Date.UTC(2026, 11, 18, 14, 59, 59)).accounts.length, 1)
  assert.deepEqual(buildQuotaSource(usage, true, Date.UTC(2026, 11, 18, 15, 0, 0)).accounts, [])
})

test("a refusal that carries a number is still 0% left", () => {
  const usage = usageOf({ work: { five_hour: reading({ utilization: 0.3, status: "rejected" }) } })
  assert.equal(buildQuotaSource(usage, true, NOW).accounts[0].rows[0].percentRemaining, 0)
})

test("a refusal with no reset time is labelled Usage limit, has no window kind, and expires 5 hours after its reading", () => {
  const usage = usageOf({
    work: { unknown: untimed({ utilization: null, status: "rejected", observedAt: NOW - HOUR }) },
  })
  assert.deepEqual(buildQuotaSource(usage, true, NOW).accounts[0].rows, [
    {
      id: "unknown",
      label: "Usage limit",
      percentRemaining: 0,
      observedAt: "2026-12-18T11:00:00.000Z",
      expiresAt: "2026-12-18T16:00:00.000Z",
    },
  ])
})

test("a window past its cap is 0% left, never negative", () => {
  const usage = usageOf({ eng: { five_hour: reading({ utilization: 1.2, status: "allowed" }) } })
  assert.equal(buildQuotaSource(usage, true, NOW).accounts[0].rows[0].percentRemaining, 0)
})

test("what is left keeps the store's one decimal", () => {
  const usage = usageOf({ eng: { five_hour: reading({ utilization: 0.723 }) } })
  assert.equal(buildQuotaSource(usage, true, NOW).accounts[0].rows[0].percentRemaining, 27.7)
})

test("a window served on extra usage is 0% left whatever number it carries, or none", () => {
  const usage = usageOf({
    eng: {
      five_hour: reading({ utilization: 1.0, status: "extra_usage" }),
      seven_day: reading({ utilization: 0.4, status: "extra_usage" }),
      overage: reading({ utilization: null, status: "extra_usage" }),
    },
  })
  const rows = buildQuotaSource(usage, true, NOW).accounts[0].rows
  assert.deepEqual(
    rows.map((row) => [row.id, row.percentRemaining]),
    [
      ["five_hour", 0],
      ["seven_day", 0],
      ["overage", 0],
    ],
  )
})

test("Extra weekly has a row only while refused, paid from extra usage, or at 75% used or more", () => {
  const extraWeekly = (over: Partial<WindowUsage>) =>
    ({ seven_day: reading({ utilization: 0.1 }), seven_day_overage_included: reading(over) })
  const usage = usageOf({
    a_low: extraWeekly({ utilization: 0.05 }),
    b_below: extraWeekly({ utilization: 0.749 }),
    c_at: extraWeekly({ utilization: 0.75, status: "allowed_warning" }),
    d_refused: extraWeekly({ utilization: null, status: "rejected" }),
    e_extra: extraWeekly({ utilization: 0.2, status: "extra_usage" }),
    f_unknown: extraWeekly({ utilization: null }),
  })
  assert.deepEqual(
    buildQuotaSource(usage, true, NOW).accounts.map((account) => [
      account.id,
      account.rows.map((row) => [row.id, row.percentRemaining]),
    ]),
    [
      ["a_low", [["seven_day", 90]]],
      ["b_below", [["seven_day", 90]]],
      ["c_at", [["seven_day", 90], ["seven_day_overage_included", 25]]],
      ["d_refused", [["seven_day", 90], ["seven_day_overage_included", 0]]],
      ["e_extra", [["seven_day", 90], ["seven_day_overage_included", 0]]],
      ["f_unknown", [["seven_day", 90]]],
    ],
  )
})

test("the next write after Extra weekly is back below 75% leaves its row out of the file", () => {
  mkdirSync(sources, { recursive: true })
  const file = join(sources, "claude-code.json")
  const rowIds = () => JSON.parse(readFileSync(file, "utf8")).accounts[0].rows.map((row: { id: string }) => row.id)
  const eng = (utilization: number, status = "allowed") =>
    usageOf({ eng: { seven_day: reading({ utilization: 0.1 }), seven_day_overage_included: reading({ utilization, status }) } })
  assert.equal(publishQuotaSource(eng(0.9, "allowed_warning"), true, NOW), true)
  assert.deepEqual(rowIds(), ["seven_day", "seven_day_overage_included"])
  assert.equal(publishQuotaSource(eng(0.3), true, NOW + MINUTE), true)
  assert.deepEqual(rowIds(), ["seven_day"])
})

test("a window with no number gets no row, and an account with only such windows is left out", () => {
  const usage = usageOf({
    eng: {
      five_hour: reading({ utilization: null, status: "allowed" }),
      seven_day: reading({ utilization: 0.2 }),
    },
    idle: {
      five_hour: reading({ utilization: null, status: "allowed" }),
      seven_day: reading({ utilization: null, status: "allowed_warning" }),
    },
  })
  const doc = buildQuotaSource(usage, true, NOW)
  assert.deepEqual(
    doc.accounts.map((account) => [account.id, account.rows.map((row) => row.id)]),
    [["eng", ["seven_day"]]],
  )
})

test("a reading whose reset has passed, or an untimed one older than 5 hours, gets no row", () => {
  const usage = usageOf({
    eng: {
      five_hour: reading({ resetsAt: NOW - 1 }),
      unknown: untimed({ status: "rejected", utilization: null, observedAt: NOW - 5 * HOUR - 1 }),
      seven_day: reading({ resetsAt: NOW + 24 * HOUR }),
    },
    gone: { five_hour: reading({ resetsAt: NOW - HOUR, observedAt: NOW - 3 * HOUR }) },
  })
  const doc = buildQuotaSource(usage, true, NOW)
  assert.deepEqual(
    doc.accounts.map((account) => [account.id, account.rows.map((row) => row.id)]),
    [["eng", ["seven_day"]]],
  )
})

test("each window the CLI names gets its label and Quota window kind; an unlisted one its own name", () => {
  const windows = [
    "some_new_window",
    "unknown",
    "overage",
    "seven_day_overage_included",
    "seven_day_sonnet",
    "seven_day_opus",
    "seven_day",
    "five_hour",
  ]
  // Extra weekly has a row only under pressure, so it is the one at 80% used.
  const usage = usageOf({
    eng: Object.fromEntries(
      windows.map((window) => [
        window,
        reading({ utilization: window === "seven_day_overage_included" ? 0.8 : 0.25 }),
      ]),
    ),
  })
  const rows = buildQuotaSource(usage, true, NOW).accounts[0].rows
  assert.deepEqual(
    rows.map((row) => [row.id, row.label, row.window]),
    [
      ["five_hour", "5h", "five_hour"],
      ["seven_day", "Weekly", "week"],
      ["seven_day_opus", "Opus weekly", "week"],
      ["seven_day_sonnet", "Sonnet weekly", "week"],
      ["seven_day_overage_included", "Extra weekly", "week"],
      ["overage", "Extra", undefined],
      ["unknown", "Usage limit", undefined],
      ["some_new_window", "some new window", undefined],
    ],
  )
  for (const row of rows.filter((row) => row.window === undefined)) {
    assert.equal("window" in row, false, `${row.id} carries no window key`)
  }
})

test("each account names the opencode provider that serves it", () => {
  const usage = usageOf({
    default: { five_hour: reading() },
    eng: { five_hour: reading() },
  })
  const providers = (named: boolean) =>
    buildQuotaSource(usage, named, NOW).accounts.map((account) => [account.id, account.label, account.opencodeProviderId])
  assert.deepEqual(providers(true), [
    ["default", "Default", "claude-code-default"],
    ["eng", "Eng", "claude-code-eng"],
  ])
  assert.deepEqual(providers(false), [
    ["default", "Default", "claude-code"],
    ["eng", "Eng", "claude-code-eng"],
  ])
})

test("an account or window name Quota refuses is skipped, and the rest is still written", () => {
  const usage = usageOf({
    _old: { five_hour: reading() },
    ["a".repeat(60)]: { five_hour: reading() },
    eng: { five_hour: reading(), "five-hour": reading() },
  })
  const doc = buildQuotaSource(usage, true, NOW)
  assert.deepEqual(
    doc.accounts.map((account) => [account.id, account.rows.map((row) => row.id)]),
    [["eng", ["five_hour"]]],
  )
})

test("each row carries its own reading's observation time, and updatedAt is the build time", () => {
  const usage = usageOf({
    eng: {
      five_hour: reading({ observedAt: NOW - 3 * MINUTE }),
      seven_day: reading({ observedAt: NOW - 2 * HOUR, resetsAt: NOW + 48 * HOUR }),
    },
  })
  const doc = buildQuotaSource(usage, true, NOW)
  assert.equal(doc.updatedAt, "2026-12-18T12:00:00.000Z")
  assert.deepEqual(
    doc.accounts[0].rows.map((row) => [row.id, row.observedAt]),
    [
      ["five_hour", "2026-12-18T11:57:00.000Z"],
      ["seven_day", "2026-12-18T10:00:00.000Z"],
    ],
  )
})

test("accounts come out by name and rows in the fixed window order; a rebuild differs only in updatedAt", () => {
  const usage = usageOf({
    zeta: { five_hour: reading() },
    alpha: {
      seven_day: reading(),
      b_custom: reading(),
      five_hour: reading(),
      a_custom: reading(),
      overage: reading(),
    },
    "eng-2": { five_hour: reading() },
    eng: { five_hour: reading() },
  })
  const first = buildQuotaSource(usage, true, NOW)
  assert.deepEqual(
    first.accounts.map((account) => account.id),
    ["alpha", "eng", "eng-2", "zeta"],
  )
  assert.deepEqual(
    first.accounts[0].rows.map((row) => row.id),
    ["five_hour", "seven_day", "overage", "a_custom", "b_custom"],
  )
  const second = buildQuotaSource(usage, true, NOW + MINUTE)
  assert.notEqual(second.updatedAt, first.updatedAt)
  assert.equal(JSON.stringify({ ...second, updatedAt: "" }), JSON.stringify({ ...first, updatedAt: "" }))
})

test("the file holds only the keys the version 1 format defines, at every level", () => {
  const usage = usageOf({
    eng: {
      five_hour: reading({ noted: [50, 75] }),
      unknown: untimed({ status: "rejected", utilization: null, resetsText: "3pm (Europe/Amsterdam)" }),
      some_new_window: reading({ utilization: 0.1 }),
    },
  })
  const doc = JSON.parse(JSON.stringify(buildQuotaSource(usage, true, NOW)))
  const sourceKeys = ["version", "label", "updatedAt", "expiresAt", "accounts"]
  const accountKeys = ["id", "label", "opencodeProviderId", "rows"]
  const rowKeys = ["id", "label", "type", "window", "percentRemaining", "value", "observedAt", "resetsAt", "expiresAt"]
  const extra = (value: Record<string, unknown>, allowed: string[]) =>
    Object.keys(value).filter((key) => !allowed.includes(key))
  assert.deepEqual(extra(doc, sourceKeys), [])
  assert.equal(doc.accounts.length, 1)
  for (const account of doc.accounts) {
    assert.deepEqual(extra(account, accountKeys), [])
    assert.equal(account.rows.length, 3)
    for (const row of account.rows) assert.deepEqual(extra(row, rowKeys), [], `row ${row.id}`)
  }
})

test("a full record builds a document Quota's version 1 rules accept", () => {
  const windows = [
    "five_hour",
    "seven_day",
    "seven_day_opus",
    "seven_day_sonnet",
    "seven_day_overage_included",
    "overage",
    "unknown",
    "some_new_window",
  ]
  const shapes: Array<Partial<WindowUsage>> = [
    { utilization: 0.42, status: "allowed" },
    { utilization: 0.9, status: "allowed_warning" },
    { utilization: null, status: "rejected" },
    { utilization: 1.3, status: "extra_usage" },
    { utilization: 1.2, status: "allowed" },
    { utilization: -0.1, status: "allowed" },
    { utilization: 0.3, status: "rejected" },
    { utilization: 0.723, status: "allowed" },
  ]
  const accounts: Record<string, Record<string, WindowUsage>> = {}
  for (let i = 0; i < 32; i++) {
    accounts[`acct-${i}`] = Object.fromEntries(
      windows.map((window, j) => {
        // Extra weekly has a row only under pressure: refused here, so every account keeps eight rows.
        const shape =
          window === "seven_day_overage_included"
            ? { ...shapes[(i + j) % shapes.length], status: "rejected" }
            : shapes[(i + j) % shapes.length]
        return [window, j % 3 === 0 ? untimed(shape) : reading(shape)]
      }),
    )
  }
  const doc = buildQuotaSource(usageOf(accounts), true, NOW)
  assert.equal(doc.accounts.length, 32)
  assert.equal(doc.accounts.reduce((sum, account) => sum + account.rows.length, 0), 256)
  assertQuotaAccepts(JSON.parse(JSON.stringify(doc)))
})

test("the store's own caps fit inside Quota's whole-file limits of 32 accounts and 256 rows", () => {
  assert.ok(MAX_USAGE_ACCOUNTS <= 32)
  assert.ok(MAX_USAGE_ACCOUNTS * MAX_USAGE_WINDOWS <= 256)
})

// ---------------------------------------------------------------------------
// The file in Quota's folder
// ---------------------------------------------------------------------------

const ENG = () => usageOf({ eng: { five_hour: reading({ utilization: 0.42 }) } })

test("with Quota's folder absent nothing is written and no folder is created", () => {
  assert.equal(publishQuotaSource(ENG(), true, NOW), false)
  assert.equal(existsSync(sources), false)
  assert.equal(existsSync(join(root, "opencode", "opencode-quota")), false)
  assert.equal(existsSync(root), false)
})

test("with Quota's folder present the file is written privately and no temp file is left", () => {
  mkdirSync(sources, { recursive: true })
  assert.equal(publishQuotaSource(ENG(), true, NOW), true)
  assert.deepEqual(readdirSync(sources), ["claude-code.json"])
  const file = join(sources, "claude-code.json")
  const written = JSON.parse(readFileSync(file, "utf8"))
  assert.equal(written.version, 1)
  assert.equal(written.accounts[0].id, "eng")
  assert.equal(written.accounts[0].rows[0].percentRemaining, 58)
  // POSIX modes mean nothing on Windows (see .github/windows-skipped-tests.txt);
  // the write itself runs everywhere.
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600)
})

test("a directory at the file's path is left alone: false, no throw, no temp file", () => {
  mkdirSync(join(sources, "claude-code.json"), { recursive: true })
  assert.equal(publishQuotaSource(ENG(), true, NOW), false)
  assert.deepEqual(readdirSync(sources), ["claude-code.json"])
  assert.equal(statSync(join(sources, "claude-code.json")).isDirectory(), true)
})

test("a failed write returns false without throwing and leaves no temp file", (t) => {
  // A read-only folder refuses the temp file; modes mean nothing on Windows or to root.
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs POSIX modes")
  mkdirSync(sources, { recursive: true })
  chmodSync(sources, 0o500)
  try {
    assert.equal(publishQuotaSource(ENG(), true, NOW), false)
    assert.deepEqual(readdirSync(sources), [])
  } finally {
    chmodSync(sources, 0o700)
  }
})

/** The `claude-code.json` opencode-quota's own docs show, which a person or a script may have written. */
const THEIRS = JSON.stringify({
  version: 1,
  label: "Claude Code",
  updatedAt: iso(NOW),
  accounts: [
    {
      id: "work",
      label: "Work",
      opencodeProviderId: "claude-work",
      rows: [{ id: "session", label: "5 hours", window: "five_hour", percentRemaining: 72 }],
    },
  ],
})

test("a publish never writes over a claude-code.json another publisher wrote, or one that does not parse", () => {
  mkdirSync(sources, { recursive: true })
  const file = join(sources, "claude-code.json")
  for (const theirs of [
    THEIRS,
    JSON.stringify({ version: 1, label: "Claude Code", updatedAt: iso(NOW), accounts: [{ id: "x", rows: [] }] }),
    "not json",
    "null",
    "",
  ]) {
    writeFileSync(file, theirs)
    assert.equal(publishQuotaSource(ENG(), true, NOW), false)
    assert.equal(readFileSync(file, "utf8"), theirs)
    assert.deepEqual(readdirSync(sources), ["claude-code.json"])
  }
})

test("a publish never writes over a symlink at the file's path, nor through it", (t) => {
  if (process.platform === "win32") return t.skip("symlinks need privileges on Windows")
  mkdirSync(sources, { recursive: true })
  const target = join(root, "elsewhere.json")
  writeFileSync(target, JSON.stringify(buildQuotaSource(ENG(), true, NOW)))
  const before = readFileSync(target, "utf8")
  symlinkSync(target, join(sources, "claude-code.json"))
  assert.equal(publishQuotaSource(ENG(), true, NOW + MINUTE), false)
  assert.equal(lstatSync(join(sources, "claude-code.json")).isSymbolicLink(), true)
  assert.equal(readFileSync(target, "utf8"), before)
  assert.equal(removeQuotaSource(), false)
  assert.equal(lstatSync(join(sources, "claude-code.json")).isSymbolicLink(), true)
})

test("a publish replaces its own earlier file, an empty one included", () => {
  mkdirSync(sources, { recursive: true })
  const file = join(sources, "claude-code.json")
  assert.equal(publishQuotaSource(usageOf({}), true, NOW), true)
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).accounts, [])
  assert.equal(publishQuotaSource(ENG(), true, NOW + MINUTE), true)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).accounts[0].id, "eng")
  assert.equal(publishQuotaSource(ENG(), false, NOW + 2 * MINUTE), true)
  assert.equal(JSON.parse(readFileSync(file, "utf8")).updatedAt, iso(NOW + 2 * MINUTE))
})

test("removal deletes a published file, and returns without throwing when there is none", () => {
  mkdirSync(sources, { recursive: true })
  assert.equal(publishQuotaSource(ENG(), true, NOW), true)
  assert.equal(removeQuotaSource(), true)
  assert.equal(existsSync(join(sources, "claude-code.json")), false)
  assert.equal(removeQuotaSource(), true)
  rmSync(root, { recursive: true, force: true })
  assert.equal(removeQuotaSource(), true)
})

test("removal leaves a claude-code.json another publisher wrote", () => {
  mkdirSync(sources, { recursive: true })
  const file = join(sources, "claude-code.json")
  writeFileSync(file, THEIRS)
  assert.equal(removeQuotaSource(), false)
  assert.equal(readFileSync(file, "utf8"), THEIRS)
  writeFileSync(file, "not json")
  assert.equal(removeQuotaSource(), false)
  assert.equal(existsSync(file), true)
})

test("the folder follows Quota's own state path: XDG_STATE_HOME trimmed, or the home directory's", () => {
  _setQuotaSourcesDirForTests(null)
  const saved = process.env.XDG_STATE_HOME
  try {
    const state = join(DIR, "xdg-state")
    process.env.XDG_STATE_HOME = state
    assert.equal(quotaSourcesDir(), join(state, "opencode", "opencode-quota", "sources"))
    process.env.XDG_STATE_HOME = `  ${state}  `
    assert.equal(quotaSourcesDir(), join(state, "opencode", "opencode-quota", "sources"))
    process.env.XDG_STATE_HOME = ""
    assert.equal(quotaSourcesDir(), join(homedir(), ".local", "state", "opencode", "opencode-quota", "sources"))
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME
    else process.env.XDG_STATE_HOME = saved
  }
})

test("publishToOpencodeQuota is on unless it is exactly false", () => {
  assert.equal(resolvePublishToOpencodeQuota(undefined), true)
  assert.equal(resolvePublishToOpencodeQuota(true), true)
  assert.equal(resolvePublishToOpencodeQuota("false"), true)
  assert.equal(resolvePublishToOpencodeQuota(0), true)
  assert.equal(resolvePublishToOpencodeQuota(null), true)
  assert.equal(resolvePublishToOpencodeQuota(false), false)
})

// ---------------------------------------------------------------------------
// Starting and stopping at startup
// ---------------------------------------------------------------------------

/** A scratch usage store and a Quota folder that already exists, as after Quota has run. */
function withStore(fn: (sourceFile: string) => void): void {
  mkdirSync(sources, { recursive: true })
  _setAccountUsageStorePathForTests(join(root, "account-usage.json"))
  try {
    fn(join(sources, "claude-code.json"))
  } finally {
    _setAccountUsageStorePathForTests(null)
  }
}

function recordFiveHour(account: string, utilization: number): void {
  const now = Date.now()
  assert.equal(
    recordRateLimitObservation(account, { window: "five_hour", status: "allowed", utilization, resetsAt: now + HOUR }, now),
    true,
  )
}

/** Each published account as `[id, provider, five-hour percent left]`. */
function publishedAccounts(sourceFile: string): Array<[string, string, number]> {
  const doc = JSON.parse(readFileSync(sourceFile, "utf8")) as {
    accounts: Array<{ id: string; opencodeProviderId: string; rows: Array<{ id: string; percentRemaining: number }> }>
  }
  return doc.accounts.map((account) => [
    account.id,
    account.opencodeProviderId,
    account.rows.find((row) => row.id === "five_hour")!.percentRemaining,
  ])
}

test("starting publishes the readings already held, before any new one is recorded", () => {
  withStore((sourceFile) => {
    recordFiveHour("default", 0.2)
    recordFiveHour("eng", 0.42)
    assert.equal(existsSync(sourceFile), false)

    configureQuotaSource(["default", "eng"], true)
    assert.deepEqual(publishedAccounts(sourceFile), [
      ["default", "claude-code-default", 80],
      ["eng", "claude-code-eng", 58],
    ])
  })
})

test("starting again with the same settings publishes again, as opencode 2's repeated passes do", () => {
  withStore((sourceFile) => {
    recordFiveHour("eng", 0.42)
    configureQuotaSource(["default", "eng"], true)
    rmSync(sourceFile)

    configureQuotaSource(["default", "eng"], true)
    assert.deepEqual(publishedAccounts(sourceFile), [["eng", "claude-code-eng", 58]])
  })
})

test("with publishing on, a reading recorded afterwards rewrites the file a moment later, never inside the store write", () => {
  withStore((sourceFile) => {
    recordFiveHour("eng", 0.42)
    configureQuotaSource(["default", "eng"], true)
    assert.equal(_quotaSourcePublishPendingForTests(), false)

    recordFiveHour("eng", 0.6)
    // The store write returned without touching Quota's file: the stream parser never pays for it.
    assert.deepEqual(publishedAccounts(sourceFile), [["eng", "claude-code-eng", 58]])
    assert.equal(_quotaSourcePublishPendingForTests(), true)
    assert.equal(_flushQuotaSourceForTests(), true)
    assert.deepEqual(publishedAccounts(sourceFile), [["eng", "claude-code-eng", 40]])
    assert.equal(_quotaSourcePublishPendingForTests(), false)
  })
})

test("every store write of one stretch lands in one publish, with the newest readings", () => {
  withStore((sourceFile) => {
    configureQuotaSource(["default", "eng"], true)
    recordFiveHour("eng", 0.1)
    recordFiveHour("default", 0.3)
    recordFiveHour("eng", 0.75)
    assert.equal(existsSync(sourceFile), true)
    assert.deepEqual(JSON.parse(readFileSync(sourceFile, "utf8")).accounts, [])
    assert.equal(_flushQuotaSourceForTests(), true)
    assert.deepEqual(publishedAccounts(sourceFile), [
      ["default", "claude-code-default", 70],
      ["eng", "claude-code-eng", 25],
    ])
    assert.equal(_flushQuotaSourceForTests(), false, "nothing left waiting")
  })
})

test("the waiting publish runs by itself QUOTA_PUBLISH_DELAY_MS after the store write", async () => {
  mkdirSync(sources, { recursive: true })
  _setAccountUsageStorePathForTests(join(root, "account-usage.json"))
  try {
    const sourceFile = join(sources, "claude-code.json")
    configureQuotaSource(["default", "eng"], true)
    recordFiveHour("eng", 0.42)
    assert.deepEqual(JSON.parse(readFileSync(sourceFile, "utf8")).accounts, [])
    await new Promise((resolve) => setTimeout(resolve, QUOTA_PUBLISH_DELAY_MS + 200))
    assert.deepEqual(publishedAccounts(sourceFile), [["eng", "claude-code-eng", 58]])
    assert.equal(_quotaSourcePublishPendingForTests(), false)
  } finally {
    _setAccountUsageStorePathForTests(null)
  }
})

test("with publishing off, the file is removed and no reading writes it again", () => {
  withStore((sourceFile) => {
    recordFiveHour("eng", 0.42)
    configureQuotaSource(["default", "eng"], true)
    assert.equal(existsSync(sourceFile), true)

    configureQuotaSource(["default", "eng"], false)
    assert.equal(existsSync(sourceFile), false)
    recordFiveHour("eng", 0.6)
    assert.equal(_quotaSourcePublishPendingForTests(), false)
    assert.equal(existsSync(sourceFile), false)
  })
})

test("turning publishing off drops a publish that was still waiting", () => {
  withStore((sourceFile) => {
    configureQuotaSource(["default", "eng"], true)
    recordFiveHour("eng", 0.42)
    assert.equal(_quotaSourcePublishPendingForTests(), true)

    configureQuotaSource(["default", "eng"], false)
    assert.equal(_quotaSourcePublishPendingForTests(), false)
    assert.equal(_flushQuotaSourceForTests(), false)
    assert.equal(existsSync(sourceFile), false)
  })
})

test("starting with another publisher's claude-code.json in place leaves it, on and off", () => {
  withStore((sourceFile) => {
    writeFileSync(sourceFile, THEIRS)
    recordFiveHour("eng", 0.42)
    configureQuotaSource(["default", "eng"], true)
    recordFiveHour("eng", 0.6)
    _flushQuotaSourceForTests()
    assert.equal(readFileSync(sourceFile, "utf8"), THEIRS)
    configureQuotaSource(["default", "eng"], false)
    assert.equal(readFileSync(sourceFile, "utf8"), THEIRS)
  })
})

test("on a single-account install the default account is published under the plain claude-code provider", () => {
  withStore((sourceFile) => {
    recordFiveHour("default", 0.2)
    configureQuotaSource(null, true)
    assert.deepEqual(publishedAccounts(sourceFile), [["default", "claude-code", 80]])
  })
})

test("the TUI bundle never reaches the publisher, whose imports log", () => {
  const src = join(import.meta.dirname, "..", "src")
  const reached = new Set<string>()
  const pending = ["tui.ts"]
  const specifiers =
    /^(?:import|export)\s(?!type\s)[^"']*?from\s*["'](\.{1,2}\/[^"']+)\.js["']|^import\s*["'](\.{1,2}\/[^"']+)\.js["']|\bimport\(\s*["'](\.{1,2}\/[^"']+)\.js["']\s*\)/gm
  while (pending.length > 0) {
    const file = pending.pop()!
    if (reached.has(file)) continue
    reached.add(file)
    for (const match of readFileSync(join(src, file), "utf8").matchAll(specifiers)) {
      const specifier = match[1] ?? match[2] ?? match[3]
      pending.push(join(dirname(file), `${specifier}.ts`))
    }
  }
  assert.ok(reached.has("account-usage.ts"), "the walk follows the TUI's own imports")
  assert.equal(reached.has("quota-source.ts"), false)
})
