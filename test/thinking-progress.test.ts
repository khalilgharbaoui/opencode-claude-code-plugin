/**
 * A model that thinks for longer than the start watchdog.
 *
 * Measured on 2.1.358 (Sonnet 5.6, `--thinking enabled --thinking-display
 * summarized`): while the model thinks, the CLI writes about once a second a
 * `system`/`thinking_tokens` frame and a `thinking_delta` with no text and an
 * `estimated_tokens` count. The summary's text comes in one delta when the
 * block ends. The start watchdog counted only a delta with text, so 90 s of
 * thinking read as a silent child: it was killed, the respawn thought the same
 * thought again, and the second fire ended the turn.
 *
 * The frames below are the ones that run wrote, ids shortened. These tests
 * drive the predicates and the line handler on a bare state, so they run
 * everywhere; `test/result-fallback-sleep.test.ts` plays the same frames
 * through a turn with a fake CLI (POSIX only).
 *
 * Usage: npx tsx --test test/thinking-progress.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"

import { createLineHandler, isModelProgress, isThinkingEstimate } from "../src/stream-parser.js"
import { armStartWatchdog, clearFallbackTimer, clearStartWatchdog } from "../src/turn-controller.js"

const SESSION = "90b9a7d9-15b6-409a-b5d7-081fc5866cba"

const THINKING_TOKENS = {
  type: "system",
  subtype: "thinking_tokens",
  estimated_tokens: 250,
  estimated_tokens_delta: 200,
  session_id: SESSION,
  uuid: "248d31be",
}
const EMPTY_THINKING_DELTA = {
  type: "stream_event",
  event: {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "", estimated_tokens: 200 },
  },
  session_id: SESSION,
  parent_tool_use_id: null,
  uuid: "efee1e77",
  thinking_display: "summarized",
  api_message_id: "msg_011CiYgYKb18XNZB7whNfkfZ",
}
const THINKING_BLOCK_START = {
  type: "stream_event",
  event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  session_id: SESSION,
  parent_tool_use_id: null,
}
const REQUESTING = { type: "system", subtype: "status", status: "requesting", session_id: SESSION }

const inner = (frame: any) => frame.event ?? frame

test("a thinking delta with a token estimate and no text is model progress", () => {
  assert.equal(isModelProgress(inner(EMPTY_THINKING_DELTA)), true)
  assert.equal(
    isModelProgress({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "a thought" } } as any),
    true,
    "a delta with text counts as before",
  )
})

test("an empty thinking delta with no estimate, and a thinking block that only opens, prove nothing", () => {
  assert.equal(
    isModelProgress({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } } as any),
    false,
  )
  assert.equal(
    isModelProgress({
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: "", estimated_tokens: 0 },
    } as any),
    false,
  )
  assert.equal(isModelProgress(inner(THINKING_BLOCK_START)), false)
  assert.equal(
    isModelProgress({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "x" } } as any),
    false,
  )
})

test("what counted before still counts, and bookkeeping still does not", () => {
  assert.equal(isModelProgress({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "hi" } } as any), true)
  assert.equal(isModelProgress({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "" } } as any), false)
  assert.equal(
    isModelProgress({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "Read" } } as any),
    true,
  )
  assert.equal(isModelProgress({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } } as any), true)
  assert.equal(isModelProgress({ type: "assistant", message: { content: [] } } as any), false)
  assert.equal(isModelProgress(REQUESTING as any), false)
  assert.equal(isModelProgress({ type: "message_start", message: { id: "msg_1" } } as any), false)
  assert.equal(isModelProgress(THINKING_TOKENS as any), false, "the system frame is no attributable model output")
})

test("the thinking_tokens frame is read as an estimate only when it counts tokens", () => {
  assert.equal(isThinkingEstimate(THINKING_TOKENS as any), true)
  assert.equal(isThinkingEstimate({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50 } as any), true)
  assert.equal(
    isThinkingEstimate({ type: "system", subtype: "thinking_tokens", estimated_tokens: 0, estimated_tokens_delta: 0 } as any),
    false,
  )
  assert.equal(isThinkingEstimate({ type: "system", subtype: "thinking_tokens" } as any), false)
  assert.equal(isThinkingEstimate(REQUESTING as any), false)
  assert.equal(isThinkingEstimate(inner(EMPTY_THINKING_DELTA)), false)
})

/** A turn on a reused headless child whose request has gone out. */
function bareState(overrides: Record<string, unknown> = {}): any {
  return {
    sessionKey: "test-thinking-progress",
    startWatchdog: null,
    startWatchdogMs: 90_000,
    startWatchdogArmedMs: 0,
    startWatchdogBeforeInit: false,
    resultFallbackTimer: null,
    resultFallbackMs: 90_000,
    controllerClosed: false,
    hasReceivedContent: false,
    hasReceivedProgress: false,
    cliCompacting: false,
    requestAwaitingReply: false,
    replyStopReason: null,
    requestStartedAt: 1,
    deadRequestResend: "idle",
    autoContinueState: {},
    activeProcess: { initSeen: true },
    reasoningIds: new Map(),
    reasoningStarted: new Map(),
    toolCallMap: new Map(),
    toolCallsById: new Map(),
    textBlockIndices: new Set(),
    streamedMessageIds: new Set(),
    controller: { enqueue: () => undefined },
    startTextBlock: () => "t",
    endTextBlock: () => undefined,
    proc: {},
    ...overrides,
  }
}

const CONTEXT: any = {
  config: {},
  compactionMode: false,
  modelFallbackArmed: false,
  handleControlRequest: () => false,
  completeResult: () => undefined,
}

function disarm(state: any): void {
  clearStartWatchdog(state)
  clearFallbackTimer(state)
}

for (const [name, frame] of [
  ["thinking_tokens frame", THINKING_TOKENS],
  ["empty thinking delta", EMPTY_THINKING_DELTA],
] as const) {
  test(`the ${name} disarms the start watchdog and hands over to the inactivity watchdog`, () => {
    const state = bareState()
    const onLine = createLineHandler(state, CONTEXT)
    try {
      armStartWatchdog(state)
      onLine(JSON.stringify(REQUESTING))
      assert.ok(state.startWatchdog, "a request that went out is not progress")
      assert.equal(state.hasReceivedProgress, false)
      assert.equal(state.resultFallbackTimer, null)

      onLine(JSON.stringify(frame))
      assert.equal(state.hasReceivedProgress, true)
      assert.equal(state.startWatchdog, null, "the child is working: nothing left to respawn it")
      assert.ok(state.resultFallbackTimer, "from here every line resets the inactivity watchdog")
      assert.equal(state.hasReceivedContent, false, "nothing was shown to the operator")
    } finally {
      disarm(state)
    }
  })
}

test("an estimate in a message that started after a proxied result proves the result was answered (h #g324)", () => {
  const completions = new Map<string, any>([
    ["call-1", { call: { toolCallId: "call-1" }, result: "ok", recoveryRequired: false }],
  ])
  const state = bareState({ activeProcess: { initSeen: true, pendingProxyCompletions: completions } })
  const onLine = createLineHandler(state, CONTEXT)
  const messageStart = {
    type: "stream_event",
    event: { type: "message_start", message: { id: "msg_011CiYgYKb18XNZB7whNfkfZ", model: "claude-sonnet-5-6" } },
    session_id: SESSION,
    parent_tool_use_id: null,
  }
  try {
    onLine(JSON.stringify(EMPTY_THINKING_DELTA))
    assert.equal(completions.size, 1, "no message has started since the result was handed over")
    onLine(JSON.stringify(messageStart))
    onLine(JSON.stringify(THINKING_TOKENS))
    assert.equal(completions.size, 1, "the system line names no thread, so it proves nothing here")
    onLine(JSON.stringify(EMPTY_THINKING_DELTA))
    assert.equal(completions.size, 0, "the model is answering the request that carried the result")
  } finally {
    disarm(state)
  }
})

test("a child that stops in the middle of a thought is still closed, by the inactivity watchdog", async () => {
  let closed = 0
  const state = bareState({
    resultFallbackMs: 40,
    activeProcess: undefined,
    closeHandler: () => {
      closed++
    },
  })
  const onLine = createLineHandler(state, CONTEXT)
  try {
    onLine(JSON.stringify(THINKING_TOKENS))
    onLine(JSON.stringify(EMPTY_THINKING_DELTA))
    await new Promise((resolve) => setTimeout(resolve, 20))
    onLine(JSON.stringify(THINKING_TOKENS))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(closed, 0, "each line starts the wait over")
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(closed, 1, "silence after the last estimate closes the turn")
    assert.equal(state.watchdogClose?.phase, "mid-reply")
  } finally {
    disarm(state)
  }
})
