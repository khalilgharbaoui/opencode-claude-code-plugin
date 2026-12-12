/**
 * The extra-usage gate (`extraUsageAsk`, h #g342). The pure half: the option,
 * which turns it may stop, the form, every answer, and that the exchange
 * never reaches a transcript rebuilt for Claude. Then a fake `claude` over two
 * accounts and real `doStream` turns: the form before anything is spawned,
 * `continue` sending the operator's own message and asking no more this
 * window, a switch sending it to the other account, a stop sending nothing,
 * and every case that must not ask.
 *
 * Usage: npx tsx --test test/extra-usage-gate.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, test } from "node:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureAccountRuntime } from "../src/accounts.js"
import {
  FAILOVER_MARKER,
  _resetAccountLimitMemory,
  _resetAccountOverrides,
  resolveAccountOverride,
  stripAccountFailoverParts,
} from "../src/account-failover.js"
import {
  EXTRA_USAGE_STATUS,
  _setAccountUsageStorePathForTests,
  recordRateLimitObservation,
} from "../src/account-usage.js"
import {
  _setAccountFundsStorePathForTests,
  hasExtraUsageConsent,
  recordExtraUsageReading,
} from "../src/account-funds.js"
import {
  CONTINUE_ANSWER,
  EXTRA_USAGE_GATE_TOOL_CALL_PREFIX,
  EXTRA_USAGE_MARKER,
  STOP_ANSWER,
  _resetExtraUsageGates,
  asksAboutAccount,
  consumeExtraUsageGateAnswer,
  createExtraUsageGateCall,
  formatExtraUsageStopNote,
  resolveExtraUsageAsk,
  startsOperatorTurn,
} from "../src/extra-usage-gate.js"
import { _resetRateLimitReports, _resetSystemInitReports } from "../src/cli-events.js"
import { createClaudeCode } from "../src/index.js"
import { setOpencodeClient } from "../src/runtime-status.js"
import { killAllActiveProcesses } from "../src/session-manager.js"

// The fake CLI is a shebang script made executable with chmod, which means
// nothing on Windows (.github/windows-skipped-tests.txt).
const POSIX_ONLY = process.platform === "win32" ? "the fake-CLI harness is POSIX-only" : false

// Account runtimes are generated under HOME; keep them out of the operator's.
const HOME = mkdtempSync(join(tmpdir(), "opencode-gate-home-"))
const originalHome = process.env.HOME
const originalCache = process.env.XDG_CACHE_HOME
process.env.HOME = HOME
process.env.XDG_CACHE_HOME = join(HOME, "cache")

after(() => {
  killAllActiveProcesses()
  _setAccountUsageStorePathForTests(null)
  _setAccountFundsStorePathForTests(null)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalCache
  rmSync(HOME, { recursive: true, force: true })
})

const HOUR = 60 * 60 * 1000
const NOW = Date.now()

/** The sentence opencode's `question` tool returns (h #g28). */
function opencodeAnswer(question: string, value: string): string {
  return `User has answered your questions: "${question}"="${value}". You can now continue with the user's answers in mind.`
}

function questionOf(call: { input: unknown }) {
  return (call.input as any).questions[0]
}

function answerPrompt(call: { toolCallId: string; input: unknown }, value: string, kind: "text" | "error-text" = "text") {
  return [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: call.input }] },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: "question",
          output: { type: kind, value: kind === "text" ? opencodeAnswer(questionOf(call).question, value) : value },
        },
      ],
    },
  ]
}

// ---------------------------------------------------------------------------
// The pure half
// ---------------------------------------------------------------------------

test("extraUsageAsk: true asks about every account, a list about those, anything else is off", () => {
  assert.equal(resolveExtraUsageAsk(true), true)
  assert.deepEqual([...(resolveExtraUsageAsk(["Appical", "default"]) as Set<string>)], ["appical", "default"])
  for (const off of [undefined, false, [], "appical", 1]) assert.equal(resolveExtraUsageAsk(off), null)
  assert.equal(asksAboutAccount(true, "anything"), true)
  assert.equal(asksAboutAccount(new Set(["appical"]), "appical"), true)
  assert.equal(asksAboutAccount(new Set(["appical"]), "default"), false)
  assert.equal(asksAboutAccount(null, "appical"), false)
})

test("only the operator's own new message is a turn the gate may stop", () => {
  assert.equal(startsOperatorTurn([{ role: "user" }], 0), true)
  assert.equal(startsOperatorTurn([{ role: "user" }, { role: "assistant" }, { role: "tool" }], 0), false)
  assert.equal(startsOperatorTurn([{ role: "user" }], 1), false, "a step inside a running turn")
  assert.equal(startsOperatorTurn([], 0), false)
})

test("the form names the account, the spend, the reset, and offers continue, each candidate and stop", () => {
  _resetExtraUsageGates()
  const call = createExtraUsageGateCall("sk", {
    account: "appical",
    until: NOW + HOUR,
    window: "five_hour",
    candidates: ["default"],
    reading: { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR", observedAt: NOW },
  })
  assert.ok(call.toolCallId.startsWith(EXTRA_USAGE_GATE_TOOL_CALL_PREFIX))
  assert.equal(call.toolName, "question")
  const question = questionOf(call)
  assert.match(question.question, /"appical" has used its plan's five-hour usage and is running on paid extra usage until \d{4}-\d\d-\d\d \d\d:\d\d \(€147\.29 of €300 spent this month\)\. Nothing has been sent yet\./)
  assert.deepEqual(question.options.map((option: any) => option.label), [CONTINUE_ANSWER, "default", STOP_ANSWER])
  assert.equal(question.multiple, false)
})

test("every answer: continue, an offered account, stop, a dismissal, and anything else", () => {
  _resetExtraUsageGates()
  const ask = () => createExtraUsageGateCall("sk", { account: "appical", until: NOW + HOUR, candidates: ["default"] })
  const read = (call: ReturnType<typeof ask>, value: string, kind?: "text" | "error-text") =>
    consumeExtraUsageGateAnswer("sk", answerPrompt(call, value, kind))

  assert.deepEqual(read(ask(), "continue"), { kind: "continue", account: "appical", until: NOW + HOUR })
  assert.deepEqual(read(ask(), "default"), { kind: "switch", account: "appical", target: "default", until: NOW + HOUR })
  assert.equal(read(ask(), "stop")?.kind, "stop")
  assert.equal(read(ask(), "the user dismissed this question", "error-text")?.kind, "stop")
  const other = read(ask(), "somewhere")
  assert.equal(other?.kind, "stop")
  assert.equal((other as any).reason, "unrecognised answer")
  // opencode-dcp's trailing reference does not change the answer (h #g194).
  const tagged = ask()
  const prompt = answerPrompt(tagged, "continue")
  ;(prompt[1].content[0] as any).output.value += "\n@1044@"
  assert.equal(consumeExtraUsageGateAnswer("sk", prompt)?.kind, "continue")
})

test("an answer is read once, only by the session that asked, and an unknown one is not read", () => {
  _resetExtraUsageGates()
  const call = createExtraUsageGateCall("sk", { account: "appical", until: NOW + HOUR, candidates: [] })
  assert.equal(consumeExtraUsageGateAnswer("other-session", answerPrompt(call, "continue")), null)
  assert.equal(consumeExtraUsageGateAnswer("sk", answerPrompt(call, "continue"))?.kind, "continue")
  assert.equal(consumeExtraUsageGateAnswer("sk", answerPrompt(call, "continue")), null, "once")
  _resetExtraUsageGates()
  assert.equal(consumeExtraUsageGateAnswer("sk", answerPrompt({ toolCallId: `${EXTRA_USAGE_GATE_TOOL_CALL_PREFIX}gone`, input: call.input }, "continue")), null)
})

test("the gate's exchange never reaches a transcript rebuilt for Claude, and the stop note says nothing was sent", () => {
  _resetExtraUsageGates()
  const call = createExtraUsageGateCall("sk", { account: "appical", until: NOW + HOUR, candidates: [] })
  const user = { role: "user", content: [{ type: "text", text: "do the thing" }] }
  const stripped = stripAccountFailoverParts([user, ...answerPrompt(call, "continue")] as any)
  assert.deepEqual(stripped, [user], "the operator's message is the newest again")
  const note = formatExtraUsageStopNote({ account: "appical", until: NOW + HOUR, reason: "the operator chose to stop" })
  assert.ok(note.trimStart().startsWith(EXTRA_USAGE_MARKER))
  assert.match(note, /Nothing was sent/)
})

// ---------------------------------------------------------------------------
// Through a real doStream
// ---------------------------------------------------------------------------

/**
 * A fake `claude` that records, per process and per message, which account it
 * ran as and the text it was sent, and answers every message.
 */
function createFakeCli() {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-gate-cli-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const record = join(cwd, "messages.jsonl")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")
if (process.argv.includes("--version")) { process.stdout.write("2.1.346\\n"); process.exit(0) }
if (process.argv.includes("--help")) { process.stdout.write("Usage: claude [options]\\n"); process.exit(0) }
const account = process.env.CLAUDE_CONFIG_DIR
  ? require("node:path").basename(process.env.CLAUDE_CONFIG_DIR).replace(/^\\.claude-/, "")
  : "default"
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.includes('"control_request"') || line.includes('"control_response"')) return
  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({ pid: process.pid, account, line }) + "\\n")
  const session = account + "-gate-session"
  const out = [
    { type: "system", subtype: "init", session_id: session, apiKeySource: "oauth" },
    { type: "assistant", session_id: session, message: { role: "assistant", content: [{ type: "text", text: "answered by " + account }] } },
    { type: "result", subtype: "success", session_id: session, is_error: false, result: "answered by " + account, duration_ms: 10, num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } },
  ]
  for (const frame of out) process.stdout.write(JSON.stringify(frame) + "\\n")
})
`,
  )
  chmodSync(cliPath, 0o755)
  return {
    cliPath,
    cwd,
    messages(): Array<{ pid: number; account: string; line: string }> {
      return existsSync(record)
        ? readFileSync(record, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : []
    },
  }
}

const TOOLS = [{ type: "function", name: "read", description: "Read a file", inputSchema: { type: "object", properties: {} } }]
const SAID = "please refactor the parser"
const first = [{ role: "user", content: [{ type: "text", text: SAID }] }]

async function drain(response: any): Promise<any[]> {
  const parts: any[] = []
  for await (const part of response.stream) parts.push(part)
  return parts
}

const textOf = (parts: any[]) => parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
const formOf = (parts: any[]) => parts.find((part) => part.type === "tool-call" && part.toolName === "question")

async function withGate(
  options: { extraUsageAsk?: unknown; question?: boolean; parent?: string; onExtra?: boolean },
  run: (fake: ReturnType<typeof createFakeCli>, model: any) => Promise<void>,
) {
  _resetAccountOverrides()
  _resetAccountLimitMemory()
  _resetRateLimitReports()
  _resetSystemInitReports()
  _resetExtraUsageGates()
  setOpencodeClient({
    tool: {
      list: async () => ({ data: options.question === false ? [] : [{ id: "question", description: "", parameters: {} }] }),
    },
    session: { get: async () => ({ data: { id: "ses_gate", ...(options.parent ? { parentID: options.parent } : {}) } }) },
  } as any)
  const fake = createFakeCli()
  _setAccountUsageStorePathForTests(join(fake.cwd, "state", "account-usage.json"))
  _setAccountFundsStorePathForTests(join(fake.cwd, "state", "account-funds.json"))
  if (options.onExtra !== false) {
    recordRateLimitObservation("appical", {
      window: "five_hour",
      status: EXTRA_USAGE_STATUS,
      utilization: 1.01,
      resetsAt: NOW + 2 * HOUR,
    })
    recordExtraUsageReading("appical", { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR" })
  }
  const runtime = await ensureAccountRuntime("appical", fake.cliPath)
  const model = createClaudeCode({
    cliPath: runtime.cliPath,
    baseCliPath: fake.cliPath,
    configDir: runtime.configDir,
    account: "appical",
    failoverAccounts: ["default", "appical"],
    cwd: fake.cwd,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
    ...(options.extraUsageAsk === undefined ? {} : { extraUsageAsk: options.extraUsageAsk }),
  }).languageModel(`claude-test-gate-${Math.random().toString(36).slice(2, 8)}@appical`)
  try {
    await run(fake, model)
  } finally {
    killAllActiveProcesses()
    _resetAccountOverrides()
    _resetAccountLimitMemory()
    rmSync(fake.cwd, { recursive: true, force: true })
  }
}

const withSession = (prompt: any[]) => ({
  prompt,
  tools: TOOLS,
  headers: { "x-session-affinity": "ses_gate" },
  providerOptions: { "claude-code": { sessionAffinity: "ses_gate" } },
})

test("the form comes before anything is spawned, and continue sends the operator's own message", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withGate({ extraUsageAsk: true }, async (fake, model) => {
    const ask = await drain(await model.doStream(withSession(first) as any))
    const form = formOf(ask)
    assert.ok(form, textOf(ask))
    assert.ok(form.toolCallId.startsWith(EXTRA_USAGE_GATE_TOOL_CALL_PREFIX))
    assert.equal(ask.find((part) => part.type === "finish")?.finishReason.unified, "tool-calls")
    assert.equal(fake.messages().length, 0, "nothing spawned, nothing sent")

    const call = { toolCallId: form.toolCallId, input: JSON.parse(form.input) }
    const answered = await drain(await model.doStream(withSession([...first, ...answerPrompt(call, "continue")]) as any))
    assert.match(textOf(answered), /answered by appical/)
    const sent = fake.messages()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].account, "appical")
    assert.ok(sent[0].line.includes(SAID), "the operator's own words")
    assert.ok(!sent[0].line.includes(EXTRA_USAGE_GATE_TOOL_CALL_PREFIX), "never the form")
    assert.ok(hasExtraUsageConsent("appical", NOW + 2 * HOUR))

    // The next message, same window: no second question.
    const next = await drain(
      await model.doStream(
        withSession([...first, { role: "assistant", content: [{ type: "text", text: "answered by appical" }] }, { role: "user", content: [{ type: "text", text: "and the tests" }] }]) as any,
      ),
    )
    assert.equal(formOf(next), undefined)
    assert.match(textOf(next), /answered by appical/)
  })
})

test("picking another account sends the message there, with the failover note", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withGate({ extraUsageAsk: ["appical"] }, async (fake, model) => {
    const form = formOf(await drain(await model.doStream(withSession(first) as any)))
    const call = { toolCallId: form.toolCallId, input: JSON.parse(form.input) }
    const moved = await drain(await model.doStream(withSession([...first, ...answerPrompt(call, "default")]) as any))
    assert.match(textOf(moved), /answered by default/)
    const note = moved.find((part) => part.type === "text-delta" && String(part.delta).trimStart().startsWith(FAILOVER_MARKER))
    assert.match(note?.delta ?? "", /"appical" is on paid extra usage, so this conversation continues on "default"/)
    const sent = fake.messages()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].account, "default")
    assert.ok(sent[0].line.includes(SAID), "the operator's own message, not a continuation note")
    assert.equal(resolveAccountOverride("appical"), "default")
  })
})

test("stop sends nothing, writes one note and finishes without an error", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withGate({ extraUsageAsk: true }, async (fake, model) => {
    const form = formOf(await drain(await model.doStream(withSession(first) as any)))
    const call = { toolCallId: form.toolCallId, input: JSON.parse(form.input) }
    const stopped = await drain(await model.doStream(withSession([...first, ...answerPrompt(call, "stop")]) as any))
    assert.match(textOf(stopped), new RegExp(`${EXTRA_USAGE_MARKER.replace(/[*]/g, "\\*")} Nothing was sent`))
    assert.equal(stopped.find((part) => part.type === "finish")?.finishReason.unified, "stop")
    assert.equal(stopped.some((part) => part.type === "error"), false)
    assert.equal(fake.messages().length, 0)
    assert.equal(hasExtraUsageConsent("appical", NOW + 2 * HOUR), false, "a stop is for that message only")
  })
})

test("no question when the option is off, the account pays from its plan, it is not asked about, there is no question tool, or it is a subagent", { skip: POSIX_ONLY, timeout: 60_000 }, async () => {
  const cases: Array<[string, Parameters<typeof withGate>[0]]> = [
    ["option off", {}],
    ["plan usage", { extraUsageAsk: true, onExtra: false }],
    ["another account asked about", { extraUsageAsk: ["default"] }],
    ["no question tool", { extraUsageAsk: true, question: false }],
    ["a subagent", { extraUsageAsk: true, parent: "ses_parent" }],
  ]
  for (const [name, options] of cases) {
    await withGate(options, async (fake, model) => {
      const parts = await drain(await model.doStream(withSession(first) as any))
      assert.equal(formOf(parts), undefined, name)
      assert.match(textOf(parts), /answered by appical/, name)
      assert.equal(fake.messages().length, 1, name)
    })
  }
})
