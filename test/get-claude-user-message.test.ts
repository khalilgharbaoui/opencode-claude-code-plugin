/**
 * Unit tests for getClaudeUserMessage in src/message-builder.ts.
 *
 * Covers the v0.4.8 fix: tool-role messages (AI SDK V3 shape) must produce
 * tool_result content blocks instead of falling through to the "(empty)"
 * sentinel — otherwise opencode's outer agent loop hangs after every proxy
 * tool call, forcing the user to press "continue".
 */
import "./isolate.js"
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  compactConversationHistory,
  filterSideQuestionHistory,
  getClaudeUserMessage,
  instructionUpdateText,
  MAX_REPLAY_INSTRUCTION_UPDATE_CHARS,
  MAX_REPLAY_RECENT_MESSAGE_CHARS,
  MAX_REPLAY_TOTAL_CHARS,
  MIN_REPLAY_INSTRUCTION_UPDATE_CHARS,
  shouldStripContextReminders,
} from "../src/message-builder.js"

const p = (msgs: any[]) => msgs as any

function parsed(prompt: any) {
  return JSON.parse(getClaudeUserMessage(prompt))
}

test("tool-role tool-result produces tool_result block, not sentinel", () => {
  const out = parsed(
    p([
      { role: "user", content: "run bash" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            output: { type: "text", value: "hello from bash" },
          },
        ],
      },
    ]),
  )

  const blocks = out.message.content
  assert.equal(Array.isArray(blocks), true)
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, "tool_result")
  assert.equal(blocks[0].tool_use_id, "call_1")
  // Must NOT be the "(empty)" sentinel.
  assert.notEqual(blocks[0].type, "text")
})

test("multiple tool-results in single tool-role message all flow through", () => {
  const out = parsed(
    p([
      { role: "user", content: "do both" },
      { role: "assistant", content: [{ type: "text", text: "running" }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_a",
            output: { type: "text", value: "a result" },
          },
          {
            type: "tool-result",
            toolCallId: "call_b",
            output: { type: "text", value: "b result" },
          },
        ],
      },
    ]),
  )

  const blocks = out.message.content
  assert.equal(blocks.length, 2)
  assert.deepEqual(
    blocks.map((b: any) => [b.type, b.tool_use_id]),
    [
      ["tool_result", "call_a"],
      ["tool_result", "call_b"],
    ],
  )
})

test("tool-role without tool-result parts still falls through to sentinel", () => {
  const out = parsed(
    p([
      { role: "user", content: "x" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
      {
        role: "tool",
        content: [{ type: "something-else" }],
      },
    ]),
  )

  // No tool-result extracted → falls through to "(empty)" sentinel path
  // (correct behavior, matches hasNewUserContent's symmetry).
  const blocks = out.message.content
  assert.equal(blocks.length, 1)
  assert.equal(blocks[0].type, "text")
  assert.equal(blocks[0].text, "(empty)")
})

test("mixed user-text + tool-role both flow into the same content array", () => {
  const out = parsed(
    p([
      { role: "user", content: "first turn" },
      { role: "assistant", content: [{ type: "text", text: "running tool" }] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            output: { type: "text", value: "tool output" },
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "text", text: "follow-up question" }],
      },
    ]),
  )

  const blocks = out.message.content
  // Should have both the tool_result and the follow-up text, no sentinel.
  const types = blocks.map((b: any) => b.type)
  assert.ok(types.includes("tool_result"), `expected tool_result in ${types}`)
  assert.ok(types.includes("text"), `expected text in ${types}`)
  // No "(empty)" sentinel injected.
  const textBlock = blocks.find((b: any) => b.type === "text")
  assert.notEqual(textBlock.text, "(empty)")
})

// ---------------------------------------------------------------------------
// Compaction mode tests
// ---------------------------------------------------------------------------

function parsedCompaction(prompt: any) {
  return JSON.parse(
    getClaudeUserMessage(prompt as any, false, {
      compactionMode: true,
    }),
  )
}

// h #g352: a message that does not fit the 180,000-character transcript whole
// is clipped in the middle into the room left, never dropped whole.
const COMPACTION_BUDGET = 180_000
const INSTRUCTION = { role: "user", content: [{ type: "text", text: "summarize this conversation" }] }
const huge = (size: number) => `HEAD-MARKER ${"h".repeat(size)} TAIL-MARKER`

test("compaction of one message larger than the budget keeps its head and tail", () => {
  const transcript = compactConversationHistory(
    p([{ role: "user", content: huge(300_000) }, INSTRUCTION]),
    { mode: "compaction" },
  )
  assert.ok(transcript, "the history must not be empty")
  assert.ok(transcript.length <= COMPACTION_BUDGET, `${transcript.length} chars`)
  assert.ok(transcript.length > COMPACTION_BUDGET - 200, "the room is used, not wasted")
  assert.match(transcript, /^User: HEAD-MARKER /)
  assert.match(transcript, / TAIL-MARKER$/)
  assert.match(transcript, /chars omitted\]…/)

  // The envelope a compaction turn writes carries that transcript, not only
  // the instruction.
  const text = parsedCompaction(p([{ role: "user", content: huge(300_000) }, INSTRUCTION])).message.content.find(
    (b: any) => b.type === "text",
  ).text
  assert.match(text, /<conversation_transcript>[\s\S]*HEAD-MARKER[\s\S]*TAIL-MARKER[\s\S]*<\/conversation_transcript>/)
})

test("compaction clips the first message that does not fit, keeps newer ones whole and drops older ones", () => {
  const transcript = compactConversationHistory(
    p([
      { role: "user", content: "OLDEST-MESSAGE" },
      { role: "assistant", content: [{ type: "text", text: huge(170_000) }] },
      { role: "user", content: "NEWER-QUESTION " + "n".repeat(20_000) },
      { role: "assistant", content: [{ type: "text", text: "NEWEST-ANSWER" }] },
      INSTRUCTION,
    ]),
    { mode: "compaction" },
  )!
  assert.ok(transcript.length <= COMPACTION_BUDGET, `${transcript.length} chars`)
  assert.doesNotMatch(transcript, /OLDEST-MESSAGE/)
  assert.match(transcript, /^Assistant: HEAD-MARKER /)
  assert.match(transcript, /TAIL-MARKER\n\nUser: NEWER-QUESTION n+\n\nAssistant: NEWEST-ANSWER$/)
})

test("compaction still drops whole a message that does not fit when too little room is left", () => {
  const transcript = compactConversationHistory(
    p([
      { role: "user", content: huge(5_000) },
      { role: "assistant", content: [{ type: "text", text: "NEWEST " + "n".repeat(COMPACTION_BUDGET - 1_000) }] },
      INSTRUCTION,
    ]),
    { mode: "compaction" },
  )!
  assert.doesNotMatch(transcript, /HEAD-MARKER|TAIL-MARKER/)
  assert.match(transcript, /^Assistant: NEWEST /)
})

test("a compaction transcript that fits is unchanged by the clip", () => {
  const prompt = p([
    { role: "user", content: "what's 2+2?" },
    { role: "assistant", content: [{ type: "text", text: "4" }] },
    INSTRUCTION,
  ])
  assert.equal(compactConversationHistory(prompt, { mode: "compaction" }), "User: what's 2+2?\n\nAssistant: 4")
})

// h #g361: opencode 2 sends the conversation's own system prompt with the
// compaction request; opencode 1 sends the compaction agent's prompt there,
// and nothing else in its request repeats it.
test("compaction leaves system messages out only when asked, and keeps instruction updates", () => {
  const prompt = p([
    { role: "system", content: "SYSTEM-PROMPT " + "s".repeat(1_000) },
    { role: "user", content: "what's 2+2?" },
    { role: "system", content: "SECOND-SYSTEM" },
    { role: "user", content: [{ type: "text", text: "<system-update>use tabs</system-update>" }] },
    { role: "assistant", content: [{ type: "text", text: "4" }] },
    INSTRUCTION,
  ])
  assert.equal(
    compactConversationHistory(prompt, { mode: "compaction", omitSystem: true }),
    "User: what's 2+2?\n\nUser: <system-update>use tabs</system-update>\n\nAssistant: 4",
  )
  const kept = compactConversationHistory(prompt, { mode: "compaction" })!
  assert.match(kept, /^system: SYSTEM-PROMPT /)
  assert.match(kept, /system: SECOND-SYSTEM/)
  assert.match(kept, /<system-update>use tabs<\/system-update>/)
})

test("a compaction whose history is only a system message sends the instruction alone", () => {
  const prompt = p([{ role: "system", content: "SYSTEM-PROMPT" }, INSTRUCTION])
  assert.equal(compactConversationHistory(prompt, { mode: "compaction", omitSystem: true }), null)
  const envelope = JSON.parse(
    getClaudeUserMessage(prompt, false, { compactionMode: true, compactionOmitSystem: true }),
  )
  assert.deepEqual(envelope.message.content, [{ type: "text", text: "summarize this conversation" }])
})
test("compaction wraps transcript in <conversation_transcript> tag", () => {
  const out = parsedCompaction(
    p([
      { role: "user", content: "what's 2+2?" },
      { role: "assistant", content: [{ type: "text", text: "4" }] },
      {
        role: "user",
        content: [{ type: "text", text: "summarize this conversation" }],
      },
    ]),
  )

  const blocks = out.message.content
  const textBlock = blocks.find((b: any) => b.type === "text")
  assert.ok(textBlock, "expected a text block")
  assert.ok(
    textBlock.text.includes("<conversation_transcript>"),
    "expected transcript wrapper",
  )
  assert.ok(
    textBlock.text.includes("</conversation_transcript>"),
    "expected closing transcript tag",
  )
  assert.ok(
    !textBlock.text.includes("replayed as text because no Claude session"),
    "should not use the fresh-session wrapper text",
  )
})

test("compaction transcript includes tool_use input, not just count", () => {
  const out = parsedCompaction(
    p([
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "running ls" },
          {
            type: "tool-call",
            toolCallId: "call_1",
            toolName: "Bash",
            input: { command: "ls -la /tmp/specific-path" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "Bash",
            output: {
              type: "text",
              value: "file1.txt\nfile2.txt\nspecific-content-here",
            },
          },
        ],
      },
      { role: "user", content: "summarize" },
    ]),
  )

  const transcript = out.message.content.find((b: any) => b.type === "text").text
  assert.ok(
    transcript.includes("tool_use:Bash"),
    "expected rendered tool_use with name",
  )
  assert.ok(
    transcript.includes("ls -la /tmp/specific-path"),
    "expected tool input rendered, not placeholder",
  )
  assert.ok(
    transcript.includes("specific-content-here"),
    "expected tool_result content rendered, not placeholder",
  )
  // Legacy placeholder text must NOT appear in compaction mode.
  assert.ok(
    !transcript.includes("[Called 1 tool(s)"),
    "should not use legacy placeholder",
  )
  assert.ok(
    !transcript.includes("[Received 1 tool result(s)]"),
    "should not use legacy placeholder",
  )
})

test("compaction clips long tool_result with truncation marker", () => {
  const longOutput = "x".repeat(15_000)
  const out = parsedCompaction(
    p([
      { role: "user", content: "do thing" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "call_1",
            toolName: "Read",
            input: { file: "big.txt" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "Read",
            output: { type: "text", value: longOutput },
          },
        ],
      },
      { role: "user", content: "summarize" },
    ]),
  )

  const transcript = out.message.content.find((b: any) => b.type === "text").text
  assert.ok(
    transcript.includes("[truncated"),
    "expected truncation marker for over-cap tool_result",
  )
  // Bounded: must not contain the full 15k blob.
  assert.ok(
    transcript.length < 14_000,
    `transcript should be capped near 10k chars per tool_result, got ${transcript.length}`,
  )
})

test("compaction final user instruction follows the transcript", () => {
  const out = parsedCompaction(
    p([
      { role: "user", content: "what's up" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "Your task is to summarize the conversation.",
          },
        ],
      },
    ]),
  )

  const blocks = out.message.content
  // Expect: [transcript-text-block, instruction-text-block]
  const texts = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text)
  assert.equal(texts.length, 2, `expected 2 text blocks, got ${texts.length}`)
  assert.ok(texts[0].includes("<conversation_transcript>"))
  assert.ok(texts[1].includes("Your task is to summarize"))
  // Synthesis instruction must NOT be embedded inside the transcript block.
  assert.ok(!texts[0].includes("Your task is to summarize"))
})

test("no thinking keyword is appended to the user message", () => {
  // Effort reaches the CLI as CLAUDE_CODE_EFFORT_LEVEL at spawn; the message
  // itself must carry none of the retired "(ultrathink)"-style hints.
  const out = JSON.parse(
    getClaudeUserMessage(p([{ role: "user", content: "hello" }]) as any, false),
  )
  const texts = out.message.content
    .filter((b: any) => b.type === "text")
    .map((b: any) => b.text)
    .join("\n")
  assert.ok(texts.includes("hello"))
  assert.ok(
    !/\((think( hard(er)?)?|megathink|ultrathink)\)/.test(texts),
    "no reasoning keyword may be injected into the message",
  )
})

test("AI SDK v4 image part carries its binary in part.image", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const out = parsed(
    p([
      {
        role: "user",
        content: [
          { type: "text", text: "what is in this screenshot?" },
          { type: "image", image: png, mediaType: "image/png" },
        ],
      },
    ]),
  )

  const image = out.message.content.find((b: any) => b.type === "image")
  assert.ok(image, "image part must not be dropped")
  assert.equal(image.source.media_type, "image/png")
  assert.equal(image.source.data, png.toString("base64"))
})

test("part.data still wins when part.image is absent", () => {
  const out = parsed(
    p([
      {
        role: "user",
        content: [
          { type: "file", data: "aGVsbG8=", mediaType: "image/webp" },
        ],
      },
    ]),
  )

  const image = out.message.content.find((b: any) => b.type === "image")
  assert.ok(image, "data-carrying file part must still produce an image block")
  assert.equal(image.source.media_type, "image/webp")
  assert.equal(image.source.data, "aGVsbG8=")
})

test("a PDF file part becomes a document block (h #g213)", () => {
  const pdf = Buffer.from("%PDF-1.4 tiny")
  for (const data of [pdf, pdf.toString("base64"), `data:application/pdf;base64,${pdf.toString("base64")}`]) {
    const out = parsed(
      p([{ role: "user", content: [{ type: "text", text: "summarize" }, { type: "file", data, mediaType: "application/pdf" }] }]),
    )
    const document = out.message.content.find((b: any) => b.type === "document")
    assert.ok(document, "a PDF must not be dropped")
    assert.deepEqual(document.source, { type: "base64", media_type: "application/pdf", data: pdf.toString("base64") })
  }
  // Any other non-image type is still skipped.
  const csv = parsed(p([{ role: "user", content: [{ type: "text", text: "x" }, { type: "file", data: "YQ==", mediaType: "text/csv" }] }]))
  assert.equal(csv.message.content.some((b: any) => b.type !== "text"), false)
})

test("fresh-session and compaction histories exclude aside exchanges, not subsequent work", () => {
  const prompt = p([
    { role: "user", content: "main task" },
    { role: "assistant", content: [{ type: "text", text: "main answer" }] },
    { role: "user", content: [{ type: "text", text: "/btw private aside" }] },
    { role: "assistant", content: [{ type: "text", text: "private answer" }] },
    { role: "user", content: "/btw" },
    { role: "assistant", content: [{ type: "text", text: "aside usage" }] },
    { role: "user", content: "ordinary next user" },
    { role: "assistant", content: [{ type: "text", text: "ordinary next answer" }] },
    { role: "user", content: "current instruction" },
  ])
  const original = structuredClone(prompt)
  for (const mode of ["fresh-session", "compaction"] as const) {
    const transcript = compactConversationHistory(prompt, { mode })!
    assert.match(transcript, /main task/)
    assert.match(transcript, /main answer/)
    assert.match(transcript, /ordinary next user/)
    assert.match(transcript, /ordinary next answer/)
    assert.doesNotMatch(transcript, /private|aside usage|\/btw|current instruction/)
    const message = JSON.parse(getClaudeUserMessage(prompt, true, { compactionMode: mode === "compaction" }))
    assert.doesNotMatch(JSON.stringify(message), /private|aside usage|\/btw/)
    assert.equal(message.message.content.at(-1).text, "current instruction")
  }
  assert.deepEqual(prompt, original, "history filtering must not mutate the prompt")
})

test("an unanswered aside never removes the following ordinary user or replays in its envelope", () => {
  const prompt = p([
    { role: "user", content: "main task" },
    { role: "assistant", content: [{ type: "text", text: "main answer" }] },
    { role: "user", content: "/btw unanswered aside" },
    { role: "user", content: "ordinary next user" },
  ])
  const message = JSON.parse(getClaudeUserMessage(prompt, true))
  assert.doesNotMatch(JSON.stringify(message), /unanswered aside|\/btw/)
  assert.equal(message.message.content.at(-1).text, "ordinary next user")
  assert.equal(filterSideQuestionHistory(prompt).at(-1), prompt.at(-1))
})

test("aside filtering preserves ordinary /btw mentions, mixed media, tools, and their replies", () => {
  const prompt = p([
    { role: "user", content: "explain /btw please" },
    { role: "assistant", content: [{ type: "text", text: "/btw is a command" }] },
    { role: "user", content: [{ type: "text", text: "/btw image question" }, { type: "image", image: "image data" }] },
    { role: "assistant", content: [{ type: "text", text: "image response" }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "call", output: { type: "text", value: "tool result" } }] },
    { role: "user", content: "summarize" },
  ])
  assert.deepEqual(filterSideQuestionHistory(prompt), prompt)
  const transcript = compactConversationHistory(prompt, { mode: "compaction" })!
  assert.match(transcript, /explain \/btw please/)
  assert.match(transcript, /image question/)
  assert.match(transcript, /image response/)
  assert.match(transcript, /tool result/)
})

test("consecutive and split aside responses stay excluded until the next user", () => {
  const nextUser = { role: "user", content: "main follow-up" }
  const nextAnswer = { role: "assistant", content: [{ type: "text", text: "main reply" }] }
  const prompt = p([
    { role: "user", content: "/btw first\nsecond line" },
    { role: "assistant", content: [{ type: "reasoning", text: "aside reasoning" }] },
    { role: "assistant", content: [{ type: "text", text: "aside response" }] },
    { role: "user", content: "/btw another" },
    { role: "assistant", content: [{ type: "text", text: "another aside response" }] },
    nextUser,
    nextAnswer,
  ])
  assert.deepEqual(filterSideQuestionHistory(prompt), [nextUser, nextAnswer])
})

// Issue #29 (@nic-lan): opencode runs some tools itself, notably the `task`
// call a `subtask: true` command dispatches. The resumed CLI session never
// emitted those `tool_use` blocks, so sending a `tool_result` for one is
// orphaned: Claude cannot resolve the id and the payload sitting in the
// envelope is unreachable. The result was a subagent that finished correctly
// while the main session saw no output at all.
const subtaskPrompt = () =>
  p([
    { role: "user", content: [{ type: "text", text: "Recall what we decided about X." }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Dispatching the subagent." },
        { type: "tool-call", toolCallId: "call_X", toolName: "task", input: { subagent_type: "general" } },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_X",
          toolName: "task",
          output: { type: "text", value: "We decided X because of Y." },
        },
      ],
    },
    {
      role: "user",
      content: [{ type: "text", text: "Summarize the task tool output above and continue with your task." }],
    },
  ])

test("a tool result this CLI process never asked for is sent as text, not an orphaned tool_result", () => {
  const out = JSON.parse(
    getClaudeUserMessage(subtaskPrompt(), false, { cliToolCallIds: new Set<string>() }),
  )
  const blocks = out.message.content
  assert.equal(
    blocks.some((b: any) => b.type === "tool_result"),
    false,
    "an id the CLI never issued must not be sent back as a tool_result",
  )
  const rendered = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n")
  assert.match(rendered, /We decided X because of Y\./, "the subagent's answer still reaches the model")
  assert.match(rendered, /<opencode_tool_result tool="task">/, "and it says what produced it")
  assert.ok(
    rendered.indexOf("We decided X because of Y.") < rendered.indexOf("Summarize the task tool output above"),
    "the output has to precede the instruction that calls it 'above'",
  )
})

test("a tool result this CLI process is waiting on is still a real tool_result block", () => {
  const out = JSON.parse(
    getClaudeUserMessage(subtaskPrompt(), false, { cliToolCallIds: new Set(["call_X"]) }),
  )
  const result = out.message.content.find((b: any) => b.type === "tool_result")
  assert.ok(result, "the proxy round-trip depends on this block, so the gate must let it through")
  assert.equal(result.tool_use_id, "call_X")
  assert.match(result.content, /We decided X because of Y\./)
})

/**
 * opencode's own compaction can leave a `tool_result` in the prompt whose
 * matching assistant `tool_use` is no longer there, which on a raw API client
 * is an adjacency error. It cannot be one here, and these pin why: the gate is
 * the set of proxy calls THIS CLI process is still waiting on, so a tool
 * result from a summarised-away call fails it the same way an opencode-side
 * call does and leaves as text. No "repair strategy" knob is needed, and one
 * would govern a case the gate makes unreachable.
 */
const compactedAwayPrompt = () =>
  p([
    {
      role: "user",
      content: [{ type: "text", text: "<summary>Earlier we looked at the parser.</summary>" }],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "call_compacted",
          toolName: "bash",
          output: { type: "text", value: "parser.ts: 412 lines" },
        },
      ],
    },
    { role: "user", content: [{ type: "text", text: "Carry on." }] },
  ])

test("a tool result whose tool_use was compacted away is text, never an orphaned block", () => {
  const out = JSON.parse(
    getClaudeUserMessage(compactedAwayPrompt(), false, {
      // The live set: one unrelated call is parked, the compacted one is not.
      cliToolCallIds: new Set(["call_still_pending"]),
    }),
  )
  const blocks = out.message.content
  assert.equal(
    blocks.some((b: any) => b.type === "tool_result"),
    false,
    "a tool_use the CLI can no longer resolve must not come back as a tool_result",
  )
  const rendered = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n")
  assert.match(rendered, /<opencode_tool_result tool="bash">/)
  assert.match(rendered, /parser\.ts: 412 lines/, "the content survives the repair")
})

test("a compaction turn sends no tool_result blocks at all", () => {
  // `previousPendingProxyCalls` is forced to `[]` on a compaction turn, so the
  // gate is an empty set there by construction.
  const out = JSON.parse(
    getClaudeUserMessage(compactedAwayPrompt(), false, {
      compactionMode: true,
      cliToolCallIds: new Set<string>(),
    }),
  )
  const blocks = out.message.content
  assert.equal(blocks.some((b: any) => b.type === "tool_result"), false)
  const rendered = blocks.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n")
  assert.match(rendered, /parser\.ts: 412 lines/)
})

test("the fresh-session history keeps tool inputs and result bodies", () => {
  // Answered since, so the call and its result are history (h #g362).
  const history = compactConversationHistory(
    p([
      ...subtaskPrompt(),
      { role: "assistant", content: [{ type: "text", text: "Summarized." }] },
      { role: "user", content: [{ type: "text", text: "thanks, next" }] },
    ]),
  )
  assert.ok(history, "there is prior conversation to render")
  assert.match(history!, /We decided X because of Y\./, "the result body survives, not just a count")
  assert.match(history!, /\[tool_use:task\(/, "and the call that produced it is named with its input")
  assert.doesNotMatch(history!, /Called 1 tool\(s\)/, "the lossy placeholder is gone")
})

// The shape that lost a whole plan review on a plan-to-build switch: CLI-run
// tools do not end a step, so every read and its result sit in the SAME
// assistant message as the answer, ahead of it. Clipping the message from the
// end kept the tool output and dropped the answer.
const toolHeavyReply = (answer: string, reads = 4) => ({
  role: "assistant",
  content: [
    ...Array.from({ length: reads }, (_, i) => [
      { type: "tool-call", toolCallId: `r${i}`, toolName: "read", input: { filePath: `/src/f${i}.ts` } },
      {
        type: "tool-result",
        toolCallId: `r${i}`,
        toolName: "read",
        output: { type: "text", value: `line of source ${i}\n`.repeat(150) },
      },
    ]).flat(),
    { type: "text", text: answer },
  ],
})

test("the fresh-session history keeps the newest reply's answer behind its tool output", () => {
  const answer = `## Review\n${"finding ".repeat(1000)}\n1. fix the door gate\n2. add a test`
  const history = compactConversationHistory(
    p([
      { role: "user", content: [{ type: "text", text: "review the feature" }] },
      toolHeavyReply(answer),
      { role: "user", content: [{ type: "text", text: "1, 2 -> ok" }] },
    ]),
  )!
  assert.ok(history.includes(answer), "the whole answer the operator replied to survives")
  assert.match(history, /chars omitted/, "the tool output in front of it is what gets cut")
})

test("an older reply is clipped in the middle, so the prose it ends on survives", () => {
  // Older than the newest six messages, which keep the larger budget.
  const history = compactConversationHistory(
    p([
      { role: "user", content: [{ type: "text", text: "first" }] },
      toolHeavyReply("OLDER CONCLUSION"),
      { role: "user", content: [{ type: "text", text: "second" }] },
      { role: "assistant", content: [{ type: "text", text: "short reply" }] },
      { role: "user", content: [{ type: "text", text: "third" }] },
      { role: "assistant", content: [{ type: "text", text: "another short reply" }] },
      { role: "user", content: [{ type: "text", text: "fourth" }] },
      { role: "assistant", content: [{ type: "text", text: "and another" }] },
      { role: "user", content: [{ type: "text", text: "fifth" }] },
      { role: "assistant", content: [{ type: "text", text: "last short reply" }] },
      { role: "user", content: [{ type: "text", text: "sixth" }] },
    ]),
  )!
  assert.match(history, /OLDER CONCLUSION/)
  const older = history.slice(history.indexOf("Assistant: "), history.indexOf("User: second"))
  assert.ok(older.length < 2_200, `older replies keep the 2000-char budget (${older.length})`)
})

// The plan-to-build switch of issue #114: the plan is not always the newest
// reply, and each message's 2,000 characters lost everything but its ends.
test("the newest six messages keep the larger budget each, so a plan a few replies back survives", () => {
  const plan = `## Plan\n${"step ".repeat(1_800)}\nDONE PLANNING`
  const history = compactConversationHistory(
    p([
      { role: "user", content: [{ type: "text", text: "plan it" }] },
      { role: "assistant", content: [{ type: "text", text: plan }] },
      { role: "user", content: [{ type: "text", text: "what about caching?" }] },
      { role: "assistant", content: [{ type: "text", text: "Caching is step 3." }] },
      { role: "user", content: [{ type: "text", text: "and tests?" }] },
      { role: "assistant", content: [{ type: "text", text: "Step 5." }] },
      { role: "user", content: [{ type: "text", text: "ok, build it" }] },
    ]),
  )!
  assert.ok(plan.length > 2_000 && plan.length < MAX_REPLAY_RECENT_MESSAGE_CHARS)
  assert.ok(history.includes(plan), "the whole plan survives two exchanges later")
  assert.doesNotMatch(history, /chars omitted/)
})

// Issue #116: a long session rebuilt a multi-megabyte first message and the
// API refused it as prompt-too-long. The replay is bounded, newest first.
test("the fresh-session history is bounded, dropping the oldest messages under one marker line", () => {
  const messages: any[] = []
  for (let i = 0; i < 400; i++) {
    messages.push({
      role: i % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `message ${i} ${"x".repeat(1_000)}` }],
    })
  }
  messages.push({ role: "user", content: [{ type: "text", text: "current" }] })
  const history = compactConversationHistory(p(messages))!
  assert.ok(
    history.length <= MAX_REPLAY_TOTAL_CHARS + 200,
    `bounded at the cap (${history.length})`,
  )
  assert.match(history, /^\[\d+ earlier messages omitted: the replay is capped at 180000 characters\]/)
  assert.match(history, /message 399 /, "the newest message is kept")
  assert.doesNotMatch(history, /message 0 /, "the oldest is what goes")
  assert.doesNotMatch(history, /current/, "the current message is sent on its own, as before")

  // Under the cap nothing is marked or dropped.
  const short = compactConversationHistory(p(messages.slice(390)))!
  assert.doesNotMatch(short, /earlier messages omitted/)
  assert.match(short, /message 390 /)
})

// h #g338: opencode 2 lowers a system message on the aisdk route into a user
// message of its own, one text part, `<system-update>\n...\n</system-update>`
// (`wrapSystemUpdate`, its text XML-escaped). That shape is the only
// provenance the plugin is handed; the bounded replay keeps these messages.
test("instructionUpdateText recognises opencode's lowering of a system message and nothing else", () => {
  const wrapped = "<system-update>\nYou are no longer the Plan agent.\n</system-update>"
  const user = (content: unknown) => ({ role: "user", content }) as any
  assert.equal(instructionUpdateText(user([{ type: "text", text: wrapped }])), wrapped)
  assert.equal(instructionUpdateText(user(wrapped)), wrapped, "string content")
  assert.equal(instructionUpdateText(user([{ type: "text", text: `${wrapped}\n@41@` }])), wrapped, "a dcp ref after it")
  assert.equal(
    instructionUpdateText(user([
      { type: "text", text: wrapped },
      { type: "text", text: "<dcp-message-id>m0041</dcp-message-id>" },
    ])),
    wrapped,
    "dcp's reference as a part of its own",
  )

  assert.equal(instructionUpdateText({ role: "assistant", content: [{ type: "text", text: wrapped }] } as any), null)
  assert.equal(instructionUpdateText({ role: "system", content: wrapped } as any), null)
  assert.equal(instructionUpdateText(user([{ type: "text", text: `see ${wrapped}` }])), null, "text in front")
  assert.equal(instructionUpdateText(user([{ type: "text", text: `${wrapped} now?` }])), null, "text after")
  assert.equal(instructionUpdateText(user([{ type: "text", text: `${wrapped}\n${wrapped}` }])), null, "two blocks")
  assert.equal(
    instructionUpdateText(user([{ type: "text", text: "<system-update>Note: The user opened the file \"a\".</system-update>" }])),
    null,
    "not the wrapSystemUpdate layout",
  )
  assert.equal(
    instructionUpdateText(user([{ type: "text", text: wrapped }, { type: "file", mediaType: "image/png", data: "" }])),
    null,
    "anything but text",
  )
  assert.equal(instructionUpdateText(user([])), null)
  assert.ok(MIN_REPLAY_INSTRUCTION_UPDATE_CHARS < MAX_REPLAY_INSTRUCTION_UPDATE_CHARS)
})

// dcp also writes its reminders after the closing tag, and one of those hid the
// whole update from a bounded replay (h #g367).
test("dcp reminders and references after an instruction update never hide it", () => {
  // Blank lines and an escaped tag inside: the update must come back exact.
  const wrapped =
    "<system-update>\nInstructions updated:\n\n\n\n&lt;dcp-system-reminder&gt; is text here.  \n</system-update>"
  const reminder = (text: string) => `<dcp-system-reminder>\n${text}\n</dcp-system-reminder>`
  const user = (...texts: string[]) =>
    ({ role: "user", content: texts.map((text) => ({ type: "text", text })) }) as any

  for (const ref of ["<dcp-message-id>m0041</dcp-message-id>", '<dcp-message-id priority="high">b3</dcp-message-id>', "@41@", "@b3@ [high]"]) {
    const cases: Record<string, any> = {
      "reminder, then reference": user(`${wrapped}\n\n${reminder("one")}\n${ref}`),
      "reference, then reminder": user(`${wrapped}\n${ref}\n\n${reminder("one")}`),
      "several reminders around a reference": user(
        `${wrapped}\n\n${reminder("one")}\n\n${reminder("two")}\n${ref}\n\n${reminder("one")}\n`,
      ),
      "a reminder as a part of its own": user(wrapped, reminder("one"), ref),
    }
    for (const [name, message] of Object.entries(cases)) {
      assert.equal(instructionUpdateText(message), wrapped, `${name}, ${ref}`)
    }
    assert.equal(
      instructionUpdateText(user(`${wrapped}\n\n${reminder("one")}\nand now?\n${ref}`)),
      null,
      `the operator's own words after it, ${ref}`,
    )
  }
  assert.equal(instructionUpdateText(user(`${wrapped}\n\n${reminder("one")}`)), wrapped, "a reminder alone")
  assert.equal(instructionUpdateText(user(`${wrapped}\n\n<dcp-system-reminder>never closed`)), null)
  assert.equal(instructionUpdateText(user(reminder("one"), wrapped)), null, "a reminder in front")
})

test("a bounded replay keeps an instruction update dcp wrote a reminder after", () => {
  const wrapped = "<system-update>\nYou are no longer the Plan agent.\n</system-update>"
  const filler = "x".repeat(MAX_REPLAY_RECENT_MESSAGE_CHARS)
  const prompt = p([
    {
      role: "user",
      content: [{ type: "text", text: `${wrapped}\n\n<dcp-system-reminder>compress now</dcp-system-reminder>\n@4@` }],
    },
    ...Array.from({ length: 120 }, (_, i) => [
      { role: "user", content: [{ type: "text", text: `q${i} ${filler}` }] },
      { role: "assistant", content: [{ type: "text", text: `a${i} ${filler}` }] },
    ]).flat(),
    { role: "user", content: [{ type: "text", text: "go on" }] },
  ])
  const replay = JSON.parse(getClaudeUserMessage(prompt, true)).message.content[0].text as string
  assert.match(replay, /earlier messages omitted/)
  assert.ok(replay.includes(`User: ${wrapped}\n\n`), "the update is kept, without dcp's own blocks")
})

// Issue #114's other half: what a reused Claude session missed while the
// conversation ran under another agent's key is replayed ahead of the
// current message, under its own tag and on the same budget.
test("the messages a session missed are replayed ahead of the current message", () => {
  const prompt = p([
    { role: "user", content: [{ type: "text", text: "one" }] },
    { role: "assistant", content: [{ type: "text", text: "A1" }] },
    { role: "user", content: [{ type: "text", text: "two" }] },
    { role: "assistant", content: [{ type: "text", text: "A2" }] },
    { role: "user", content: [{ type: "text", text: "three" }] },
  ])
  const out = JSON.parse(getClaudeUserMessage(prompt, false, { missed: prompt.slice(2, 4) }))
  const texts = out.message.content.map((b: any) => b.text)
  assert.equal(texts.length, 2)
  assert.match(texts[0], /^<missed_conversation>/)
  assert.match(texts[0], /continued under another opencode agent or model/)
  assert.match(texts[0], /User: two\n\nAssistant: A2/)
  assert.doesNotMatch(texts[0], /User: one/)
  assert.doesNotMatch(texts[0], /conversation_history/)
  assert.equal(texts[1], "three")

  // A replay turn carries everything already, so the gap is ignored there.
  const replay = JSON.parse(getClaudeUserMessage(prompt, true, { missed: prompt.slice(2, 4) }))
  const replayTexts = replay.message.content.map((b: any) => b.text)
  assert.match(replayTexts[0], /^<conversation_history>/)
  assert.ok(!replayTexts.some((t: string) => t.includes("missed_conversation")))

  // And an empty run adds nothing.
  const plain = JSON.parse(getClaudeUserMessage(prompt, false, { missed: [] }))
  assert.deepEqual(plain.message.content.map((b: any) => b.text), ["three"])
})

// --- dcp context reminders -------------------------------------------------
//
// opencode-dcp anchors `<dcp-system-reminder>` blocks into message text, so
// each one is re-sent with every message that carries it. The loudest orders
// the model to call `compress`, which under this provider only exists when
// the operator forwards it. Stripping is opt-in and must switch itself off
// the moment the reminder becomes satisfiable.

const DCP_NUDGE = `<dcp-system-reminder>
CRITICAL WARNING: MAX CONTEXT LIMIT REACHED

You MUST use the \`compress\` tool now. Do not continue normal exploration until compression is handled.
</dcp-system-reminder>`

function nudgedPrompt(): any {
  return p([
    {
      role: "user",
      content: [
        { type: "text", text: "explain the broker" },
        // dcp appends its own message marker after a block, which is why the
        // strip cannot be anchored to the end of a part.
        { type: "text", text: `${DCP_NUDGE}\n<dcp-message-id>msg_1</dcp-message-id>` },
      ],
    },
  ])
}

test("dcp reminders survive by default", () => {
  const out = JSON.parse(getClaudeUserMessage(nudgedPrompt()))
  const text = out.message.content.map((b: any) => b.text ?? "").join("\n")
  assert.match(text, /MAX CONTEXT LIMIT REACHED/, "an upgrade must change nothing")
})

test("stripContextReminders removes the block and keeps everything else", () => {
  const out = JSON.parse(
    getClaudeUserMessage(nudgedPrompt(), false, { stripContextReminders: true }),
  )
  const text = out.message.content.map((b: any) => b.text ?? "").join("\n")
  assert.doesNotMatch(text, /MAX CONTEXT LIMIT REACHED/)
  assert.doesNotMatch(text, /dcp-system-reminder/)
  assert.match(text, /explain the broker/, "the operator's own message is untouched")
  assert.match(text, /<dcp-message-id>msg_1<\/dcp-message-id>/, "trailing metadata survives")
})

test("the strip leaves opencode's own <system-reminder> blocks alone", () => {
  const prompt = p([
    {
      role: "user",
      content: [
        { type: "text", text: "do the thing" },
        { type: "text", text: "<system-reminder>opencode says stay in plan mode</system-reminder>" },
      ],
    },
  ])
  const out = JSON.parse(
    getClaudeUserMessage(prompt, false, { stripContextReminders: true }),
  )
  const text = out.message.content.map((b: any) => b.text ?? "").join("\n")
  assert.match(
    text,
    /stay in plan mode/,
    "those are opencode's instructions to the model, not an unsatisfiable order",
  )
})

test("a message whose only text was a reminder does not take the empty sentinel path", () => {
  const prompt = p([
    { role: "user", content: [{ type: "text", text: "first question" }] },
    { role: "assistant", content: [{ type: "text", text: "answered" }] },
    { role: "user", content: [{ type: "text", text: DCP_NUDGE }] },
  ])
  const out = JSON.parse(
    getClaudeUserMessage(prompt, false, { stripContextReminders: true }),
  )
  assert.doesNotMatch(JSON.stringify(out), /MAX CONTEXT LIMIT REACHED/)
  assert.ok(Array.isArray(out.message.content), "still a well-formed user message")
})

test("the fresh-session rebuild strips them too, where they all replay at once", () => {
  const prompt = p([
    { role: "user", content: [{ type: "text", text: `old turn\n${DCP_NUDGE}` }] },
    { role: "assistant", content: [{ type: "text", text: `sure\n${DCP_NUDGE}` }] },
    { role: "user", content: [{ type: "text", text: "current question" }] },
  ])
  const out = getClaudeUserMessage(prompt, true, { stripContextReminders: true })
  assert.match(out, /old turn/, "the history itself is still rebuilt")
  assert.doesNotMatch(out, /MAX CONTEXT LIMIT REACHED/)
})

test("stripping switches itself off as soon as compress is reachable", () => {
  assert.equal(shouldStripContextReminders({ enabled: true }), true)
  assert.equal(
    shouldStripContextReminders({ enabled: false }),
    false,
    "default off",
  )
  assert.equal(
    shouldStripContextReminders({ enabled: true, proxyTools: ["Task", "Compress"] }),
    false,
    "the plugin's own compress makes the reminder satisfiable",
  )
  assert.equal(
    shouldStripContextReminders({ enabled: true, proxyOpencodeTools: ["compress"] }),
    false,
    "and so does forwarding opencode's",
  )
  assert.equal(
    shouldStripContextReminders({ enabled: true, proxyTools: ["Task", "Bash"] }),
    true,
  )
})
