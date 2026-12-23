/**
 * Claude Code's own compaction and the watchdogs.
 *
 * Measured on 2.1.340: an automatic compaction writes one `system`/`status`
 * frame with `status: "compacting"`, then nothing while the summary is
 * written, then `status: null` with `compact_result` and the
 * `compact_boundary`. Summaries of about 370K tokens took 38 to 96 s, so the
 * 90 s start watchdog killed them, the respawn wrote the summary again from
 * scratch, and the second fire ended the turn with the start-watchdog error.
 *
 * These drive `noteCompactionStatus` on a bare state, so they run everywhere;
 * `test/result-fallback-sleep.test.ts` runs the same frames through a turn
 * with a fake CLI (POSIX only).
 *
 * Usage: npx tsx --test test/compaction-watchdog.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { afterEach, test } from "node:test"

import {
  COMPACTION_WATCHDOG_MS,
  _setCompactionWatchdogMs,
  armStartWatchdog,
  clearFallbackTimer,
  clearStartWatchdog,
  noteCompactionStatus,
  startResultFallback,
  _setResultFallbackClock,
} from "../src/turn-controller.js"

afterEach(() => {
  _setCompactionWatchdogMs(null)
  _setResultFallbackClock(null)
})

const COMPACTING = { type: "system", subtype: "status", status: "compacting", compact_output_chars: 0 } as any
const COMPACTED = { type: "system", subtype: "status", status: null, compact_result: "success" } as any
const COMPACT_FAILED = {
  type: "system",
  subtype: "status",
  status: null,
  compact_result: "failed",
  compact_error: "too_few_groups",
} as any
const BOUNDARY = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { trigger: "auto", pre_tokens: 375_218, post_tokens: 11_812 },
} as any
const REQUESTING = { type: "system", subtype: "status", status: "requesting" } as any

/** A turn on a reused headless child that has written nothing yet. */
function bareState(overrides: Record<string, unknown> = {}): any {
  return {
    sessionKey: "test-compaction-watchdog",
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
    requestAwaitingReply: true,
    requestStartedAt: 1,
    deadRequestResend: "idle",
    autoContinueState: {},
    activeProcess: { initSeen: true },
    ...overrides,
  }
}

function disarm(state: any): void {
  clearStartWatchdog(state)
  clearFallbackTimer(state)
}

test("a compaction gives the armed start watchdog the compaction window, and its end the ordinary delay", () => {
  const state = bareState()
  try {
    armStartWatchdog(state)
    assert.equal(state.startWatchdogArmedMs, 90_000)

    noteCompactionStatus(state, COMPACTING)
    assert.equal(state.cliCompacting, true)
    assert.equal(state.startWatchdogArmedMs, COMPACTION_WATCHDOG_MS)
    assert.ok(state.startWatchdog, "still armed")

    noteCompactionStatus(state, COMPACTED)
    assert.equal(state.cliCompacting, false)
    assert.equal(state.startWatchdogArmedMs, 90_000)
    assert.ok(state.startWatchdog, "armed again for the request after the summary")
  } finally {
    disarm(state)
  }
})

test("the request after the summary is counted from the compaction's end", () => {
  const state = bareState({ requestStartedAt: 1 })
  try {
    noteCompactionStatus(state, COMPACTING)
    assert.equal(state.requestStartedAt, 1, "the compaction is not the request")
    const before = Date.now()
    noteCompactionStatus(state, COMPACTED)
    assert.ok(state.requestStartedAt >= before)
    assert.equal(state.requestAwaitingReply, true, "the request still awaits its answer")
  } finally {
    disarm(state)
  }
})

test("a failed compaction closes the window too", () => {
  const state = bareState()
  try {
    armStartWatchdog(state)
    noteCompactionStatus(state, COMPACTING)
    noteCompactionStatus(state, COMPACT_FAILED)
    assert.equal(state.cliCompacting, false)
    assert.equal(state.startWatchdogArmedMs, 90_000)
  } finally {
    disarm(state)
  }
})

test("a boundary closes the window when no closing status came", () => {
  const state = bareState()
  try {
    armStartWatchdog(state)
    noteCompactionStatus(state, COMPACTING)
    noteCompactionStatus(state, BOUNDARY)
    assert.equal(state.cliCompacting, false)
    assert.equal(state.startWatchdogArmedMs, 90_000)
  } finally {
    disarm(state)
  }
})

test("frames outside a compaction change nothing", () => {
  const state = bareState()
  try {
    armStartWatchdog(state)
    noteCompactionStatus(state, REQUESTING)
    noteCompactionStatus(state, COMPACTED)
    noteCompactionStatus(state, BOUNDARY)
    assert.equal(state.cliCompacting, false)
    assert.equal(state.startWatchdogArmedMs, 90_000)
    assert.equal(state.requestStartedAt, 1)
  } finally {
    disarm(state)
  }
})

test("a re-arm while compacting keeps the window, and an announced retry still adds on top", () => {
  const state = bareState()
  try {
    noteCompactionStatus(state, COMPACTING)
    armStartWatchdog(state)
    assert.equal(state.startWatchdogArmedMs, COMPACTION_WATCHDOG_MS)
    armStartWatchdog(state, COMPACTION_WATCHDOG_MS)
    assert.equal(state.startWatchdogArmedMs, 90_000 + COMPACTION_WATCHDOG_MS)
  } finally {
    disarm(state)
  }
})

test("a compaction holds the inactivity watchdog once content has arrived", async () => {
  // The inactivity watchdog arms only after content. 40 ms ordinary delay,
  // 400 ms compaction window: at 120 ms it must still be armed, and the
  // turn must not have been closed.
  _setCompactionWatchdogMs(400)
  let closed = 0
  const state = bareState({
    hasReceivedContent: true,
    resultFallbackMs: 40,
    closeHandler: () => {
      closed++
    },
    controller: { enqueue: () => undefined },
    startTextBlock: () => "t",
    endTextBlock: () => undefined,
    activeProcess: undefined,
  })
  try {
    startResultFallback(state)
    noteCompactionStatus(state, COMPACTING)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(closed, 0, "not closed during the compaction")
    assert.ok(state.resultFallbackTimer, "still armed")
    noteCompactionStatus(state, COMPACTED)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(closed, 1, "the ordinary delay applies again after the compaction")
  } finally {
    disarm(state)
  }
})

test("the compaction window is bounded: a compaction that outlasts it is still caught", async () => {
  _setCompactionWatchdogMs(50)
  let fired = 0
  const state = bareState({
    hasReceivedContent: true,
    resultFallbackMs: 10,
    closeHandler: () => {
      fired++
    },
    controller: { enqueue: () => undefined },
    startTextBlock: () => "t",
    endTextBlock: () => undefined,
    activeProcess: undefined,
  })
  try {
    noteCompactionStatus(state, COMPACTING)
    startResultFallback(state)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(fired, 0)
    await new Promise((resolve) => setTimeout(resolve, 80))
    assert.equal(fired, 1)
  } finally {
    disarm(state)
  }
})

// A typed `/compact`, measured on 2.1.346: `compacting` with no
// `compact_output_chars` and no `requesting` before it, then nothing for the
// summary, `status: null` with `compact_result`, a `compact_boundary` with
// `trigger: "manual"` and a `result` with `num_turns: 0`. The plugin sends
// none (its messages are stamped `client_composed`), but one is held the same
// way, and with no request waiting nothing is re-timed.
const TYPED_COMPACTING = { type: "system", subtype: "status", status: "compacting" } as any
const MANUAL_BOUNDARY = {
  type: "system",
  subtype: "compact_boundary",
  compact_metadata: { trigger: "manual", pre_tokens: 49_280, post_tokens: 941, duration_ms: 3_646 },
} as any

test("a typed /compact opens and closes the window the same way, and re-times no request", () => {
  const state = bareState({ requestAwaitingReply: false, requestStartedAt: 1 })
  try {
    armStartWatchdog(state)
    noteCompactionStatus(state, TYPED_COMPACTING)
    assert.equal(state.startWatchdogArmedMs, COMPACTION_WATCHDOG_MS)
    noteCompactionStatus(state, COMPACTED)
    noteCompactionStatus(state, MANUAL_BOUNDARY)
    assert.equal(state.cliCompacting, false)
    assert.equal(state.startWatchdogArmedMs, 90_000)
    assert.equal(state.requestStartedAt, 1, "no request was waiting")
  } finally {
    disarm(state)
  }
})

test("a fire that comes late during a compaction waits the window again, as any late fire does (h #g316)", async () => {
  _setCompactionWatchdogMs(60)
  let now = 1_000_000
  _setResultFallbackClock(() => now)
  let closed = 0
  const state = bareState({
    hasReceivedContent: true,
    resultFallbackMs: 10,
    closeHandler: () => {
      closed++
    },
    controller: { enqueue: () => undefined },
    startTextBlock: () => "t",
    endTextBlock: () => undefined,
    activeProcess: undefined,
  })
  try {
    noteCompactionStatus(state, COMPACTING)
    startResultFallback(state)
    // The Mac slept through the compaction: the timer fires ten minutes late.
    now += 10 * 60_000
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(closed, 0, "a late fire re-arms instead of closing")
    assert.ok(state.resultFallbackTimer, "armed again, still with the window")
    assert.equal(state.cliCompacting, true)
    // The clock now runs with the timer, so the next fire is on time.
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(closed, 1)
  } finally {
    disarm(state)
  }
})
