import "./isolate.js"
import assert from "node:assert/strict"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, beforeEach, test } from "node:test"
import {
  KEEPALIVE_QUESTION,
  KEEPALIVE_TTL_ENV,
  _resetKeepaliveForTests,
  isKeepaliveScheduled,
  snapshotKeepalive,
} from "../src/cache-keepalive.js"
import { detectCliVersion } from "../src/cli-version.js"
import { createClaudeCode } from "../src/index.js"
import { OPENCODE_REQUEST_KIND_HEADER } from "../src/session-generate.js"
import { deleteActiveProcessAndWait, deleteClaudeSessionId, sessionKey } from "../src/session-manager.js"

// The keepalive's 1-hour TTL, shortened through its test seam: the first ping
// is due 0.9 of this after the turn's last call.
const TTL_MS = 1_500
const TURN_HANG_STOP_MS = 30_000
const POSIX_ONLY = process.platform === "win32" ? "the fake-CLI harness is POSIX-only" : false

const fixture = mkdtempSync(join(tmpdir(), "opencode-cache-keepalive-"))
const cliPath = join(fixture, "fake-claude.cjs")
const eventsPath = join(fixture, "events.jsonl")

// A CLI that writes a 1-hour cache on every call, answers side questions, and
// holds a turn whose message says SLOW for 2.5 seconds.
writeFileSync(cliPath, `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")
const record = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify({ ...event, at: Date.now() }) + "\\n")
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
if (process.argv.includes("--version")) {
  process.stdout.write("2.1.322\\n")
  process.exit(0)
}
if (process.argv.includes("--help")) {
  process.stdout.write("--plugin-dir <path>\\n")
  process.exit(0)
}
record({ type: "spawn" })
let turns = 0
const usage = {
  input_tokens: 2,
  cache_read_input_tokens: 11162,
  cache_creation_input_tokens: 84226,
  cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 84226 },
  output_tokens: 3,
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type === "control_request" && envelope.request?.subtype === "side_question") {
    record({ type: "side_question", question: envelope.request.question })
    emit({ type: "system", subtype: "control_request_progress", status: "started" })
    emit({
      type: "control_response",
      response: { subtype: "success", request_id: envelope.request_id, response: { response: "OK", synthetic: false } },
    })
    return
  }
  if (envelope.type !== "user") return
  turns++
  const text = JSON.stringify(envelope.message.content)
  record({ type: "turn", turn: turns })
  const answer = () => {
    emit({ type: "system", subtype: "init", session_id: "fake-keepalive-session", tools: [], mcp_servers: [] })
    emit({ type: "system", subtype: "status", status: "requesting" })
    emit({
      type: "assistant",
      session_id: "fake-keepalive-session",
      message: { id: "msg_" + turns, role: "assistant", stop_reason: "end_turn", usage, content: [{ type: "text", text: "Answer " + turns }] },
    })
    emit({ type: "result", subtype: "success", session_id: "fake-keepalive-session", is_error: false, usage })
    record({ type: "result", turn: turns })
  }
  if (text.includes("SLOW")) setTimeout(answer, 2_500)
  else answer()
})
`, { mode: 0o755 })

const modelId = "claude-test-cache-keepalive"

function conversation(affinity: string, cacheKeepalive: boolean | number) {
  writeFileSync(eventsPath, "")
  const sk = sessionKey(fixture, `${modelId}::tools::${affinity}::context=["claude-code","build"]`)
  const model = createClaudeCode({
    cliPath,
    cwd: fixture,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
    interactive: false,
    autoContinueIncompleteTurns: false,
    resumeAfterRestart: false,
    cacheKeepalive,
    hostApi: "v2",
  } as any).languageModel(modelId)
  const prompt: LanguageModelV3CallOptions["prompt"] = []
  // A request with no tools reads as a title request, which never spawns.
  const tools: LanguageModelV3CallOptions["tools"] = [
    { type: "function", name: "read", inputSchema: { type: "object", properties: {} } },
  ]
  const headers = (kind: string) => ({
    "x-session-affinity": affinity,
    "x-opencode-agent": "build",
    [OPENCODE_REQUEST_KIND_HEADER]: kind,
  })
  const run = async (options: LanguageModelV3CallOptions) => {
    const response = await model.doStream({ ...options, abortSignal: AbortSignal.timeout(TURN_HANG_STOP_MS) })
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of response.stream) parts.push(part)
    return parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
  }
  return {
    sk,
    events: () =>
      readFileSync(eventsPath, "utf8").trim().split("\n").filter(Boolean).map((line) =>
        JSON.parse(line) as { type: string; at: number; turn?: number; question?: string },
      ),
    async turn(text: string) {
      prompt.push({ role: "user", content: [{ type: "text", text }] })
      const reply = await run({ prompt: [...prompt], tools, headers: headers("primary") })
      prompt.push({ role: "assistant", content: [{ type: "text", text: reply }] })
      return reply
    },
    generate(text: string) {
      return run({
        prompt: [...prompt, { role: "user", content: [{ type: "text", text }] }],
        tools,
        headers: headers("generate"),
      })
    },
    async cleanup() {
      await deleteActiveProcessAndWait(sk)
      deleteClaudeSessionId(sk)
    },
  }
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

before(async () => {
  process.env[KEEPALIVE_TTL_ENV] = String(TTL_MS)
  if (POSIX_ONLY) return
  for (let attempt = 1; attempt <= 4; attempt++) {
    if (await detectCliVersion(cliPath)) return
  }
  throw new Error("the fake CLI never answered --version")
})

beforeEach(() => _resetKeepaliveForTests())

after(() => {
  delete process.env[KEEPALIVE_TTL_ENV]
  rmSync(fixture, { recursive: true, force: true })
})

test("a served turn gets two side_question pings at 0.9 of the TTL, each restarting the clock", {
  skip: POSIX_ONLY,
  timeout: 60_000,
}, async () => {
  const chat = conversation("ses_keepalive", true)
  try {
    assert.equal(await chat.turn("Remember the codeword PELICAN."), "Answer 1")
    const turnEnd = chat.events().find((event) => event.type === "result")!.at
    assert.equal(isKeepaliveScheduled(chat.sk), true)
    assert.ok(
      await waitFor(() => chat.events().filter((event) => event.type === "side_question").length >= 2, 15_000),
      "two pings arrived",
    )
    const pings = chat.events().filter((event) => event.type === "side_question")
    assert.equal(pings[0].question, KEEPALIVE_QUESTION)
    assert.ok(pings[0].at - turnEnd >= TTL_MS * 0.9 - 150, `first ping ${pings[0].at - turnEnd} ms after the turn`)
    assert.ok(pings[1].at - pings[0].at >= TTL_MS * 0.9 - 150, `second ping ${pings[1].at - pings[0].at} ms after the first`)
    await sleep(TTL_MS * 2)
    assert.equal(chat.events().filter((event) => event.type === "side_question").length, 2, "the cap ends the stretch")
    assert.equal(chat.events().filter((event) => event.type === "turn").length, 1, "no ping became a turn")
    assert.equal(chat.events().filter((event) => event.type === "spawn").length, 1, "no ping spawned")
    assert.equal(snapshotKeepalive().sent, 2)
    assert.equal(isKeepaliveScheduled(chat.sk), false)
  } finally {
    await chat.cleanup()
  }
})

test("the next turn cancels a scheduled ping, and its own result schedules the next", {
  skip: POSIX_ONLY,
  timeout: 60_000,
}, async () => {
  const chat = conversation("ses_keepalive_cancel", true)
  try {
    await chat.turn("First.")
    assert.equal(isKeepaliveScheduled(chat.sk), true)
    // Held 2.5 s, past the first turn's due ping at 1.35 s.
    assert.equal(await chat.turn("SLOW second."), "Answer 2")
    const events = chat.events()
    const secondEnd = events.filter((event) => event.type === "result")[1].at
    assert.deepEqual(
      events.filter((event) => event.type === "side_question" && event.at < secondEnd),
      [],
      "no ping while the second turn ran",
    )
    assert.equal(
      snapshotKeepalive().skipped.find((row) => row.reason === "busy"),
      undefined,
      "cancelled by the turn, not skipped as busy",
    )
    assert.equal(isKeepaliveScheduled(chat.sk), true, "the second turn's result scheduled the next stretch")
    assert.ok(await waitFor(() => chat.events().some((event) => event.type === "side_question"), 10_000))
    const ping = chat.events().find((event) => event.type === "side_question")!
    assert.ok(ping.at - secondEnd >= TTL_MS * 0.9 - 150, "timed from the second turn")
  } finally {
    await chat.cleanup()
  }
})

test("an opencode warming ping counts toward the cap and restarts the clock", {
  skip: POSIX_ONLY,
  timeout: 60_000,
}, async () => {
  const chat = conversation("ses_keepalive_warming", 1)
  try {
    await chat.turn("First.")
    assert.equal(await chat.generate(KEEPALIVE_QUESTION), "OK")
    assert.equal(snapshotKeepalive().generate, 1)
    assert.equal(isKeepaliveScheduled(chat.sk), false, "a cap of one was reached by opencode's own ping")
    await sleep(TTL_MS * 1.5)
    assert.equal(
      chat.events().filter((event) => event.type === "side_question").length,
      1,
      "only opencode's ping went out",
    )
  } finally {
    await chat.cleanup()
  }
})

test("with the option off nothing is scheduled and nothing pings", {
  skip: POSIX_ONLY,
  timeout: 60_000,
}, async () => {
  const chat = conversation("ses_keepalive_off", false)
  try {
    await chat.turn("First.")
    assert.equal(isKeepaliveScheduled(chat.sk), false)
    await sleep(TTL_MS * 1.5)
    assert.deepEqual(chat.events().filter((event) => event.type === "side_question"), [])
  } finally {
    await chat.cleanup()
  }
})
