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

// opencode 2's instruction carries a template, and a summary with none of its
// `## ` headings is refused and asked for again. The retry adds a message, so
// the guard would no longer match it and the model would drop the task.
const TEMPLATE_INSTRUCTION = [
  "You MUST summarize the conversation above into a structured summary.",
  "Use this template. Do not include the <template> tags in your response.",
  "<template>",
  "## Objective",
  "- [one or two brief sentences]",
  "",
  "## Work State",
  "### Completed",
  "- [goals completed; otherwise \"(none)\"]",
  "",
  "## Next Move",
  "1. [next actions, or \"(none)\"]",
  "</template>",
].join("\n")

test("with a template in the instruction, the summary uses its headings and keeps the task", () => {
  const summary = pendingPromptSummary([user(TASK), user(TEMPLATE_INSTRUCTION)] as any)
  assert.ok(summary)
  const lines = summary.split("\n")
  assert.equal(lines[0], "## Objective")
  assert.ok(lines.includes("## Work State") && lines.includes("## Next Move"), summary)
  assert.ok(!lines.includes("### Completed"), summary)
  assert.ok(summary.includes(`\n\n${TASK}\n\n## Work State`), summary)
  assert.doesNotMatch(summary, /one or two brief sentences|<template>/)
})

// The instruction opencode 2.5.1 sends for a session with no checkpoint, word
// for word (`buildPrompt2(false)` in `@opencode/core`; 2.6.0 and 2.6.6 build
// the same text), and the check it runs on the reply: the template's lines
// that start with `##` (so `###` too), and a reply passes when one of its
// lines, trimmed, is one of them. A reply that fails gets `NUDGE` appended as
// one more user message and is asked for again.
const OPENCODE_2_SUMMARY_TEMPLATE = [
  "You MUST use this format for your response (you may omit sections that aren't applicable). Do not include the <template> tags in your response.",
  "<template>",
  "## Objective",
  "- [one or two brief sentences describing what the user is trying to accomplish]",
  "",
  "## Requirements",
  '- [constraints, preferences, requirements, and scope boundaries stated by the user, or "(none)"]',
  "",
  "## Decisions",
  '- [decisions already made and why, or "(none)"]',
  "",
  "## Work State",
  "Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.",
  "### Completed",
  '- [goals that have been completed; otherwise "(none)"]',
  "",
  "### Active",
  '- [goals currently being worked on; otherwise "(none)"]',
  "",
  "### Blocked",
  '- [anything blocking progress, and why; otherwise "(none)"]',
  "",
  "## Next Move",
  '1. [ordered list of next actions, or "(none)"]',
  "",
  "## Relevant Files",
  'List the files and directories, other than the current working directory, that another agent would need to open to continue this work. Include at most 15, most important first. Do not list every file that was read or changed. Include paths outside the current working directory when relevant. If none, write "(none)".',
  "- `[file or directory path]`: [brief reason it matters]",
  "",
  "## Important Context",
  '- [facts the next agent cannot continue without and cannot easily find on its own; or "(none)"]',
  "</template>",
].join("\n")
const OPENCODE_2_INSTRUCTION = [
  "You MUST summarize the conversation above into a structured summary that will be given to another agent to resume the work.",
  "Summarize only what the user and the assistant said and did. Leave out instructions and setup the assistant was given rather than told by the user: repository conventions, instruction files such as AGENTS.md, and environment details like the session ID. The next agent receives current versions of all of these separately.",
  OPENCODE_2_SUMMARY_TEMPLATE,
  [
    "Rules:",
    "- Keep each section concise. Use terse, single-line bullets, not prose paragraphs or nested lists.",
    "- Prefer short references over detailed restatement. It is fine to leave out information the next agent can recover from the code or the files listed above.",
    "- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers.",
    "- Carry forward only user questions or requests that remain unanswered or require further action. Do not repeat ones that newer history has answered or resolved. Preserve exact wording when carrying one forward.",
    "- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.",
    "- Do not mention the summary process or that context was compacted.",
  ].join("\n"),
  "Do not continue the task or call tools.",
  "Return only the structured summary in the requested format. Do not include a preamble, explanation, or other commentary.",
].join("\n\n")
const OPENCODE_2_NUDGE =
  "The previous response did not fill in the required summary template. Do not call tools. Return the summary as text using the exact section headings from the template."

/** opencode 2.5.1's `filled`, as read out of `@opencode/core`. */
function opencodeAcceptsSummary(text: string): boolean {
  const headings = OPENCODE_2_SUMMARY_TEMPLATE.split("\n").filter((line) => line.startsWith("##"))
  return text.split("\n").some((line) => headings.includes(line.trim()))
}

test("opencode 2.5.1's own instruction: the summary passes its template check and keeps the task word for word", () => {
  // The plain answer is what opencode refused (issue #222).
  const plain = pendingPromptSummary([user(TASK), user(INSTRUCTION)] as any)
  assert.ok(plain && !opencodeAcceptsSummary(plain))

  const summary = pendingPromptSummary([
    { role: "system", content: "system prompt" },
    user(TASK),
    user(OPENCODE_2_INSTRUCTION),
  ] as any)
  assert.ok(summary)
  assert.ok(opencodeAcceptsSummary(summary), summary)
  assert.ok(summary.includes(`\n\n${TASK}\n\n## Requirements\n`), summary)
  const headings = summary.split("\n").filter((line) => line.startsWith("#"))
  assert.deepEqual(headings, [
    "## Objective",
    "## Requirements",
    "## Decisions",
    "## Work State",
    "## Next Move",
    "## Relevant Files",
    "## Important Context",
  ])
  assert.doesNotMatch(summary, /<template>|Keep each section concise|brief reason it matters/)
})

test("a task that quotes a template keeps every line, and the headings come from the instruction alone", () => {
  const task = "Fill this in:\n<template>\n## Not a heading of opencode's\n</template>\n   ## indented line"
  const summary = pendingPromptSummary([user(task), user(OPENCODE_2_INSTRUCTION)] as any)
  assert.ok(summary)
  assert.ok(summary.includes(`\n\n${task}\n\n## Requirements\n`), summary)
  assert.equal(summary.split("\n")[0], "## Objective")
})

test("opencode 2's retry with its nudge is three user messages and goes to the model", () => {
  // Never reached when the first answer passes; pinned so the shape stays known.
  assert.equal(
    pendingPromptSummary([user(TASK), user(OPENCODE_2_INSTRUCTION), user(OPENCODE_2_NUDGE)] as any),
    null,
  )
})

test("opencode 1.19.4's compaction is one user message, so the guard never answers it", () => {
  // `SessionCompaction.process` in 1.19.4 sends the conversation inside
  // `<conversation>`, then its instruction and its own template, as ONE user
  // message with no system prompt and no tools.
  const oneMessage = [
    `Here is the conversation so far:\n\n<conversation>\n[User]: ${TASK}\n</conversation>`,
    "Create a new anchored summary from the conversation history in the <conversation> tags above so another coding agent can continue the work.",
    "Output exactly the Markdown structure shown inside <template> and keep the section order unchanged. Do not include the <template> tags in your response.\n<template>\n## Objective\n- [one or two brief sentences describing what the user is trying to accomplish]\n</template>",
  ].join("\n\n")
  assert.equal(pendingPromptSummary([user(oneMessage)] as any), null)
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
