/**
 * `apiCredits`' server half (`src/api-credit-ledger.ts`, h #g343): the
 * settings and their validation, that nothing they leave out is filled in from
 * a login (h #g358), one operator's settings over their renewal, and the
 * transcript ledger against a fake config dir: a call written as several
 * records, a synthetic zero record, a same-account fork, copies carried between
 * accounts by the real `carryTranscriptToAccount` (in, away and back, moved
 * within one account, forked by Claude Code after the carry, h #g358), calls
 * before the cycle and after a Console balance, an unpriced model, incremental
 * reads after an append (a half-written record included), a truncated and a
 * replaced file, the login guard, the read after a result and the ones while a
 * turn runs, the startup replace, and an install that configured nothing.
 *
 * Usage: npx tsx --test test/api-credit-ledger.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, beforeEach, test } from "node:test"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { randomUUID } from "node:crypto"

import { carryTranscriptToAccount } from "../src/account-transcript.js"
import {
  RESULT_SETTLE_MS,
  _resetApiCreditLedgerForTests,
  _setApiCreditTurnRefreshMs,
  configureApiCreditLedger,
  loginKindOf,
  noteApiCreditCall,
  noteApiCreditLogin,
  noteApiCreditResult,
  refreshApiCredit,
  resolveApiCreditSettings,
  resolveApiCredits,
  snapshotApiCredits,
} from "../src/api-credit-ledger.js"
import { _setApiCreditStorePathForTests, readApiCreditStore, writeApiCreditFigure } from "../src/api-credit.js"
import { recordCarryMark } from "../src/carry-marks.js"
import { interactiveTranscriptPath } from "../src/claude-session-bun.js"
import { apiCallCostUsd } from "../src/models.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-api-credit-ledger-"))
const DAY_MS = 24 * 60 * 60 * 1000
const MODEL = "claude-haiku-4-5-20251001"
let counter = 0
let apiDir = ""
let otherDir = ""
let storeFile = ""

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

beforeEach(() => {
  counter += 1
  _resetApiCreditLedgerForTests()
  apiDir = join(DIR, `api-${counter}`)
  otherDir = join(DIR, `other-${counter}`)
  storeFile = join(DIR, `state-${counter}`, "api-credit.v2.json")
  mkdirSync(join(apiDir, "projects", "-tmp-project"), { recursive: true })
  mkdirSync(join(otherDir, "projects", "-tmp-project"), { recursive: true })
  _setApiCreditStorePathForTests(storeFile)
})

after(() => {
  _resetApiCreditLedgerForTests()
  _setApiCreditStorePathForTests(null)
  rmSync(DIR, { recursive: true, force: true })
})

const usage = (input: number, output = 20) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
})
const costOf = (input: number, output = 20, model = MODEL) => apiCallCostUsd(model, usage(input, output))!

function callLine(id: string, at: number, input: number, opts: { model?: string; output?: number } = {}): string {
  return JSON.stringify({
    type: "assistant",
    uuid: randomUUID(),
    timestamp: new Date(at).toISOString(),
    message: {
      id,
      model: opts.model ?? MODEL,
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      usage: usage(input, opts.output),
    },
  })
}

const userLine = () =>
  JSON.stringify({ type: "user", uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } })

const syntheticLine = (at: number) =>
  JSON.stringify({
    type: "assistant",
    uuid: randomUUID(),
    timestamp: new Date(at).toISOString(),
    message: { id: randomUUID(), model: "<synthetic>", content: [{ type: "text", text: "Login expired" }], usage: usage(0, 0) },
  })

/** A transcript Claude Code would have written: created by its first record, the calls after. */
async function nativeTranscript(dir: string, name: string): Promise<string> {
  const file = join(dir, "projects", "-tmp-project", `${name}.jsonl`)
  writeFileSync(file, `${userLine()}\n`)
  await sleep(25)
  return file
}

function append(file: string, ...lines: string[]): void {
  appendFileSync(file, lines.map((line) => `${line}\n`).join(""))
}

/** Whether this filesystem records when a file was created (the carry rule needs it). */
function recordsBirth(file: string): boolean {
  const stats = statSync(file, { bigint: true })
  return stats.birthtimeNs > 0n && stats.birthtimeNs !== stats.ctimeNs
}

/** Yesterday's day of the month: a cycle that began before anything this test writes. */
const renewalBeforeNow = () => new Date(Date.now() - DAY_MS).getDate()

function configure(setting: Record<string, unknown> = {}, clock?: () => number): void {
  configureApiCreditLedger(
    { accounts: ["api"], apiCredits: { api: { grantUsd: 100, renewalDay: renewalBeforeNow(), ...setting } } },
    {
      configDirFor: (account) => (account === "api" ? apiDir : join(DIR, "nothing", account)),
      ...(clock ? { clock } : {}),
    },
  )
}

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`)

test("settings: unusable values are dropped and reported, never thrown", () => {
  const now = Date.parse("2026-12-12T20:00:00Z")
  const { entries, problems } = resolveApiCreditSettings(
    {
      api: { grantUsd: -5, renewalDay: 32, consoleBalanceUsd: 98.04, consoleBalanceAt: "2026-12-12T10:00:00Z", grant: 1 },
      Work: true,
      off: false,
      nobody: { grantUsd: 100 },
      half: { consoleBalanceUsd: 5 },
      future: { consoleBalanceUsd: 5, consoleBalanceAt: now + 60 * 60 * 1000 },
      bad: "yes",
    },
    ["default", "api", "work", "half", "future", "bad", "off"],
    now,
  )
  assert.deepEqual(entries.get("api"), {
    calibration: { balanceUsd: 98.04, at: Date.parse("2026-12-12T10:00:00Z") },
  })
  assert.deepEqual(entries.get("work"), {})
  assert.deepEqual(entries.get("half"), {})
  assert.deepEqual(entries.get("future"), {})
  assert.equal(entries.has("off"), false)
  assert.equal(entries.has("nobody"), false)
  assert.deepEqual(
    problems.map((problem) => `${problem.account}.${problem.field}:${problem.reason}`).sort(),
    [
      "api.grant:unknown-field",
      "api.grantUsd:not-a-positive-amount",
      "api.renewalDay:not-a-day-of-the-month",
      "bad.apiCredits:not-an-object",
      "future.consoleBalanceAt:in-the-future",
      "half.consoleBalanceAt:needs-both",
      "nobody.apiCredits:unknown-account",
    ],
  )
  assert.deepEqual(resolveApiCreditSettings("all of them", ["default"]).problems, [
    { account: "all", field: "apiCredits", reason: "not-an-object" },
  ])
  assert.equal(resolveApiCreditSettings(undefined, ["default"]).entries.size, 0)
})

test("plans carry what the operator set and nothing else (h #g358)", () => {
  const configDirFor = (account: string) => `/config/${account}`
  const plansOf = (apiCredits: unknown, accounts: string[] | undefined = ["appical", "api"]) =>
    resolveApiCredits({ accounts, apiCredits }, { configDirFor }).plans
  for (const nothing of [true, {}]) assert.deepEqual(plansOf({ api: nothing }), [{ account: "api", configDir: "/config/api" }])
  assert.deepEqual(plansOf({ api: { grantUsd: 200 } }), [{ account: "api", configDir: "/config/api", grantUsd: 200 }])
  assert.deepEqual(plansOf({ api: { renewalDay: 3 } }), [{ account: "api", configDir: "/config/api", renewalDay: 3 }])
  assert.equal(resolveApiCredits({ apiCredits: { default: true } }, { configDirFor }).plans[0].account, "default")
})

test("a config that relied on the prefill gets the spent line, whatever a login's file says (h #g358)", async () => {
  // The one Max 5x login the prefill used to read a grant and a day off.
  const login = {
    oauthAccount: {
      organizationType: "claude_max",
      organizationRateLimitTier: "default_claude_max_5x",
      subscriptionCreatedAt: "2026-04-26T18:03:18.057023Z",
    },
  }
  for (const dir of [apiDir, otherDir]) writeFileSync(join(dir, ".claude.json"), JSON.stringify(login))
  const file = await nativeTranscript(apiDir, "nothing-set")
  append(file, callLine("msg_1", Date.now(), 1000), callLine("msg_2", Date.now(), 2000))
  for (const nothing of [true, {}]) {
    _resetApiCreditLedgerForTests()
    configureApiCreditLedger(
      { accounts: ["api", "max"], apiCredits: { api: nothing } },
      { configDirFor: (account) => (account === "api" ? apiDir : otherDir) },
    )
    const figure = await refreshApiCredit("api")
    assert.ok(figure)
    assert.equal(figure.basis, "spent")
    assert.equal(figure.calls, 2)
    close(figure.spentUsd, costOf(1000) + costOf(2000))
    assert.equal("leftUsd" in figure || "grantUsd" in figure || "renewalDay" in figure, false)
    const [account] = snapshotApiCredits().accounts
    assert.equal(account.refused, undefined)
    assert.deepEqual(snapshotApiCredits().problems, [])
  }
})

test("a balance, a grant and a day set by the operator: counted down, then unconfirmed from the renewal (h #g358)", async () => {
  const read = Date.parse("2026-12-23T03:41:02+01:00")
  const renewal = new Date(2027, 0, 3).getTime()
  const hour = 60 * 60 * 1000
  const file = await nativeTranscript(apiDir, "december")
  // The clock is the test's, so the file's birth must not judge these.
  await recordCarryMark(file, 1)
  let now = read + 10 * hour
  const writtenAt = (at: number, id: string, input: number) => {
    append(file, callLine(id, at, input))
    utimesSync(file, at / 1000, at / 1000)
  }
  writtenAt(read - hour, "msg_before", 9_000)
  writtenAt(read + hour, "msg_after", 1_000)
  configure(
    { grantUsd: 100, renewalDay: 3, consoleBalanceUsd: 72.36, consoleBalanceAt: "2026-12-23T03:41:02+01:00" },
    () => now,
  )
  const before = await refreshApiCredit("api")
  assert.deepEqual([before?.basis, before?.calls, before?.until], ["balance", 1, renewal])
  close(before!.leftUsd!, 72.36 - costOf(1000))
  close(before!.month.spentUsd, costOf(9000) + costOf(1000))

  now = renewal + 2 * hour
  writtenAt(renewal + hour, "msg_renewed", 3_000)
  const after = await refreshApiCredit("api")
  assert.deepEqual([after?.basis, after?.calls, after?.since], ["grant", 1, renewal])
  close(after!.leftUsd!, 100 - costOf(3000))
  assert.deepEqual(readApiCreditStore().figures.get("api"), after)
})

test("an apiKeySource reads as a key unless it is oauth or none", () => {
  assert.equal(loginKindOf("/login managed key"), "api-key")
  assert.equal(loginKindOf("ANTHROPIC_API_KEY"), "api-key")
  assert.equal(loginKindOf("a-source-a-later-cli-adds"), "api-key")
  assert.equal(loginKindOf("oauth"), "subscription")
  assert.equal(loginKindOf("none"), "none")
  assert.equal(loginKindOf(undefined), undefined)
})

test("a call written as several records counts once, and a synthetic zero record is no call", async () => {
  const file = await nativeTranscript(apiDir, "session-a")
  const now = Date.now()
  append(file, callLine("msg_a", now, 1000), callLine("msg_a", now + 1, 1000), callLine("msg_a", now + 2, 1000))
  append(file, syntheticLine(now + 3), callLine("msg_b", now + 4, 2000, { output: 50 }), userLine())
  configure()
  const figure = await refreshApiCredit("api")
  assert.ok(figure)
  assert.equal(figure.calls, 2)
  close(figure.spentUsd, costOf(1000) + costOf(2000, 50))
  assert.equal(figure.basis, "grant")
  close(figure.leftUsd!, 100 - figure.spentUsd)
  assert.equal(figure.unpriced, 0)
  assert.deepEqual(readApiCreditStore().figures.get("api"), figure)
})

test("a same-account fork that copies its parent's calls counts them once", async () => {
  const parent = await nativeTranscript(apiDir, "parent")
  append(parent, callLine("msg_a", Date.now(), 1000), callLine("msg_b", Date.now(), 1000))
  const fork = await nativeTranscript(apiDir, "fork")
  // The fork's copies carry new times, past its own birth: only the ids stop them.
  append(fork, callLine("msg_a", Date.now(), 1000), callLine("msg_b", Date.now(), 1000), callLine("msg_c", Date.now(), 3000))
  configure()
  const figure = await refreshApiCredit("api")
  assert.equal(figure?.calls, 3)
  close(figure!.spentUsd, costOf(1000) * 2 + costOf(3000))
})

/** Where Claude Code files a session of `cwd` in a config dir. */
const transcriptOf = (dir: string, sessionId: string, cwd = DIR) => interactiveTranscriptPath({ configDir: dir, cwd, sessionId })

/** A session Claude Code started in a config dir, with the calls made there. */
async function session(dir: string, sessionId: string, ids: string[], cwd = DIR): Promise<string> {
  const file = transcriptOf(dir, sessionId, cwd)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${userLine()}\n`)
  await sleep(25)
  for (const id of ids) append(file, callLine(id, Date.now(), 1000))
  await sleep(25)
  return file
}

/** The plugin's own carry, then the calls made on the copy. */
async function carry(to: string, sessionId: string, ids: string[], opts: { cwd?: string; from?: string } = {}) {
  const carried = await carryTranscriptToAccount({
    sessionId,
    cwd: opts.cwd ?? DIR,
    targetConfigDir: to,
    accountConfigDirs: [apiDir, otherDir],
    ...(opts.from ? { sourceCwds: [opts.from] } : {}),
  })
  assert.ok(carried.kind === "carried")
  // What opencode's Bun does to a copy over 128 KiB: a clone keeps the
  // source's birth time. On APFS an older mtime takes the birth back with it;
  // elsewhere the copy stays born when it was made, and counts the same.
  utimesSync(carried.to, 1_000_000_000, 1_000_000_000)
  await sleep(25)
  for (const id of ids) append(carried.to, callLine(id, Date.now(), 1000))
  return carried
}

async function countedIn(dir: string): Promise<number | undefined> {
  // A fresh ledger, as after a restart or in another opencode process: what a
  // copy brought is known from disk alone.
  _resetApiCreditLedgerForTests()
  configureApiCreditLedger(
    { accounts: ["api"], apiCredits: { api: { grantUsd: 100, renewalDay: renewalBeforeNow() } } },
    { configDirFor: () => dir },
  )
  return (await refreshApiCredit("api"))?.calls
}

test("a conversation carried in from another account counts only what ran here, whatever its birth time says", async () => {
  await session(otherDir, "carried", ["msg_other_1", "msg_other_2"])
  const copy = await carry(apiDir, "carried", ["msg_here"])
  configure()
  const figure = await refreshApiCredit("api")
  assert.equal(figure?.calls, 1)
  close(figure!.spentUsd, costOf(1000))
  // Later calls on the copy, and the other account's own count, are untouched.
  append(copy.to, callLine("msg_here_2", Date.now(), 1000))
  assert.equal((await refreshApiCredit("api"))?.calls, 2)
  assert.equal(await countedIn(apiDir), 2)
  assert.equal(await countedIn(otherDir), 2)
})

test("a carry mark later than the file's birth is what decides", async () => {
  const file = await nativeTranscript(apiDir, "marked")
  append(file, callLine("msg_brought", Date.now(), 5000))
  await recordCarryMark(file, Date.now())
  await sleep(25)
  append(file, callLine("msg_here", Date.now(), 1000))
  configure()
  const figure = await refreshApiCredit("api")
  assert.equal(figure?.calls, 1)
  close(figure!.spentUsd, costOf(1000))
})

test("a conversation carried away and back counts this account's calls once, before and after", async () => {
  await session(apiDir, "roaming", ["msg_api_1", "msg_api_2"])
  await carry(otherDir, "roaming", ["msg_other"])
  const home = await carry(apiDir, "roaming", ["msg_api_3"])
  // The older file is still here, so the copy that came back took a fresh id.
  assert.equal(home.renamed, true)
  assert.equal(await countedIn(apiDir), 3)
  assert.equal(await countedIn(otherDir), 1)
  // And away and back once more, from the copy.
  await carry(otherDir, home.sessionId, ["msg_other_2"])
  await carry(apiDir, home.sessionId, ["msg_api_4"])
  assert.equal(await countedIn(apiDir), 4)
  assert.equal(await countedIn(otherDir), 2)
})

test("a session moved to another directory within one account keeps every call, once", async () => {
  const [before, after] = [join(DIR, `before-${counter}`), join(DIR, `after-${counter}`)]
  mkdirSync(before)
  mkdirSync(after)
  await session(apiDir, "moved", ["msg_1", "msg_2"], before)
  await carry(apiDir, "moved", ["msg_3"], { cwd: after, from: before })
  assert.equal(await countedIn(apiDir), 3)

  // The same move of a conversation that came from another account: its calls
  // stay out of the second copy too, and the ones made here stay in, even once
  // the first copy is gone.
  await session(otherDir, "both", ["msg_other_1", "msg_other_2"], before)
  const first = await carry(apiDir, "both", ["msg_4"], { cwd: before })
  await carry(apiDir, "both", ["msg_5"], { cwd: after, from: before })
  assert.equal(await countedIn(apiDir), 5)
  rmSync(first.to)
  assert.equal(await countedIn(apiDir), 5)
})

test("a fork Claude Code makes of a carried conversation does not bring the other account's calls back", async () => {
  await session(otherDir, "forked", ["msg_other"])
  const copy = await carry(apiDir, "forked", ["msg_here"])
  await sleep(25)
  // `--fork-session` writes a new file with the copied records' own times
  // (read off 2.1.356's transcripts), and no carry, so no mark.
  const fork = transcriptOf(apiDir, "the-fork")
  writeFileSync(fork, readFileSync(copy.to, "utf8"))
  await sleep(25)
  append(fork, callLine("msg_fork", Date.now(), 1000))
  // A filesystem with no birth time cannot tell, and counts them.
  assert.equal(await countedIn(apiDir), recordsBirth(fork) ? 2 : 3)
})

test("reads are incremental: an append is counted once, a half-written record once it is complete", async () => {
  const file = await nativeTranscript(apiDir, "growing")
  append(file, callLine("msg_1", Date.now(), 1000))
  configure()
  assert.equal((await refreshApiCredit("api"))?.calls, 1)
  assert.equal((await refreshApiCredit("api"))?.calls, 1)
  append(file, callLine("msg_2", Date.now(), 1000))
  assert.equal((await refreshApiCredit("api"))?.calls, 2)
  const line = callLine("msg_3", Date.now(), 1000)
  appendFileSync(file, line.slice(0, 40))
  assert.equal((await refreshApiCredit("api"))?.calls, 2)
  appendFileSync(file, `${line.slice(40)}\n`)
  const figure = await refreshApiCredit("api")
  assert.equal(figure?.calls, 3)
  close(figure!.spentUsd, costOf(1000) * 3)
})

test("a truncated file and a replaced file are read again from the start, nothing counted twice", async () => {
  const file = await nativeTranscript(apiDir, "rewritten")
  append(file, callLine("msg_1", Date.now(), 1000), callLine("msg_2", Date.now(), 1000))
  configure()
  assert.equal((await refreshApiCredit("api"))?.calls, 2)
  truncateSync(file, 0)
  append(file, userLine(), callLine("msg_3", Date.now(), 1000))
  assert.equal((await refreshApiCredit("api"))?.calls, 3)
  const replacement = join(apiDir, "replacement.tmp")
  writeFileSync(replacement, `${userLine()}\n`)
  await sleep(25)
  append(replacement, callLine("msg_3", Date.now(), 1000), callLine("msg_4", Date.now(), 1000))
  renameSync(replacement, file)
  const figure = await refreshApiCredit("api")
  assert.equal(figure?.calls, 4)
  close(figure!.spentUsd, costOf(1000) * 4)
})

test("calls before the cycle do not count, a Console balance is counted down, and an unknown model is unpriced", async () => {
  const today = new Date()
  const cycleStart = new Date(today.getFullYear(), today.getMonth() + 2, 1).getTime()
  const hour = 60 * 60 * 1000
  const file = await nativeTranscript(apiDir, "cycle")
  append(
    file,
    callLine("msg_before", Date.now() + DAY_MS, 9000),
    callLine("msg_in_1", cycleStart + hour, 1000),
    callLine("msg_in_2", cycleStart + 3 * hour, 2000),
    callLine("msg_in_3", cycleStart + 4 * hour, 1000, { model: "claude-not-a-model-9" }),
  )
  // The clock is moved two months on, so the file must look written then too:
  // a transcript not written since its cycle began is not read at all.
  const written = (cycleStart + 4 * hour) / 1000
  utimesSync(file, written, written)
  configure(
    { renewalDay: 1, consoleBalanceUsd: 50, consoleBalanceAt: new Date(cycleStart + 2 * hour).toISOString() },
    () => cycleStart + 5 * hour,
  )
  const figure = await refreshApiCredit("api")
  assert.ok(figure)
  assert.equal(figure.since, cycleStart + 2 * hour)
  assert.equal(figure.calls, 2)
  assert.equal(figure.unpriced, 1)
  close(figure.spentUsd, costOf(2000))
  close(figure.leftUsd!, 50 - costOf(2000))

  _resetApiCreditLedgerForTests()
  configure({ renewalDay: 1 }, () => cycleStart + 5 * hour)
  const granted = await refreshApiCredit("api")
  assert.deepEqual([granted?.since, granted?.calls, granted?.unpriced], [cycleStart, 3, 1])
  close(granted!.leftUsd!, 100 - costOf(1000) - costOf(2000))
})

test("a claude.ai login turns the line off and an API key turns it back on", async () => {
  const file = await nativeTranscript(apiDir, "login")
  append(file, callLine("msg_1", Date.now(), 1000))
  configure()
  assert.equal((await refreshApiCredit("api"))?.calls, 1)
  noteApiCreditLogin("api", "oauth")
  assert.equal(readApiCreditStore().figures.has("api"), false)
  assert.equal(snapshotApiCredits().accounts[0].refused, "not-an-api-key")
  assert.equal(await refreshApiCredit("api"), undefined)
  noteApiCreditLogin("api", "/login managed key")
  assert.equal(snapshotApiCredits().accounts[0].refused, undefined)
  assert.equal((await refreshApiCredit("api"))?.calls, 1)
  assert.ok(readApiCreditStore().figures.has("api"))
  // A restart remembers the verdict: a subscription login stays off.
  noteApiCreditLogin("api", "oauth")
  _resetApiCreditLedgerForTests()
  configure()
  assert.equal(snapshotApiCredits().accounts[0].refused, "not-an-api-key")
})

test("a result schedules a read once the turn has settled", async () => {
  const file = await nativeTranscript(apiDir, "settle")
  append(file, callLine("msg_1", Date.now(), 1000))
  configure()
  await refreshApiCredit("api")
  append(file, callLine("msg_2", Date.now(), 1000))
  noteApiCreditResult("api")
  noteApiCreditResult("api")
  const started = Date.now()
  while (readApiCreditStore().figures.get("api")?.calls !== 2) {
    assert.ok(Date.now() - started < 60_000, "the scheduled read never ran")
    await sleep(50)
  }
  assert.ok(Date.now() - started >= RESULT_SETTLE_MS - 50)
})

test("a running turn's calls are read while it runs, at the turn's own pace, and its result reads sooner", async () => {
  const file = await nativeTranscript(apiDir, "long-turn")
  append(file, callLine("msg_1", Date.now(), 1000))
  configure()
  await refreshApiCredit("api")
  const counted = () => readApiCreditStore().figures.get("api")?.calls
  const reaches = async (calls: number) => {
    const started = Date.now()
    while (counted() !== calls) {
      assert.ok(Date.now() - started < 60_000, `the read of ${calls} calls never ran`)
      await sleep(50)
    }
  }
  // Read a moment ago: the next call waits its turn, the result does not.
  append(file, callLine("msg_2", Date.now(), 1000))
  for (let i = 0; i < 100; i += 1) noteApiCreditCall("api")
  await sleep(RESULT_SETTLE_MS + 500)
  assert.equal(counted(), 1)
  noteApiCreditResult("api")
  await reaches(2)
  // Past the pace: a call alone is enough, with no result in sight.
  _setApiCreditTurnRefreshMs(0)
  append(file, callLine("msg_3", Date.now(), 1000))
  noteApiCreditCall("api")
  await reaches(3)
  // A claude.ai login has no line, so its calls read nothing.
  noteApiCreditLogin("api", "oauth")
  noteApiCreditCall("api")
  await sleep(RESULT_SETTLE_MS + 500)
  assert.equal(counted(), undefined)
})

test("startup drops a figure for an account no longer configured", async () => {
  writeApiCreditFigure("old", {
    basis: "spent",
    spentUsd: 99,
    calls: 1,
    unpriced: 0,
    since: 1,
    until: 2,
    month: { start: 1, spentUsd: 99, calls: 1, unpriced: 0 },
    computedAt: 1,
  })
  assert.equal(readApiCreditStore().figures.has("old"), true)
  configure()
  assert.equal(readApiCreditStore().figures.has("old"), false)
  assert.equal(snapshotApiCredits().configured, true)
})

test("an install that configured nothing writes nothing and schedules nothing", async () => {
  configureApiCreditLedger({ accounts: ["api"] })
  noteApiCreditResult("api")
  noteApiCreditCall("api")
  noteApiCreditLogin("api", "oauth")
  noteApiCreditResult("default")
  assert.equal(await refreshApiCredit("api"), undefined)
  assert.equal(existsSync(storeFile), false)
  assert.deepEqual(snapshotApiCredits(), { configured: false, accounts: [], problems: [] })
})
