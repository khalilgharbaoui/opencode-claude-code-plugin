/**
 * A replayed turn sends every message once (h #g362).
 *
 * The replay a fresh Claude session gets used to hold everything but the
 * prompt's last message, while the current message is everything after the last
 * reply. Whatever else followed that reply went out twice, the copy in the
 * replay clipped at 12,000 characters. After a compaction on opencode 2 that
 * was the whole `<conversation-checkpoint>`, in a history block of its own
 * (measured on opencode 2.6.7, h #g361); a message whose turn failed before it
 * was answered, an instruction update and an opencode-side tool result went
 * the same way on both majors.
 *
 * Usage: npx tsx --test test/replay-current-message.test.ts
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
  MAX_REPLAY_RECENT_MESSAGE_CHARS,
} from "../src/message-builder.js"
import { deleteClaudeSessionId, killAllActiveProcesses, sessionKey } from "../src/session-manager.js"

const p = (messages: unknown[]) => messages as any
const u = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }] })
const a = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] })

/** The text blocks of a replayed envelope, in order. */
const replayed = (messages: unknown[]): string[] =>
  JSON.parse(getClaudeUserMessage(p(messages), true, { cliToolCallIds: new Set() })).message.content.map(
    (block: any) => {
      assert.equal(block.type, "text", "a replay renders everything but attachments as text")
      return block.text
    },
  )
const count = (texts: string[], needle: string): number => texts.join("\n").split(needle).length - 1

// opencode 2's `to-llm-message.ts` shape, shortened.
const checkpoint = (summary: string) =>
  u(`<conversation-checkpoint>\n<summary>\n${summary}\n</summary>\n</conversation-checkpoint>`)

test("a compaction checkpoint and the message after it go out once, with no history block", () => {
  // Longer than the replay keeps of one message, so a copy that had been
  // through the replay would have lost its middle.
  const summary = `GOAL\n${"detail ".repeat(3_000)}MIDDLE${" detail".repeat(3_000)}\nNEXT`
  assert.ok(summary.length > MAX_REPLAY_RECENT_MESSAGE_CHARS)
  const messages = [checkpoint(summary), u("what is next?")]
  assert.equal(compactConversationHistory(p(messages)), null, "nothing came before the current message")
  assert.deepEqual(replayed(messages), [checkpoint(summary).content[0].text, "what is next?"])
})

test("a message that was never answered is sent once, beside the one that follows it", () => {
  const texts = replayed([u("first"), a("A1"), u("the turn that failed"), u("try again")])
  assert.equal(texts.length, 3)
  assert.match(texts[0], /User: first\n\nAssistant: A1\n/)
  assert.doesNotMatch(texts[0], /the turn that failed|try again/)
  assert.deepEqual(texts.slice(1), ["the turn that failed", "try again"])
})

test("an instruction update after the last reply arrives once and whole, one before it stays in the replay", () => {
  const rule = `rule ${"r".repeat(MAX_REPLAY_RECENT_MESSAGE_CHARS)}`
  const update = (text: string) => u(`<system-update>\n${text}\n</system-update>`)
  const texts = replayed([u("first"), update("EARLIER RULE"), a("A1"), update(rule), u("go")])
  assert.equal(count(texts, "EARLIER RULE"), 1)
  assert.match(texts[0], /EARLIER RULE/)
  assert.equal(count(texts, rule), 1, "not clipped")
  assert.equal(count(texts, "<system-update>"), 2)
  assert.deepEqual(texts.slice(1), [update(rule).content[0].text, "go"])
})

test("a tool result after the last reply goes out once, as text, under its call", () => {
  const messages = [
    u("ask the subagent"),
    {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "call_1", toolName: "task", input: { prompt: "look" } }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_1",
          toolName: "task",
          output: { type: "text", value: "SUBAGENT ANSWER" },
        },
      ],
    },
    u("summarize it"),
  ]
  const texts = replayed(messages)
  assert.equal(count(texts, "SUBAGENT ANSWER"), 1)
  assert.match(texts[0], /\[tool_use:task\(/, "the replay ends on the call")
  assert.match(texts[1], /^<opencode_tool_result tool="task">\nSUBAGENT ANSWER\n/)
  assert.equal(texts[2], "summarize it")

  // A fresh session issued no call, whatever the caller believes is parked,
  // and the replay no longer holds a second copy to fall back on.
  for (const cliToolCallIds of [undefined, new Set(["call_1"])]) {
    const blocks = JSON.parse(getClaudeUserMessage(p(messages), true, { cliToolCallIds })).message.content
    assert.ok(blocks.every((block: any) => block.type === "text"))
    assert.match(blocks[1].text, /SUBAGENT ANSWER/)
  }
})

test("an aside between them does not hide an unanswered message from both sides", () => {
  // The aside's reply is the last assistant message, so the current message
  // starts after it and the unanswered one belongs to the replay.
  const texts = replayed([u("first"), a("A1"), u("unanswered"), u("/btw aside"), a("aside reply"), u("go on")])
  assert.equal(texts.length, 2)
  assert.match(texts[0], /Assistant: A1\n\nUser: unanswered\n/)
  assert.equal(count(texts, "unanswered"), 1)
  assert.equal(count(texts, "aside"), 0)
  assert.equal(texts[1], "go on")
})

test("the catch-up of a reused session repeats nothing either", () => {
  const messages = p([u("one"), a("A1"), u("two"), a("A2"), u("unanswered"), u("three")])
  const texts = JSON.parse(
    getClaudeUserMessage(messages, false, { missed: messages.slice(2, 4) }),
  ).message.content.map((block: any) => block.text)
  assert.match(texts[0], /User: two\n\nAssistant: A2/)
  assert.equal(count(texts, "unanswered"), 1)
  assert.deepEqual(texts.slice(1), ["unanswered", "three"])
})

// ---------------------------------------------------------------------------
// Through a real doStream, on both majors
// ---------------------------------------------------------------------------

const POSIX_ONLY = process.platform === "win32" ? "the fake-CLI harness is POSIX-only" : false

for (const hostApi of ["v1", "v2"] as const) {
  test(
    `the first claude of a compacted ${hostApi} session reads the summary once`,
    { timeout: 60_000, skip: POSIX_ONLY },
    async () => {
      _resetServedConversations()
      const cwd = mkdtempSync(join(tmpdir(), "opencode-once-"))
      const cliPath = join(cwd, "fake-claude.cjs")
      const record = join(cwd, "stdin.jsonl")
      writeFileSync(
        cliPath,
        `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")
if (process.argv.includes("--version")) {
  console.log("2.1.356")
  process.exit(0)
}
const emit = (message) => console.log(JSON.stringify(message))
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return
  fs.appendFileSync(${JSON.stringify(record)}, line + "\\n")
  emit({ type: "assistant", session_id: "s1", message: {
    role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }],
  } })
  emit({ type: "result", subtype: "success", session_id: "s1", is_error: false,
    usage: { input_tokens: 1, output_tokens: 1 } })
})
`,
        { mode: 0o755 },
      )
      const modelId = "claude-haiku-4-5"
      try {
        const provider = createClaudeCode({
          cwd,
          cliPath,
          hostApi,
          bridgeOpencodeMcp: false,
          proxyOpencodeMcpTools: false,
          proxyTools: [],
          interactive: false,
          autoContinueIncompleteTurns: false,
          resumeAfterRestart: false,
        })
        const options: LanguageModelV3CallOptions = {
          tools: [{ type: "function", name: "read", inputSchema: { type: "object" } }],
          providerOptions: { "claude-code": { opencodeSessionID: "compacted", opencodeAgent: "build" } },
          prompt: p([
            { role: "system", content: "You are an AI agent running in OpenCode." },
            checkpoint("THE SUMMARY"),
            u("what is next?"),
          ]),
        }
        const response = await provider.languageModel(modelId).doStream(options)
        for await (const part of response.stream) {
          if (part.type === "error") throw part.error
        }
        const lines = existsSync(record) ? readFileSync(record, "utf8").split("\n").filter(Boolean) : []
        assert.equal(lines.length, 1)
        const texts = JSON.parse(lines[0]).message.content.map((block: any) => block.text)
        assert.equal(count(texts, "THE SUMMARY"), 1)
        assert.equal(count(texts, "<conversation_history>"), 0)
        assert.equal(texts.at(-1), "what is next?")
      } finally {
        killAllActiveProcesses()
        deleteClaudeSessionId(
          sessionKey(cwd, `${modelId}::tools::compacted::context=["claude-code","build"]`),
        )
        _resetServedConversations()
        rmSync(cwd, { recursive: true, force: true })
      }
    },
  )
}
