/**
 * `apiCredits` as a turn sees it (h #g343): a fake `claude` behind the
 * account wrapper writes each turn's API call into its transcript under the
 * account's own `CLAUDE_CONFIG_DIR`, the way Claude Code does, and reports its
 * `apiKeySource` on `system`/`init`. The assertions are on the store a real
 * `doStream` leaves behind: the figure follows each turn, and a turn that is
 * still running (h #g358), a claude.ai login takes the line away, and an
 * install that configured nothing writes nothing.
 *
 * The ledger itself is in `test/api-credit-ledger.test.ts`.
 *
 * Usage: npx tsx --test test/api-credit-stream.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, test } from "node:test"
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureAccountRuntime } from "../src/accounts.js"
import { _resetAccountLimitMemory, _resetAccountOverrides } from "../src/account-failover.js"
import { _setAccountUsageStorePathForTests } from "../src/account-usage.js"
import {
  _resetApiCreditLedgerForTests,
  _setApiCreditTurnRefreshMs,
  configureApiCreditLedger,
  refreshApiCredit,
  snapshotApiCredits,
} from "../src/api-credit-ledger.js"
import { _setApiCreditStorePathForTests, readApiCreditStore } from "../src/api-credit.js"
import { _resetRateLimitReports, _resetSystemInitReports } from "../src/cli-events.js"
import { createClaudeCode } from "../src/index.js"
import { apiCallCostUsd } from "../src/models.js"
import { setOpencodeClient } from "../src/runtime-status.js"
import { killAllActiveProcesses } from "../src/session-manager.js"

// Account runtimes and config dirs live under HOME; keep them out of the operator's.
const HOME = mkdtempSync(join(tmpdir(), "opencode-api-credit-home-"))
const originalHome = process.env.HOME
const originalCache = process.env.XDG_CACHE_HOME
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.HOME = HOME
process.env.XDG_CACHE_HOME = join(HOME, "cache")
delete process.env.CLAUDE_CONFIG_DIR

after(() => {
  killAllActiveProcesses()
  _resetApiCreditLedgerForTests()
  _setApiCreditStorePathForTests(null)
  _setAccountUsageStorePathForTests(null)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalCache
  if (originalConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  rmSync(HOME, { recursive: true, force: true })
})

const DAY_MS = 24 * 60 * 60 * 1000
const CALL_USAGE = { input_tokens: 1200, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const CALL_MODEL = "claude-haiku-4-5-20251001"

/**
 * A fake `claude` that answers every stdin message: it appends the turn's API
 * call (two records, as one call with two content blocks is written) to a
 * transcript it created at start, under its own `CLAUDE_CONFIG_DIR`, and
 * reports the `apiKeySource` in the plan file on its init frame. With `hold`
 * in the plan it reports the call and then waits for the plan to drop it, as a
 * long turn does between its calls and its `result`.
 */
function createFakeCli() {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-api-credit-cli-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const planFile = join(cwd, "plan.json")
  const source = `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const readline = require("node:readline")
const { randomUUID } = require("node:crypto")
if (process.argv.includes("--version")) {
  process.stdout.write("2.1.322\\n")
  process.exit(0)
}
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "-tmp-project")
fs.mkdirSync(dir, { recursive: true })
const session = randomUUID()
const transcript = path.join(dir, session + ".jsonl")
fs.writeFileSync(transcript, JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } }) + "\\n")
let turn = 0
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (line.includes('"control_request"') || line.includes('"control_response"')) return
  turn += 1
  const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, "utf8"))
  setTimeout(() => {
    const id = "msg_" + session + "_" + turn
    for (const block of ["thinking", "text"]) {
      fs.appendFileSync(transcript, JSON.stringify({
        type: "assistant",
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        message: { id, model: ${JSON.stringify(CALL_MODEL)}, role: "assistant", content: [{ type: block }], usage: ${JSON.stringify(CALL_USAGE)} },
      }) + "\\n")
    }
    const out = [
      { type: "system", subtype: "init", session_id: session, tools: [], apiKeySource: plan.apiKeySource },
      { type: "assistant", session_id: session, uuid: randomUUID(), message: { id, model: ${JSON.stringify(CALL_MODEL)}, role: "assistant", content: [], usage: ${JSON.stringify(CALL_USAGE)} } },
      { type: "stream_event", session_id: session, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answered" } } },
      { type: "stream_event", session_id: session, event: { type: "message_delta", delta: { stop_reason: "end_turn" } } },
      { type: "result", subtype: "success", session_id: session, is_error: false, result: "answered", duration_ms: 10, num_turns: 1, result_index: 0, usage: { input_tokens: 1, output_tokens: 1 } },
    ]
    const write = (frames) => { for (const frame of frames) process.stdout.write(JSON.stringify(frame) + "\\n") }
    if (!plan.hold) return write(out)
    write(out.slice(0, 2))
    const held = setInterval(() => {
      if (JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, "utf8")).hold) return
      clearInterval(held)
      write(out.slice(2))
    }, 25)
  }, 30)
})
`
  writeFileSync(cliPath, source)
  chmodSync(cliPath, 0o755)
  return {
    cliPath,
    cwd,
    plan(next: { apiKeySource: string; hold?: boolean }) {
      writeFileSync(planFile, JSON.stringify(next))
    },
  }
}

const MODEL_ID = "claude-test-api-credit@api"

async function buildModel(fake: ReturnType<typeof createFakeCli>) {
  const runtime = await ensureAccountRuntime("api", fake.cliPath)
  return createClaudeCode({
    cliPath: runtime.cliPath,
    baseCliPath: fake.cliPath,
    configDir: runtime.configDir,
    account: "api",
    failoverAccounts: ["default", "api"],
    cwd: fake.cwd,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
  }).languageModel(MODEL_ID)
}

async function drain(response: any): Promise<any[]> {
  const parts: any[] = []
  for await (const part of response.stream) parts.push(part)
  return parts
}

/** A request with no tools is a title request (h #g36), answered by a stub. */
const TOOLS = [
  { type: "function", name: "read", description: "Read a file", inputSchema: { type: "object", properties: {} } },
]
const first = [{ role: "user", content: [{ type: "text", text: "first" }] }]
const second = [
  ...first,
  { role: "assistant", content: [{ type: "text", text: "answered" }] },
  { role: "user", content: [{ type: "text", text: "second" }] },
]
const third = [
  ...second,
  { role: "assistant", content: [{ type: "text", text: "answered" }] },
  { role: "user", content: [{ type: "text", text: "third" }] },
]

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Wait for the scheduled read (a second after the result) to reach the store. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
  const started = Date.now()
  while (!check()) {
    assert.ok(Date.now() - started < 60_000, `never: ${what}`)
    await sleep(50)
  }
}

async function withFake(run: (fake: ReturnType<typeof createFakeCli>, storeFile: string) => Promise<void>) {
  _resetAccountOverrides()
  _resetAccountLimitMemory()
  _resetRateLimitReports()
  _resetSystemInitReports()
  _resetApiCreditLedgerForTests()
  setOpencodeClient({ tool: { list: async () => ({ data: [] }) } })
  const fake = createFakeCli()
  const storeFile = join(fake.cwd, "state", "api-credit.v2.json")
  _setApiCreditStorePathForTests(storeFile)
  _setAccountUsageStorePathForTests(join(fake.cwd, "state", "account-usage.json"))
  try {
    await run(fake, storeFile)
  } finally {
    killAllActiveProcesses()
    _resetApiCreditLedgerForTests()
    _resetAccountOverrides()
    _resetAccountLimitMemory()
    rmSync(fake.cwd, { recursive: true, force: true })
  }
}

test("each turn's call reaches the figure, and a claude.ai login takes the line away", async () => {
  await withFake(async (fake) => {
    fake.plan({ apiKeySource: "/login managed key" })
    configureApiCreditLedger({
      accounts: ["api"],
      apiCredits: { api: { grantUsd: 100, renewalDay: new Date(Date.now() - DAY_MS).getDate() } },
    })
    const model = await buildModel(fake)
    const cost = apiCallCostUsd(CALL_MODEL, CALL_USAGE)!

    await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))
    await waitFor(() => readApiCreditStore().figures.get("api")?.calls === 1, "the first call counted")
    await drain(await model.doStream({ prompt: second, tools: TOOLS } as any))
    await waitFor(() => readApiCreditStore().figures.get("api")?.calls === 2, "the second call counted")
    const figure = readApiCreditStore().figures.get("api")!
    assert.ok(Math.abs(figure.spentUsd - 2 * cost) < 1e-9)
    assert.ok(Math.abs(figure.leftUsd! - (100 - 2 * cost)) < 1e-9)

    fake.plan({ apiKeySource: "oauth" })
    await drain(await model.doStream({ prompt: third, tools: TOOLS } as any))
    assert.equal(readApiCreditStore().figures.has("api"), false)
    assert.equal(snapshotApiCredits().accounts[0].refused, "not-an-api-key")
    await sleep(1500)
    assert.equal(readApiCreditStore().figures.has("api"), false, "a scheduled read must not bring it back")
  })
})

test("a call reaches the figure while its turn is still running (h #g358)", async () => {
  await withFake(async (fake) => {
    fake.plan({ apiKeySource: "/login managed key" })
    configureApiCreditLedger({
      accounts: ["api"],
      apiCredits: { api: { grantUsd: 100, renewalDay: new Date(Date.now() - DAY_MS).getDate() } },
    })
    _setApiCreditTurnRefreshMs(0)
    // The account's directory outlives a test, so count from what is there.
    const before = (await refreshApiCredit("api"))!.calls
    const model = await buildModel(fake)
    // A turn first: its init says how the account logs in, which reads once by
    // itself, and its result reads too. After it only a call can.
    await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))
    await waitFor(() => readApiCreditStore().figures.get("api")?.calls === before + 1, "the first turn's call counted")
    fake.plan({ apiKeySource: "/login managed key", hold: true })
    let finished = false
    const turn = drain(await model.doStream({ prompt: second, tools: TOOLS } as any)).then((parts) => {
      finished = true
      return parts
    })
    await waitFor(() => readApiCreditStore().figures.get("api")?.calls === before + 2, "the running turn's call counted")
    assert.equal(finished, false, "the figure must not wait for the result")
    fake.plan({ apiKeySource: "/login managed key" })
    const parts = await turn
    assert.equal(parts.at(-1)?.type, "finish")
  })
})

test("an install that configured nothing writes no figure on any turn", async () => {
  await withFake(async (fake, storeFile) => {
    fake.plan({ apiKeySource: "/login managed key" })
    configureApiCreditLedger({ accounts: ["api"] })
    const model = await buildModel(fake)
    await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))
    await sleep(1500)
    assert.equal(existsSync(storeFile), false)
  })
})
