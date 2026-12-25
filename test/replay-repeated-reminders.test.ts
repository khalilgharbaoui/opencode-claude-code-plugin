/**
 * A replay keeps one copy of an opencode-dcp reminder, the newest (h #g365).
 *
 * dcp anchors its reminders into messages, so a long thread replayed as text
 * carried the same block dozens of times: 15% of every replay that reached the
 * cap, measured over 31 of them, in place of older conversation. It also sat at
 * the end of clipped messages, the part the clip keeps for the reply's own
 * ending.
 *
 * Usage: npx tsx --test test/replay-repeated-reminders.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { _resetServedConversations } from "../src/conversation-gap.js"
import { createClaudeCode } from "../src/index.js"
import { getClaudeUserMessage, MAX_REPLAY_TOTAL_CHARS } from "../src/message-builder.js"
import { deleteClaudeSessionId, killAllActiveProcesses, sessionKey } from "../src/session-manager.js"

const p = (messages: unknown[]) => messages as any
const u = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const a = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })

const reminder = (body: string) => `<dcp-system-reminder>\n${body}\n</dcp-system-reminder>`
const LIMIT = reminder(`LIMIT NOTICE ${"compress now. ".repeat(70)}`)
const TURN = reminder(`TURN NOTICE ${"evaluate the thread. ".repeat(25)}`)

const count = (text: string, needle: string) => text.split(needle).length - 1

/** The replay block of the envelope, and everything after it. */
function sent(messages: unknown[], opts: Record<string, unknown> = { dropRepeatedReminders: true }) {
  const blocks = JSON.parse(getClaudeUserMessage(p(messages), true, opts)).message.content
  const [replay, ...rest] = blocks.map((block: any) => block.text as string)
  return { replay: replay as string, current: rest.join("\n") }
}

test("a repeated reminder stays once in a replay, in the newest message that carries it", () => {
  const { replay } = sent([
    u(`first question\n\n${LIMIT}`),
    a(`first answer\n\n${TURN}`),
    u(`second question\n\n${LIMIT}`),
    a(`second answer\n\n${TURN}`),
    u("now"),
  ])
  assert.equal(count(replay, "LIMIT NOTICE"), 1)
  assert.equal(count(replay, "TURN NOTICE"), 1)
  assert.ok(replay.indexOf("LIMIT NOTICE") > replay.indexOf("second question"))
  assert.ok(replay.indexOf("TURN NOTICE") > replay.indexOf("second answer"))
  for (const text of ["first question", "first answer", "second question", "second answer"]) {
    assert.ok(replay.includes(text), `${text} is still there`)
  }
})

test("only an exact repeat goes: a reminder with other words stays", () => {
  const { replay } = sent([
    u(`one\n\n${reminder("compress m1 to m4")}`),
    a("ok"),
    u(`two\n\n${reminder("compress m1 to m9")}`),
    a("ok"),
    u("now"),
  ])
  assert.ok(replay.includes("compress m1 to m4"))
  assert.ok(replay.includes("compress m1 to m9"))
})

test("a repeat inside one message goes too, and a message that held nothing else leaves the replay", () => {
  const { replay } = sent([
    u("question"),
    { role: "assistant", content: [{ type: "text", text: LIMIT }] },
    u("again"),
    a(`${LIMIT}\nanswer\n${LIMIT}`),
    u("now"),
  ])
  assert.equal(count(replay, "LIMIT NOTICE"), 1)
  assert.ok(replay.indexOf("LIMIT NOTICE") > replay.indexOf("answer"), "the later copy is the one kept")
  assert.equal(count(replay, "Assistant: "), 1, "no empty entry is left behind")
})

test("a reminder quoted in a tool result, opencode's updates and its own reminders are not touched", () => {
  const update = "<system-update>\nToday's date is now 2026-12-23.\n</system-update>"
  const own = "<system-reminder>stay in plan mode</system-reminder>"
  const read = (id: string) => [
    { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "read", input: {} }] },
    {
      role: "tool",
      content: [{ type: "tool-result", toolCallId: id, toolName: "read", output: { type: "text", value: TURN } }],
    },
  ]
  const { replay } = sent([
    u(update), u(own), ...read("r1"), u(update), u(own), ...read("r2"), a(`done\n\n${TURN}`), u("now"),
  ])
  assert.equal(count(replay, "TURN NOTICE"), 3, "two tool results and the one anchored copy")
  assert.equal(count(replay, update), 2)
  assert.equal(count(replay, own), 2)
})

test("a clipped reply keeps its own ending where a repeated reminder used to sit", () => {
  const ending = `CONCLUSION START ${"because of the gate. ".repeat(50)}CONCLUSION END`
  const messages = [
    u("review it"),
    a(`${"tool output ".repeat(400)}\n${ending}\n\n${LIMIT}`),
    ...Array.from({ length: 4 }, (_, i) => [u(`question ${i}`), a(`answer ${i}\n\n${LIMIT}`)]).flat(),
    u("now"),
  ]
  assert.ok(sent(messages).replay.includes(ending), "the whole ending survives the clip")
  assert.ok(!sent(messages, {}).replay.includes(ending), "with the copies left in, it did not")
})

test("a replay at the cap reaches further back", () => {
  const messages = Array.from({ length: 300 }, (_, i) => [
    u(`question ${i}. ${"x".repeat(400)}\n\n${TURN}`),
    a(`answer ${i}. ${"y".repeat(400)}\n\n${LIMIT}`),
  ]).flat()
  messages.push(u("now"))
  const omitted = (replay: string) => Number(/\[(\d+) earlier messages omitted/.exec(replay)?.[1])
  const before = sent(messages, {}).replay
  const after = sent(messages).replay
  assert.ok(omitted(after) < omitted(before) - 100, `${omitted(before)} omitted before, ${omitted(after)} after`)
  assert.ok(after.length <= MAX_REPLAY_TOTAL_CHARS + 1_000)
})

test("off, and on an ordinary turn, nothing changes", () => {
  const messages = [u(`old\n\n${LIMIT}`), a(`sure\n\n${LIMIT}`), u(`current\n\n${LIMIT}`)]
  assert.equal(count(sent(messages, { dropRepeatedReminders: false }).replay, "LIMIT NOTICE"), 2)
  assert.equal(
    getClaudeUserMessage(p(messages), false, { dropRepeatedReminders: true }),
    getClaudeUserMessage(p(messages), false, {}),
  )
  assert.equal(count(sent(messages).current, "LIMIT NOTICE"), 1, "the current message goes out whole")
})

test("the messages a session missed get the same treatment", () => {
  const missed = [u(`elsewhere\n\n${LIMIT}`), a(`done there\n\n${LIMIT}`)]
  const messages = [u("start"), a("ok"), ...missed, u("back here")]
  const text = (opts: Record<string, unknown>) =>
    JSON.parse(getClaudeUserMessage(p(messages), false, { missed: p(missed), ...opts })).message.content[0].text
  assert.equal(count(text({ dropRepeatedReminders: true }), "LIMIT NOTICE"), 1)
  assert.equal(count(text({}), "LIMIT NOTICE"), 2)
})

// Through a real doStream: the option reaches the envelope, and is on unless set.
const E2E = {
  timeout: 60_000,
  skip: process.platform === "win32" ? "the fake-CLI harness is POSIX-only" : false,
} as const

test("on by default through the provider, and dropRepeatedReminders: false replays every copy", E2E, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-reminders-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const record = join(cwd, "stdin.jsonl")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
if (process.argv.includes("--version")) {
  console.log("2.1.258")
  process.exit(0)
}
const emit = (message) => console.log(JSON.stringify(message))
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return
  require("node:fs").appendFileSync(${JSON.stringify(record)}, line + "\\n")
  emit({ type: "assistant", session_id: "s-" + process.pid, message: {
    role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }],
  } })
  emit({ type: "result", subtype: "success", session_id: "s-" + process.pid,
    is_error: false, usage: { input_tokens: 1, output_tokens: 1 } })
})
`,
    { mode: 0o755 },
  )
  const modelId = "claude-haiku-4-5"
  const affinities = ["reminders-default", "reminders-off"]
  const turn = async (affinity: string, settings: { dropRepeatedReminders?: boolean }) => {
    const provider = createClaudeCode({
      cwd,
      cliPath,
      bridgeOpencodeMcp: false,
      proxyOpencodeMcpTools: false,
      proxyTools: [],
      interactive: false,
      resumeAfterRestart: false,
      ...settings,
    })
    const { stream } = await provider.languageModel(modelId).doStream({
      tools: [{ type: "function", name: "read", inputSchema: { type: "object" } }],
      providerOptions: { "claude-code": { opencodeSessionID: affinity, opencodeAgent: "build" } },
      prompt: p([
        { role: "system", content: "You are an AI agent running in OpenCode." },
        u(`first\n\n${LIMIT}`), a(`second\n\n${LIMIT}`), u("now"),
      ]),
    })
    for await (const part of stream) if (part.type === "error") throw part.error
  }
  try {
    await turn(affinities[0], {})
    await turn(affinities[1], { dropRepeatedReminders: false })
    const envelopes = readFileSync(record, "utf8").split("\n").filter(Boolean)
    assert.equal(envelopes.length, 2)
    for (const envelope of envelopes) assert.match(envelope, /<conversation_history>/)
    assert.deepEqual(envelopes.map((envelope) => count(envelope, "LIMIT NOTICE")), [1, 2])
  } finally {
    killAllActiveProcesses()
    for (const affinity of affinities) {
      deleteClaudeSessionId(sessionKey(cwd, `${modelId}::tools::${affinity}::context=["claude-code","build"]`))
    }
    _resetServedConversations()
    rmSync(cwd, { recursive: true, force: true })
  }
})
