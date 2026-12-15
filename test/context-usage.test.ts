/**
 * The usage a `finish` part reports is what opencode reads as the context the
 * conversation occupies, and opencode compacts on it. The CLI's terminal
 * `result` sums every API call the turn made, so a tool-heavy turn read as
 * several times its real context. These tests drive a fake `claude` through a
 * real `doStream` and assert on the finish part opencode receives.
 *
 * Usage: npx tsx --test test/context-usage.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, test } from "node:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createClaudeCode } from "../src/index.js"
import { setAgentRegistry } from "../src/agent-models.js"
import { frozenContextUsage, recordContextReading } from "../src/context-reading.js"
import { getPendingProxyCalls, resolvePendingProxyCallById } from "../src/proxy-broker.js"
import { deleteActiveProcess, killAllActiveProcesses, sessionKey } from "../src/session-manager.js"
import { lastCallContextUsage, toUsage } from "../src/usage.js"
import {
  _resetUserModelLimitsForTests,
  beginUserModelLimitPass,
  withUserModelLimit,
} from "../src/user-model-limits.js"

const SESSION = "fake-session"

// A compaction turn spawns under a key `streamParts` does not clean up.
after(() => killAllActiveProcesses())

/** A fake `claude` that replays a fixed line sequence on the first stdin write. */
function createFakeCli(lines: unknown[]) {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-context-usage-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const source = `#!/usr/bin/env node
const readline = require("node:readline")

if (process.argv.includes("--version")) {
  process.stdout.write("2.1.281\\n")
  process.exit(0)
}

const LINES = ${JSON.stringify(lines)}
const rl = readline.createInterface({ input: process.stdin })
let answered = false
rl.on("line", () => {
  if (answered) return
  answered = true
  for (const line of LINES) process.stdout.write(JSON.stringify(line) + "\\n")
})
`
  writeFileSync(cliPath, source)
  chmodSync(cliPath, 0o755)
  return { cliPath, cwd }
}

const TASK_INPUT = {
  description: "Inspect provider flow",
  prompt: "Verify the provider delegates this task through opencode.",
  subagent_type: "general",
}

/**
 * A fake `claude` that makes one proxied `task` call. `mid-turn` never sends a
 * `result`, which is the ordinary proxied-tool boundary: the CLI is parked
 * inside the MCP call. `result-first` sends the `result` and then the call,
 * so the tool-call finish is written after the result arrived.
 *
 * The provider waits only `PROXY_RESULT_BOUNDARY_GRACE_MS` (250 ms) for a call
 * that follows a `result`, so the fake warms its HTTP client with an
 * `initialize` before it answers and sends the call in the same tick as the
 * `result`. A cold `fetch` after a timer took longer than the grace under load
 * and the turn finished `stop` (h #g283).
 */
function createFakeProxyCli(mode: "mid-turn" | "result-first") {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-context-usage-proxy-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const source = `#!/usr/bin/env node
const fs = require("node:fs")
const readline = require("node:readline")

if (process.argv.includes("--version")) {
  process.stdout.write("2.1.281\\n")
  process.exit(0)
}

const args = process.argv.slice(2)
const configIndex = args.indexOf("--mcp-config")
let proxyUrl
let proxyHeaders = {}
for (let index = configIndex + 1; configIndex >= 0 && index < args.length; index++) {
  if (args[index].startsWith("--")) break
  try {
    const entry = JSON.parse(fs.readFileSync(args[index], "utf8")).mcpServers?.opencode_proxy
    proxyUrl = entry?.url ?? proxyUrl
    proxyHeaders = entry?.headers ?? proxyHeaders
  } catch {}
}

const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
const post = (method, params) =>
  fetch(proxyUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...proxyHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })
const callTask = () => post("tools/call", { name: "task", arguments: ${JSON.stringify(TASK_INPUT)} })
const warm = post("initialize", {}).then((response) => response.text()).catch(() => {})

let handled = false
readline.createInterface({ input: process.stdin }).on("line", () => {
  if (handled) return
  handled = true
  void warm.then(answer)
})

function answer() {
  emit({ type: "system", subtype: "init", session_id: "${SESSION}" })
  emit({
    type: "assistant",
    session_id: "${SESSION}",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{
        type: "tool_use",
        id: "claude-proxy-task",
        name: "mcp__opencode_proxy__task",
        input: ${JSON.stringify(TASK_INPUT)},
      }],
      usage: {
        input_tokens: 9,
        cache_read_input_tokens: 150000,
        cache_creation_input_tokens: 600,
        output_tokens: 40,
      },
    },
  })
  if (${JSON.stringify(mode)} === "result-first") {
    emit({
      type: "result",
      subtype: "success",
      session_id: "${SESSION}",
      is_error: false,
      num_turns: 2,
      total_cost_usd: 0.5,
      usage: {
        input_tokens: 20,
        cache_read_input_tokens: 300000,
        cache_creation_input_tokens: 5000,
        output_tokens: 90,
        iterations: [],
      },
    })
    void callTask().catch(() => {})
    return
  }
  void callTask().catch(() => {})
}
`
  writeFileSync(cliPath, source)
  chmodSync(cliPath, 0o755)
  return { cliPath, cwd }
}

const MODEL_ID = "claude-test-context-usage"

const keyFor = (fake: { cwd: string }, modelId = MODEL_ID) =>
  sessionKey(fake.cwd, `${modelId}::tools::default::context=["claude-code",null]`)

async function streamParts(
  fake: { cliPath: string; cwd: string },
  settings: Record<string, unknown> = {},
  callOptions: Record<string, unknown> = {},
  modelId = MODEL_ID,
): Promise<any[]> {
  const sk = keyFor(fake, modelId)
  try {
    const model = createClaudeCode({
      cliPath: fake.cliPath,
      cwd: fake.cwd,
      bridgeOpencodeMcp: false,
      proxyOpencodeMcpTools: false,
      proxyTools: [],
      ...settings,
    }).languageModel(modelId)

    const response = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      // Presence of tools is what selects the real streaming path.
      tools: [
        {
          type: "function",
          name: "read",
          description: "Read a file",
          inputSchema: { type: "object", properties: {} },
        },
        {
          type: "function",
          name: "task",
          description: "Delegate work to an opencode subagent",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      ...callOptions,
    } as any)

    const parts: any[] = []
    for await (const part of response.stream) parts.push(part)
    return parts
  } finally {
    for (const call of getPendingProxyCalls(sk)) {
      resolvePendingProxyCallById(call.toolCallId, { kind: "text", text: "test cleanup" })
    }
    deleteActiveProcess(sk)
    rmSync(fake.cwd, { recursive: true, force: true })
  }
}

function onlyFinish(parts: any[]) {
  const finishes = parts.filter((part) => part.type === "finish")
  assert.equal(finishes.length, 1)
  return finishes[0]
}

const init = { type: "system", subtype: "init", session_id: SESSION, tools: ["Read"] }
const streamEvent = (event: unknown) => ({ type: "stream_event", session_id: SESSION, event })

/**
 * One API call of a tool-using turn as the CLI streams it with
 * `--include-partial-messages`: the stream events, then the whole `assistant`
 * frame, whose input and cache counters are final while `output_tokens` is
 * only what had been generated when the frame was written.
 */
function readCall(id: string, usage: Record<string, number>) {
  return [
    streamEvent({ type: "message_start", message: { role: "assistant" } }),
    streamEvent({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id, name: "Read" },
    }),
    streamEvent({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"file_path":"/tmp/probe"}' },
    }),
    streamEvent({ type: "content_block_stop", index: 0 }),
    {
      type: "assistant",
      session_id: SESSION,
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        stop_reason: "tool_use",
        content: [{ type: "tool_use", id, name: "Read", input: { file_path: "/tmp/probe" } }],
        usage,
      },
    },
    {
      type: "user",
      session_id: SESSION,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "body" }] },
    },
  ]
}

function answerCall(text: string, usage?: Record<string, number>) {
  return [
    streamEvent({ type: "message_start", message: { role: "assistant" } }),
    streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
    streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
    streamEvent({ type: "content_block_stop", index: 0 }),
    streamEvent({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
    {
      type: "assistant",
      session_id: SESSION,
      message: {
        role: "assistant",
        model: "claude-opus-5-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
        ...(usage ? { usage } : {}),
      },
    },
  ]
}

test("a multi-call turn reports the last call's context, not the sum over the turn", async () => {
  // The CLI's `result.usage` is these three calls added together. Its
  // `iterations` is the last response's server-side field, normally empty,
  // so it says nothing about the calls.
  const turnTotal = {
    input_tokens: 15,
    cache_read_input_tokens: 330_000,
    cache_creation_input_tokens: 4_300,
    output_tokens: 750,
    iterations: [],
  }
  const parts = await streamParts(
    createFakeCli([
      init,
      ...readCall("toolu_1", {
        input_tokens: 3,
        cache_read_input_tokens: 100_000,
        cache_creation_input_tokens: 2_000,
        output_tokens: 1,
      }),
      ...readCall("toolu_2", {
        input_tokens: 5,
        cache_read_input_tokens: 110_000,
        cache_creation_input_tokens: 1_500,
        output_tokens: 1,
      }),
      ...answerCall("done", {
        input_tokens: 7,
        cache_read_input_tokens: 120_000,
        cache_creation_input_tokens: 800,
        output_tokens: 1,
      }),
      {
        type: "result",
        subtype: "success",
        session_id: SESSION,
        is_error: false,
        result: "done",
        num_turns: 3,
        total_cost_usd: 0.4321,
        usage: turnTotal,
      },
    ]),
  )

  const finish = onlyFinish(parts)
  assert.equal(finish.finishReason.unified, "stop")
  assert.equal(finish.usage.inputTokens.total, 7 + 120_000 + 800)
  assert.equal(finish.usage.inputTokens.noCache, 7)
  assert.equal(finish.usage.inputTokens.cacheRead, 120_000)
  assert.equal(finish.usage.inputTokens.cacheWrite, 800)
  // Output is every generation the turn made, as the interactive transport
  // already reports it.
  assert.equal(finish.usage.outputTokens.total, 750)
  // opencode falls back to this when the usage carries no cache write, so it
  // must say the same thing the usage does.
  assert.equal(finish.providerMetadata.anthropic.cacheCreationInputTokens, 800)
  // The turn's true totals and cost are still there for anyone who wants them.
  assert.deepEqual(finish.providerMetadata["claude-code"].usage, turnTotal)
  assert.equal(finish.providerMetadata["claude-code"].costUsd, 0.4321)
})

test("a zero-usage synthetic assistant frame does not replace the last real call", async () => {
  // Without --include-partial-messages the `assistant` frame is all there is.
  const parts = await streamParts(
    createFakeCli([
      init,
      {
        type: "assistant",
        session_id: SESSION,
        message: {
          role: "assistant",
          model: "claude-opus-5-5",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "the answer" }],
          usage: {
            input_tokens: 4,
            cache_read_input_tokens: 120_000,
            cache_creation_input_tokens: 0,
            output_tokens: 60,
          },
        },
      },
      {
        type: "assistant",
        session_id: SESSION,
        message: {
          role: "assistant",
          model: "<synthetic>",
          stop_reason: "stop_sequence",
          content: [{ type: "text", text: "No response requested." }],
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
      {
        type: "result",
        subtype: "success",
        session_id: SESSION,
        is_error: false,
        result: "the answer",
        usage: {
          input_tokens: 9,
          cache_read_input_tokens: 230_000,
          cache_creation_input_tokens: 3_000,
          output_tokens: 60,
          iterations: [],
        },
      },
    ]),
  )

  const finish = onlyFinish(parts)
  assert.equal(finish.usage.inputTokens.total, 4 + 120_000)
  assert.equal(finish.usage.inputTokens.cacheRead, 120_000)
  assert.equal(finish.usage.inputTokens.cacheWrite, undefined)
  assert.equal(finish.usage.outputTokens.total, 60)
  // Zero, not the turn's 3,000: opencode reads this when the usage has none.
  assert.equal(finish.providerMetadata.anthropic.cacheCreationInputTokens, 0)
})

test("with no assistant usage in the stream the result's usage is reported as before", async () => {
  const resultUsage = {
    input_tokens: 1234,
    output_tokens: 812,
    cache_read_input_tokens: 45_120,
    cache_creation_input_tokens: 2048,
  }
  const parts = await streamParts(
    createFakeCli([
      init,
      ...answerCall("done"),
      {
        type: "result",
        subtype: "success",
        session_id: SESSION,
        is_error: false,
        result: "done",
        usage: resultUsage,
      },
    ]),
  )

  const finish = onlyFinish(parts)
  assert.equal(finish.usage.inputTokens.total, 1234 + 45_120 + 2048)
  assert.equal(finish.usage.inputTokens.cacheRead, 45_120)
  assert.equal(finish.usage.inputTokens.cacheWrite, 2048)
  assert.equal(finish.usage.outputTokens.total, 812)
  assert.deepEqual(finish.usage.raw, resultUsage)
  assert.equal(finish.providerMetadata.anthropic.cacheCreationInputTokens, 2048)
})

test("a mid-turn proxied tool boundary with no earlier reading and a large first call reports no usage", async () => {
  // No earlier turn recorded a reading, and the parked call's 150,609 is more
  // than half of the 200,000 an unregistered model gets, so nothing is seeded.
  const parts = await streamParts(createFakeProxyCli("mid-turn"), { proxyTools: ["Task"] })

  const finish = onlyFinish(parts)
  assert.equal(finish.finishReason.unified, "tool-calls")
  assert.equal(finish.usage.inputTokens.total, 0)
  assert.equal(finish.usage.inputTokens.cacheRead, undefined)
  assert.equal(finish.usage.outputTokens.total, undefined)
  assert.equal(finish.providerMetadata.anthropic, undefined)
})

test("a first turn's parked step reports its own call's context and records it", async () => {
  // A subagent has only its first turn. On a 1,000,000-token model the parked
  // call's 150,609 is under half the window, so it becomes the reading.
  const fake = createFakeProxyCli("mid-turn")
  const finish = onlyFinish(
    await streamParts(fake, { proxyTools: ["Task"] }, {}, "claude-opus-5-5"),
  )
  assert.equal(finish.finishReason.unified, "tool-calls")
  assert.equal(finish.usage.inputTokens.total, 9 + 150_000 + 600)
  assert.equal(finish.usage.inputTokens.cacheRead, 9 + 150_000 + 600)
  assert.equal(finish.usage.outputTokens.total, 0)
  assert.equal(
    frozenContextUsage(keyFor(fake, "claude-opus-5-5"), SESSION)?.cache_read_input_tokens,
    9 + 150_000 + 600,
  )
})

test("a mid-turn proxied tool boundary repeats the previous turn's reading as cache read", async () => {
  const fake = createFakeProxyCli("mid-turn")
  recordContextReading(keyFor(fake), SESSION, {
    input_tokens: 2,
    cache_read_input_tokens: 189_949,
    cache_creation_input_tokens: 9_105,
    output_tokens: 42_215,
  })

  const finish = onlyFinish(await streamParts(fake, { proxyTools: ["Task"] }))
  assert.equal(finish.finishReason.unified, "tool-calls")
  // The reading the last turn ended on, not this turn's live 9 + 150,000 + 600.
  assert.equal(finish.usage.inputTokens.total, 2 + 189_949 + 9_105)
  assert.equal(finish.usage.inputTokens.noCache, 0)
  assert.equal(finish.usage.inputTokens.cacheRead, 2 + 189_949 + 9_105)
  assert.equal(finish.usage.inputTokens.cacheWrite, undefined)
  assert.equal(finish.usage.outputTokens.total, 0)
})

test("a turn's result records the reading the next turn's steps repeat", async () => {
  const fake = createFakeProxyCli("result-first")
  const key = keyFor(fake)
  await streamParts(fake, { proxyTools: ["Task"] })

  assert.deepEqual(frozenContextUsage(key, SESSION), {
    input_tokens: 0,
    cache_read_input_tokens: 9 + 150_000 + 600,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
  })
})

test("a turn that ends on its result records its last call's context", async () => {
  const fake = createFakeCli([
    init,
    ...answerCall("done", {
      input_tokens: 4,
      cache_read_input_tokens: 80_000,
      cache_creation_input_tokens: 1_200,
      output_tokens: 1,
    }),
    {
      type: "result",
      subtype: "success",
      session_id: SESSION,
      is_error: false,
      result: "done",
      num_turns: 1,
      usage: { input_tokens: 4, cache_read_input_tokens: 80_000, output_tokens: 300 },
    },
  ])
  const key = keyFor(fake)
  assert.equal(onlyFinish(await streamParts(fake)).finishReason.unified, "stop")

  assert.equal(frozenContextUsage(key, SESSION)?.cache_read_input_tokens, 4 + 80_000 + 1_200)
})

test("a reading is repeated only on the Claude session it was measured on", () => {
  const key = sessionKey("/tmp/context-reading-session", `m::tools::ses_a::context=[]`)
  recordContextReading(key, "claude-1", { input_tokens: 5, cache_read_input_tokens: 1_000 })

  assert.equal(frozenContextUsage(key, "claude-1")?.cache_read_input_tokens, 1_005)
  assert.equal(frozenContextUsage(key, "claude-2"), undefined)
  assert.equal(frozenContextUsage(key, undefined), undefined)
})

test("a reading with no prompt tokens is not recorded", () => {
  const key = sessionKey("/tmp/context-reading-zero", `m::tools::ses_z::context=[]`)
  recordContextReading(key, "claude-1", { input_tokens: 0, output_tokens: 300 })

  assert.equal(frozenContextUsage(key, "claude-1"), undefined)
})

test("a compaction drops the readings of its own opencode session only", async () => {
  const fake = createFakeCli([
    init,
    ...answerCall("summary", { input_tokens: 4, output_tokens: 1 }),
    { type: "result", subtype: "success", session_id: SESSION, is_error: false, result: "summary", num_turns: 1 },
  ])
  const compacted = keyFor(fake)
  const other = sessionKey(fake.cwd, `${MODEL_ID}::tools::ses_c::context=["claude-code",null]`)
  recordContextReading(compacted, SESSION, { cache_read_input_tokens: 900_000 })
  recordContextReading(other, SESSION, { cache_read_input_tokens: 40_000 })

  await streamParts(fake, {}, { providerOptions: { "claude-code": { opencodeAgent: "compaction" } } })

  assert.equal(frozenContextUsage(compacted, SESSION), undefined)
  assert.equal(frozenContextUsage(other, SESSION)?.cache_read_input_tokens, 40_000)
})

test("a tool-call finish written after the result reports the last call's context", async () => {
  const parts = await streamParts(createFakeProxyCli("result-first"), { proxyTools: ["Task"] })

  const finish = onlyFinish(parts)
  assert.equal(finish.finishReason.unified, "tool-calls")
  assert.equal(finish.usage.inputTokens.total, 9 + 150_000 + 600)
  assert.equal(finish.usage.inputTokens.cacheWrite, 600)
  assert.equal(finish.usage.outputTokens.total, 90)
  assert.equal(finish.providerMetadata["claude-code"].usage.cache_read_input_tokens, 300_000)
})

/**
 * A fake `claude` whose first turn makes two proxied `task` calls, one per API
 * message, then answers. Each call is a real MCP request the provider parks,
 * so the turn reaches opencode as three steps: two `tool-calls` finishes with
 * no `result` behind them, then the answer. `usages` is each API call's own
 * usage, in order.
 */
function createFakeTwoStepCli(usages: [Record<string, number>, Record<string, number>, Record<string, number>]) {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-context-usage-steps-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const source = `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")

if (process.argv.includes("--version")) {
  process.stdout.write("2.1.281\\n")
  process.exit(0)
}

const args = process.argv.slice(2)
const configIndex = args.indexOf("--mcp-config")
let proxyUrl
let proxyHeaders = {}
for (let index = configIndex + 1; configIndex >= 0 && index < args.length; index++) {
  if (args[index].startsWith("--")) break
  try {
    const entry = JSON.parse(fs.readFileSync(args[index], "utf8")).mcpServers?.opencode_proxy
    proxyUrl = entry?.url ?? proxyUrl
    proxyHeaders = entry?.headers ?? proxyHeaders
  } catch {}
}

const USAGES = ${JSON.stringify(usages)}
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
const post = (id, method, params) =>
  fetch(proxyUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...proxyHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  })
const warm = post(0, "initialize", {}).then((response) => response.text()).catch(() => {})
const input = (step) => ({ ...${JSON.stringify(TASK_INPUT)}, description: "Step " + step })

function callStep(step) {
  emit({
    type: "assistant",
    session_id: "${SESSION}",
    message: {
      role: "assistant",
      stop_reason: "tool_use",
      content: [{ type: "tool_use", id: "toolu_step_" + step, name: "mcp__opencode_proxy__task", input: input(step) }],
      usage: USAGES[step - 1],
    },
  })
  return post(step, "tools/call", { name: "task", arguments: input(step) })
    .then((response) => response.json())
    .then((body) => {
      emit({
        type: "user",
        session_id: "${SESSION}",
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_step_" + step, content: body.result.content }] },
      })
    })
}

let handled = false
readline.createInterface({ input: process.stdin }).on("line", () => {
  if (handled) return
  handled = true
  void warm.then(async () => {
    emit({ type: "system", subtype: "init", session_id: "${SESSION}" })
    await callStep(1)
    await callStep(2)
    emit({
      type: "assistant",
      session_id: "${SESSION}",
      message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }], usage: USAGES[2] },
    })
    emit({
      type: "result",
      subtype: "success",
      session_id: "${SESSION}",
      is_error: false,
      result: "done",
      num_turns: 3,
      usage: { input_tokens: 99, cache_read_input_tokens: 999999, cache_creation_input_tokens: 9999, output_tokens: 180 },
    })
  })
})
`
  writeFileSync(cliPath, source)
  chmodSync(cliPath, 0o755)
  return { cliPath, cwd }
}

/**
 * Drive the two-step fake's first turn to its end, one `doStream` per step.
 * With `agent`, the turn runs as that opencode agent and its session key is
 * the one `servedModelId` and the agent name give.
 */
async function runTwoStepTurn(
  fake: { cliPath: string; cwd: string },
  modelId: string,
  agent?: { name: string; servedModelId: string },
): Promise<{ finishes: any[]; readingAfter: Array<number | undefined> }> {
  const sk = agent
    ? sessionKey(fake.cwd, `${agent.servedModelId}::tools::default::context=["claude-code","${agent.name}"]`)
    : keyFor(fake, modelId)
  const finishes: any[] = []
  const readingAfter: Array<number | undefined> = []
  const prompt: any[] = [{ role: "user", content: [{ type: "text", text: "go" }] }]
  try {
    const model = createClaudeCode({
      cliPath: fake.cliPath,
      cwd: fake.cwd,
      bridgeOpencodeMcp: false,
      proxyOpencodeMcpTools: false,
      proxyTools: ["Task"],
      autoContinueIncompleteTurns: false,
    }).languageModel(modelId)
    const tools = [
      { type: "function", name: "task", description: "Delegate work", inputSchema: { type: "object", properties: {} } },
    ]
    for (let step = 1; step <= 3; step++) {
      const response = await model.doStream({
        prompt,
        tools,
        ...(agent ? { providerOptions: { "claude-code": { opencodeAgent: agent.name } } } : {}),
      } as any)
      const parts: any[] = []
      for await (const part of response.stream) parts.push(part)
      finishes.push(onlyFinish(parts))
      readingAfter.push(frozenContextUsage(sk, SESSION)?.cache_read_input_tokens)
      const call = parts.find((part) => part.type === "tool-call")
      if (!call) break
      prompt.push(
        { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: call.toolName, input: JSON.parse(call.input) }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: call.toolName, output: { type: "text", value: `result ${step}` } }] },
      )
    }
    return { finishes, readingAfter }
  } finally {
    for (const call of getPendingProxyCalls(sk)) {
      resolvePendingProxyCallById(call.toolCallId, { kind: "text", text: "test cleanup" })
    }
    deleteActiveProcess(sk)
    rmSync(fake.cwd, { recursive: true, force: true })
  }
}

const promptOf = (usage: Record<string, number>) =>
  (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)

test("a first turn's later parked steps repeat its first step's reading, never their own live context", async () => {
  const usages: [Record<string, number>, Record<string, number>, Record<string, number>] = [
    { input_tokens: 5, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 1_000, output_tokens: 50 },
    { input_tokens: 6, cache_read_input_tokens: 120_000, cache_creation_input_tokens: 2_000, output_tokens: 60 },
    { input_tokens: 7, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 500, output_tokens: 70 },
  ]
  const { finishes, readingAfter } = await runTwoStepTurn(createFakeTwoStepCli(usages), "claude-opus-5-5")

  assert.deepEqual(finishes.map((finish) => finish.finishReason.unified), ["tool-calls", "tool-calls", "stop"])
  // Step 1: its own call, as cache read with no output, and recorded.
  assert.equal(finishes[0].usage.inputTokens.total, promptOf(usages[0]))
  assert.equal(finishes[0].usage.inputTokens.cacheRead, promptOf(usages[0]))
  assert.equal(finishes[0].usage.outputTokens.total, 0)
  // Step 2: the first step's reading again, not its own 122,006.
  assert.equal(finishes[1].usage.inputTokens.total, promptOf(usages[0]))
  assert.equal(finishes[1].usage.outputTokens.total, 0)
  // The answer: the last call's real context, which then becomes the reading.
  assert.equal(finishes[2].usage.inputTokens.total, promptOf(usages[2]))
  assert.equal(finishes[2].usage.outputTokens.total, 180)
  assert.deepEqual(readingAfter, [promptOf(usages[0]), promptOf(usages[0]), promptOf(usages[2])])
})

test("a first turn whose first parked step is over half of a 200,000 window reports nothing on every parked step", async () => {
  const usages: [Record<string, number>, Record<string, number>, Record<string, number>] = [
    { input_tokens: 5, cache_read_input_tokens: 110_000, cache_creation_input_tokens: 1_000, output_tokens: 50 },
    { input_tokens: 6, cache_read_input_tokens: 130_000, cache_creation_input_tokens: 2_000, output_tokens: 60 },
    { input_tokens: 7, cache_read_input_tokens: 150_000, cache_creation_input_tokens: 500, output_tokens: 70 },
  ]
  const { finishes, readingAfter } = await runTwoStepTurn(createFakeTwoStepCli(usages), "claude-haiku-4-5")

  assert.deepEqual(finishes.map((finish) => finish.finishReason.unified), ["tool-calls", "tool-calls", "stop"])
  assert.equal(finishes[0].usage.inputTokens.total, 0)
  assert.equal(finishes[1].usage.inputTokens.total, 0)
  assert.equal(finishes[2].usage.inputTokens.total, promptOf(usages[2]))
  assert.deepEqual(readingAfter, [undefined, undefined, promptOf(usages[2])])
})

test("a first turn is bounded by the window opencode has, a user limit included, not the built-in one", async () => {
  // The operator gave Opus 5.5 a 200,000-token limit (h #g336), so opencode
  // 2.5.1 compacts at 170,000 and opencode 1.19.4 at 168,000. A 180,005 first
  // call is under half of the built-in 1,000,000 but over both ceilings:
  // reported, it compacts with the call parked (h #g225).
  beginUserModelLimitPass()
  withUserModelLimit(
    { context: 1_000_000, output: 128_000 },
    { "claude-opus-5-5": { limit: { context: 200_000 } } },
    "claude-opus-5-5",
  )
  const usages: [Record<string, number>, Record<string, number>, Record<string, number>] = [
    { input_tokens: 5, cache_read_input_tokens: 179_000, cache_creation_input_tokens: 1_000, output_tokens: 50 },
    { input_tokens: 6, cache_read_input_tokens: 185_000, cache_creation_input_tokens: 2_000, output_tokens: 60 },
    { input_tokens: 7, cache_read_input_tokens: 190_000, cache_creation_input_tokens: 500, output_tokens: 70 },
  ]
  try {
    const { finishes } = await runTwoStepTurn(createFakeTwoStepCli(usages), "claude-opus-5-5")
    assert.equal(finishes[0].usage.inputTokens.total, 0)
    assert.equal(finishes[1].usage.inputTokens.total, 0)
    assert.equal(finishes[2].usage.inputTokens.total, promptOf(usages[2]))
  } finally {
    _resetUserModelLimitsForTests()
  }
})

test("a first turn is bounded by the window of opencode's model, not a forced one", async () => {
  // opencode runs this session on Haiku 4.5 (200,000) and compacts against
  // that, while the agent's `forceModel` serves it on Opus 5.5 (1,000,000).
  setAgentRegistry({ probe: { mode: "subagent", forceModel: "claude-opus-5-5" } })
  const usages: [Record<string, number>, Record<string, number>, Record<string, number>] = [
    { input_tokens: 5, cache_read_input_tokens: 179_000, cache_creation_input_tokens: 1_000, output_tokens: 50 },
    { input_tokens: 6, cache_read_input_tokens: 185_000, cache_creation_input_tokens: 2_000, output_tokens: 60 },
    { input_tokens: 7, cache_read_input_tokens: 190_000, cache_creation_input_tokens: 500, output_tokens: 70 },
  ]
  try {
    const { finishes } = await runTwoStepTurn(createFakeTwoStepCli(usages), "claude-haiku-4-5", {
      name: "probe",
      servedModelId: "claude-opus-5-5",
    })
    assert.deepEqual(finishes.map((finish) => finish.finishReason.unified), ["tool-calls", "tool-calls", "stop"])
    assert.equal(finishes[0].usage.inputTokens.total, 0)
    assert.equal(finishes[1].usage.inputTokens.total, 0)
    assert.equal(finishes[2].usage.inputTokens.total, promptOf(usages[2]))
  } finally {
    setAgentRegistry({})
  }
})

test("a call carrying server-side iterations reports its last iteration's context", () => {
  const lastCall = {
    input_tokens: 10,
    cache_read_input_tokens: 90_000,
    cache_creation_input_tokens: 400,
    output_tokens: 300,
    iterations: [
      { input_tokens: 5, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 400, output_tokens: 100 },
      { input_tokens: 3, cache_read_input_tokens: 90_500, cache_creation_input_tokens: 20, output_tokens: 200 },
    ],
  }
  const turnTotal = {
    input_tokens: 25,
    cache_read_input_tokens: 270_000,
    cache_creation_input_tokens: 1_200,
    output_tokens: 999,
    iterations: [],
  }

  const usage = toUsage(lastCallContextUsage(lastCall, turnTotal))
  assert.equal(usage.inputTokens.total, 3 + 90_500 + 20)
  assert.equal(usage.inputTokens.cacheRead, 90_500)
  assert.equal(usage.inputTokens.cacheWrite, 20)
  assert.equal(usage.outputTokens.total, 999)

  // Nothing seen, or no result yet: the turn total goes through untouched.
  assert.equal(lastCallContextUsage(undefined, turnTotal), turnTotal)
  assert.equal(lastCallContextUsage(lastCall, undefined), undefined)
})
