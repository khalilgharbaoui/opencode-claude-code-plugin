/**
 * opencode's instruction updates survive a bounded replay (h #g338).
 *
 * opencode 2 builds the system prompt from the instruction values a session had
 * when it started (or when its last compaction ended) and sends every change
 * since as a `<system-update>` message. A session started on the Plan agent
 * therefore carries "You are in Plan mode" in its system prompt for its whole
 * life, and the switch away from Plan is one small update. The replay a fresh
 * Claude session gets is capped at MAX_REPLAY_TOTAL_CHARS and drops the oldest
 * messages first, so on a long session it dropped that update and kept the
 * system prompt: the session refused to act for several messages while the
 * turn's agent was `director` (seen 2026-12-05 and 2026-12-08).
 *
 * This file uses only exports that existed before the fix, so it runs against
 * the old code too, where every case below fails on its assertions.
 *
 * Usage: npx tsx --test test/replay-instruction-updates.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { _resetServedConversations } from "../src/conversation-gap.js"
import { createClaudeCode } from "../src/index.js"
import {
  compactConversationHistory,
  getClaudeUserMessage,
  MAX_REPLAY_TOTAL_CHARS,
} from "../src/message-builder.js"
import { deleteClaudeSessionId, killAllActiveProcesses, sessionKey } from "../src/session-manager.js"

const p = (messages: unknown[]) => messages as any
const u = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const a = (text: string) => ({
  role: "assistant" as const,
  content: [{ type: "text" as const, text }],
})

// opencode 2.5.1's own texts: the Plan agent's `core/agent` instruction, which
// renders `active` into the system prompt and `inactive` as the update sent
// when the session leaves the Plan agent.
const PLAN_ACTIVE =
  "You are in Plan mode. Discuss the plan with the user directly in the conversation.\n\n" +
  "You remain in Plan mode until the user switches agents. If the user asks you to implement " +
  "changes, do not do so. Tell them they need to switch agents."
const PLAN_INACTIVE =
  "You are no longer the Plan agent, so you are NO LONGER in Plan mode. The previous Plan " +
  "restrictions no longer apply. Any Plan mode instructions from earlier in this conversation " +
  "are no longer active."

/** opencode's `wrapSystemUpdate`: one user message, one text part. */
const update = (text: string) => u(`<system-update>\n${text}\n</system-update>`)

/** Enough exchanges after `head` that the replay has to drop `head`. */
function longThread(head: unknown[], exchanges = 120): unknown[] {
  const messages = [...head]
  for (let i = 0; i < exchanges; i++) {
    messages.push(u(`question ${i} ${"q".repeat(1_200)}`))
    messages.push(a(`answer ${i} ${"r".repeat(1_200)}`))
  }
  return messages
}

// ---------------------------------------------------------------------------
// The replay on its own
// ---------------------------------------------------------------------------

test("an instruction update the replay would drop is kept, in order, after the omitted line", () => {
  const prompt = longThread([
    u("PLAN THIS FIRST"),
    a("Here is the plan."),
    update(PLAN_INACTIVE),
    u("go, you are the director now"),
  ])
  prompt.push(u("current"))

  const history = compactConversationHistory(p(prompt))!
  assert.match(history, /^\[\d+ earlier messages omitted: the replay is capped at 180000 characters\]/)
  assert.doesNotMatch(history, /PLAN THIS FIRST/, "the oldest ordinary message is what goes")
  assert.doesNotMatch(history, /go, you are the director now/)
  assert.ok(history.includes(`User: <system-update>\n${PLAN_INACTIVE}\n</system-update>`), history.slice(0, 600))
  assert.match(history, /answer 119 /, "the newest message is kept")

  // Older than everything kept: after the omitted line, before the kept stretch.
  const at = history.indexOf(PLAN_INACTIVE)
  assert.ok(at < history.indexOf("question "), "ahead of the kept messages")
  assert.match(history, /\[Kept from those messages, in order: the instruction update opencode sent after the system prompt\]/)

  // The omitted count no longer counts the update it shows.
  const omitted = Number(/^\[(\d+) earlier/.exec(history)![1])
  const total = prompt.length - 1 // the current message is sent on its own
  const shown = (history.match(/\n\nUser: |\n\nAssistant: /g) ?? []).length
  assert.equal(omitted + shown, total, `${omitted} omitted + ${shown} shown`)
})

test("several updates keep their order and an ordinary message never joins them", () => {
  const prompt = longThread([
    update("Today's date is now: Tue Dec 01 2026"),
    u("an ordinary message that mentions <system-update> in passing"),
    update(PLAN_INACTIVE),
    u(`<system-update>\nnot opencode's: text after the tag\n</system-update> and more`),
    update("The Code Mode tool catalog has changed."),
  ])
  prompt.push(u("current"))

  const history = compactConversationHistory(p(prompt))!
  const date = history.indexOf("Today's date is now")
  const plan = history.indexOf(PLAN_INACTIVE)
  const catalog = history.indexOf("The Code Mode tool catalog has changed.")
  assert.ok(date > 0 && plan > date && catalog > plan, `${date} < ${plan} < ${catalog}`)
  assert.doesNotMatch(history, /in passing/)
  assert.doesNotMatch(history, /not opencode's/)
  assert.match(history, /the 3 instruction updates opencode sent/)
})

test("a dcp reference after an update does not hide it", () => {
  const prompt = longThread([
    u(`<system-update>\n${PLAN_INACTIVE}\n</system-update>\n@41@`),
    {
      role: "user",
      content: [
        { type: "text", text: "<system-update>\nToday's date is now: Fri Dec 04 2026\n</system-update>" },
        { type: "text", text: "<dcp-message-id>m0042</dcp-message-id>" },
      ],
    },
  ])
  prompt.push(u("current"))
  const history = compactConversationHistory(p(prompt))!
  assert.ok(history.includes(PLAN_INACTIVE), history.slice(0, 600))
  assert.ok(history.includes("Today's date is now: Fri Dec 04 2026"))
})

/** Everything ahead of the first kept ordinary message. */
const keptHead = (history: string): string =>
  history.slice(0, history.search(/\n\n(?:User: question|Assistant: answer) /))

// The instruction-file diffs opencode sends reach 389,000 characters in one
// update on this machine (h #g338), so an update is clipped like any message.
test("a huge update is clipped in the middle and the small one beside it stays whole", () => {
  const diff = `The instructions from /home/AGENTS.md changed. Here's the diff:\n${"+ a new rule\n".repeat(30_000)}END OF DIFF`
  const prompt = longThread([update(diff), update(PLAN_INACTIVE)])
  prompt.push(u("current"))

  const head = keptHead(compactConversationHistory(p(prompt))!)
  assert.ok(head.length < 5_000, `the diff does not ride along whole (${head.length})`)
  assert.match(head, /The instructions from \/home\/AGENTS\.md changed/, "its start survives")
  assert.match(head, /END OF DIFF\n<\/system-update>/, "and its end")
  assert.match(head, /chars omitted/)
  assert.ok(head.includes(`<system-update>\n${PLAN_INACTIVE}\n</system-update>`))
})

test("many updates share their own budget, and past it the oldest go", () => {
  const many = Array.from({ length: 150 }, (_, i) =>
    update(`update ${String(i).padStart(3, "0")} ${"u".repeat(900)}`),
  )
  const prompt = longThread(many)
  prompt.push(u("current"))

  const history = compactConversationHistory(p(prompt))!
  const head = keptHead(history)
  assert.ok(head.length <= 40_000 + 400, `the kept updates stay within their budget (${head.length})`)
  assert.ok(history.length <= MAX_REPLAY_TOTAL_CHARS + 40_000 + 400, `bounded (${history.length})`)
  assert.match(head, /update 149 /, "the newest update is kept")
  assert.doesNotMatch(head, /update 000 /, "the oldest is what goes")
  // Each shares the budget evenly, never below 400 characters.
  const kept = head.match(/User: <system-update>/g)?.length ?? 0
  assert.ok(kept >= 80 && kept < 150, `${kept} kept`)
  const omitted = Number(/^\[(\d+) earlier/.exec(history)![1])
  assert.ok(omitted >= 150 - kept, "the dropped updates are counted as omitted")
})

test("nothing changes for a replay under the cap, or for one with no updates", () => {
  const short = [u("one"), a("A1"), update(PLAN_INACTIVE), u("two"), a("A2"), u("current")]
  const history = compactConversationHistory(p(short))!
  assert.doesNotMatch(history, /omitted|Kept from those messages/)
  assert.ok(history.includes(PLAN_INACTIVE), "under the cap it is rendered where it was, like any message")
  assert.ok(history.indexOf(PLAN_INACTIVE) > history.indexOf("A1"))

  const plain = longThread([u("first")])
  plain.push(u("current"))
  const bounded = compactConversationHistory(p(plain))!
  assert.doesNotMatch(bounded, /Kept from those messages/)
  assert.match(
    bounded,
    /^\[\d+ earlier messages omitted: the replay is capped at 180000 characters\]\n\n(?:User: question|Assistant: answer) /,
  )
})

test("the missed stretch a reused session gets keeps the update the same way", () => {
  const prompt = longThread([u("first"), a("A1"), update(PLAN_INACTIVE), u("go")])
  prompt.push(u("current"))
  const out = JSON.parse(getClaudeUserMessage(p(prompt), false, { missed: p(prompt.slice(2, -1)) }))
  const missed = out.message.content.map((b: any) => b.text).join("\n")
  assert.match(missed, /<missed_conversation>/)
  assert.match(missed, /earlier messages omitted/)
  assert.ok(missed.includes(PLAN_INACTIVE), missed.slice(0, 600))
})

// ---------------------------------------------------------------------------
// Through a real doStream: a session that started on the Plan agent
// ---------------------------------------------------------------------------

const POSIX_ONLY = process.platform === "win32" ? "the fake-CLI harness is POSIX-only" : false
const E2E = { timeout: 60_000, skip: POSIX_ONLY } as const

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-instr-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const record = join(cwd, "spawns.jsonl")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")
if (process.argv.includes("--version")) {
  console.log("2.1.258")
  process.exit(0)
}
const args = process.argv.slice(2)
const at = args.indexOf("--append-system-prompt-file")
const systemPrompt = at >= 0 ? fs.readFileSync(args[at + 1], "utf8") : ""
const emit = (message) => console.log(JSON.stringify(message))
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type !== "user") return
  fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify({
    pid: process.pid, argv: args, systemPrompt, stdin: line,
  }) + "\\n")
  emit({ type: "assistant", session_id: "session-" + process.pid, message: {
    role: "assistant", stop_reason: "end_turn",
    content: [{ type: "text", text: "answered by " + process.pid }],
  } })
  emit({ type: "result", subtype: "success", session_id: "session-" + process.pid,
    is_error: false, usage: { input_tokens: 1, output_tokens: 1 } })
})
`,
    { mode: 0o755 },
  )
  const modelId = "claude-haiku-4-5"
  const provider = createClaudeCode({
    cwd,
    cliPath,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
    interactive: false,
    autoContinueIncompleteTurns: false,
    resumeAfterRestart: false,
  })
  const keyFor = (agent: string) =>
    sessionKey(cwd, `${modelId}::tools::conversation::context=["claude-code","${agent}"]`)
  // The system prompt opencode sends for every turn of a session that started
  // on the Plan agent: its initial instruction values, the Plan text included,
  // whatever agent the turn runs under.
  const system = { role: "system", content: `You are an AI agent running in OpenCode.\n\n${PLAN_ACTIVE}` }
  const turn = async (agent: string, messages: unknown[]) => {
    const options: LanguageModelV3CallOptions = {
      tools: [{ type: "function", name: "read", inputSchema: { type: "object" } }],
      providerOptions: {
        "claude-code": { opencodeSessionID: "conversation", opencodeAgent: agent },
      },
      prompt: p([system, ...messages]),
    }
    const response = await provider.languageModel(modelId).doStream(options)
    for await (const part of response.stream) {
      if (part.type === "error") throw part.error
    }
  }
  const spawns = (): Array<{ pid: number; argv: string[]; systemPrompt: string; stdin: string }> =>
    existsSync(record)
      ? readFileSync(record, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : []
  const cleanup = () => {
    killAllActiveProcesses()
    for (const agent of ["plan", "director", "build"]) deleteClaudeSessionId(keyFor(agent))
    _resetServedConversations()
    rmSync(cwd, { recursive: true, force: true })
  }
  return { turn, spawns, cleanup }
}

const envelopeText = (stdin: string): string =>
  JSON.parse(stdin).message.content.map((b: any) => b.text ?? "").join("\n")

test("a fresh claude session for another agent is told the session left Plan mode", E2E, async () => {
  _resetServedConversations()
  const f = fixture()
  try {
    // The session started on the Plan agent, left it, and ran long enough
    // that a replay can no longer hold its start.
    await f.turn("plan", [u("plan the reel")])
    const thread = longThread([
      u("plan the reel"),
      a("Here is the plan."),
      update(PLAN_INACTIVE),
      u("you are the director now, go"),
    ])
    // A new agent key with no Claude session: the thread is replayed.
    await f.turn("director", [...thread, u("now edit the file")])

    const [, director] = f.spawns()
    assert.ok(director, "the director turn spawned its own claude")
    assert.ok(director.systemPrompt.includes(PLAN_ACTIVE), "opencode's system prompt is forwarded as it came")
    const sent = envelopeText(director.stdin)
    assert.match(sent, /<conversation_history>/)
    assert.match(sent, /earlier messages omitted/)
    assert.doesNotMatch(sent, /plan the reel/, "the replay is still bounded")
    assert.ok(sent.includes(PLAN_INACTIVE), "the update that ends Plan mode reaches the new session")
    assert.ok(sent.indexOf(PLAN_INACTIVE) < sent.indexOf("now edit the file"))
  } finally {
    f.cleanup()
  }
})

test("a reused session that missed a long stretch is told the session left Plan mode", E2E, async () => {
  _resetServedConversations()
  const f = fixture()
  try {
    await f.turn("build", [u("one")])
    // Under another agent the session switched to Plan, then back out of it,
    // and ran long while the build process sat idle.
    const away = longThread([
      a("A1"),
      u("let us plan"),
      update(PLAN_ACTIVE),
      a("planning"),
      update(PLAN_INACTIVE),
      u("go"),
    ])
    await f.turn("plan", [u("one"), a("A1"), u("let us plan")])
    await f.turn("build", [u("one"), ...away, u("now build it")])

    const sent = f.spawns()
    const build = sent[sent.length - 1]
    assert.equal(build.pid, sent[0].pid, "the build process was reused")
    const text = envelopeText(build.stdin)
    assert.match(text, /<missed_conversation>/)
    assert.match(text, /earlier messages omitted/)
    const on = text.indexOf(PLAN_ACTIVE)
    const off = text.indexOf(PLAN_INACTIVE)
    assert.ok(on >= 0 && off > on, `both updates, in order (${on}, ${off})`)
  } finally {
    f.cleanup()
  }
})
