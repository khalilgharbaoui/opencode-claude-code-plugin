// A compaction of a session that holds only the prompt it started with keeps
// that prompt as the summary, with no model call (`pendingPromptSummary`).
// opencode 2 can compact a subagent before its first step, and a model asked
// to summarize nothing wrote "No prior conversation exists", so the next step
// had no task. No fake CLI is spawned, so the Windows CI job runs this file.

import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"

import { createClaudeCode } from "../src/index.js"
import { pendingPromptSummary } from "../src/message-builder.js"

const TASK = "Reply with the single word OK.\nDo not call any tool."
const INSTRUCTION = "Provide a detailed summary of the conversation above."

const user = (...texts: string[]) => ({
  role: "user" as const,
  content: texts.map((text) => ({ type: "text" as const, text })),
})

test("a history of one user message is summarized as that message, word for word", () => {
  const summary = pendingPromptSummary([
    { role: "system", content: "system prompt" },
    user(TASK),
    user(INSTRUCTION),
  ] as any)
  assert.ok(summary)
  assert.ok(summary.endsWith(`\n\n${TASK}`), summary)
  assert.match(summary, /This session's history holds only the task below/)
  assert.doesNotMatch(summary, /Provide a detailed summary/)
})

test("text parts of the pending message are joined in order", () => {
  const summary = pendingPromptSummary([user("first part", "second part"), user(INSTRUCTION)] as any)
  assert.ok(summary?.endsWith("first part\nsecond part"))
})

test("a history with a reply, a tool result or a second message is left to the model", () => {
  const reply = { role: "assistant", content: [{ type: "text", text: "On it." }] }
  const toolResult = {
    role: "tool",
    content: [{ type: "tool-result", toolCallId: "c1", toolName: "read", output: { type: "text", value: "x" } }],
  }
  assert.equal(pendingPromptSummary([user(TASK), reply, user(INSTRUCTION)] as any), null)
  assert.equal(pendingPromptSummary([user(TASK), toolResult, user(INSTRUCTION)] as any), null)
  assert.equal(pendingPromptSummary([user(TASK), user("more"), user(INSTRUCTION)] as any), null)
  assert.equal(pendingPromptSummary([user(INSTRUCTION)] as any), null)
})

test("a pending message with a file part or no text is left to the model", () => {
  const withFile = {
    role: "user",
    content: [
      { type: "text", text: TASK },
      { type: "file", mediaType: "image/png", data: "iVBORw0KGgo=" },
    ],
  }
  assert.equal(pendingPromptSummary([withFile, user(INSTRUCTION)] as any), null)
  assert.equal(pendingPromptSummary([user("   "), user(INSTRUCTION)] as any), null)
})

test("a pending message longer than the compaction transcript's bound is left to the model", () => {
  // Repeating a prompt that size whole would not shrink the request opencode
  // compacted, so the next step would compact again with a call parked.
  assert.equal(pendingPromptSummary([user("x".repeat(180_001)), user(INSTRUCTION)] as any), null)
  assert.ok(pendingPromptSummary([user("x".repeat(180_000)), user(INSTRUCTION)] as any))
})

test("doStream answers such a compaction with the prompt and spawns nothing", async () => {
  const model = createClaudeCode({
    cliPath: "claude-that-must-not-be-spawned",
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
  }).languageModel("claude-opus-5-5")

  const response = await model.doStream({
    prompt: [user(TASK), user(INSTRUCTION)],
    headers: { "x-opencode-agent": "compaction", "x-session-affinity": "ses_pending_prompt" },
  } as any)

  const parts: any[] = []
  for await (const part of response.stream) parts.push(part)
  const text = parts
    .filter((part) => part.type === "text-delta")
    .map((part) => part.delta)
    .join("")
  assert.ok(text.endsWith(`\n\n${TASK}`), text)
  const finish = parts.find((part) => part.type === "finish")
  assert.equal(finish.finishReason.unified, "stop")
  assert.equal(finish.providerMetadata["claude-code"].path, "pending-prompt-compaction")
  assert.equal(finish.usage.inputTokens.total, 0)
})
