import type {
  LanguageModelV3FinishReason,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import { generateId } from "./ids.js"
import type { ClaudeStreamMessage } from "./types.js"
import type { ActiveProcess } from "./session-manager.js"
import type { ProxyMcpServer } from "./proxy-mcp.js"
import type { PendingProxyCall } from "./proxy-broker.js"
import type { AutoContinueState } from "./auto-continue.js"
import type { ModelRefusal } from "./model-fallback.js"
import type { AccountBlockKind } from "./account-failover.js"
import type { PromptBlock, StreamTimeoutPhase } from "./cli-events.js"

/**
 * The turn's own mutable state, lifted out of `doStreamForHost`'s `start()`
 * closure verbatim.
 *
 * Nothing here is new. Every field was a `let` or a `const` collection shared
 * by the line handler, the close handler, the batched drain, the two
 * watchdogs, the result fallback, auto-continue, the failover and
 * fallback-chain branches and `completeResult`, all of which closed over one
 * scope. Naming that scope is the whole change: the handlers can now be read,
 * and moved, one at a time, and the comment on each field says which invariant
 * owns it so a later edit knows what it is standing on.
 *
 * One `TurnState` per turn, created inside `start()` so the env-derived
 * timings below are re-read per turn exactly as they were.
 */

/**
 * Metadata the terminal `result` frame contributes to `providerMetadata`.
 * A type alias, not an interface: the AI SDK's `JSONObject` needs an implicit
 * index signature, which TypeScript grants an anonymous object type (what this
 * was inline) and refuses an interface.
 */
export type TurnResultMeta = {
  sessionId?: string
  costUsd?: number
  durationMs?: number
  durationApiMs?: number
  numTurns?: number
  usage?: ClaudeStreamMessage["usage"]
  modelUsage?: ClaudeStreamMessage["modelUsage"]
  permissionDenials?: ClaudeStreamMessage["permission_denials"]
}

/** One entry of the content-block-index keyed tool table. */
export interface TurnToolCallEntry {
  id: string
  name: string
  inputJson: string
  started: boolean
  /**
   * The opencode-side name `tool-input-start` went out under, set only when
   * `started`. A step that ends before this block closes has to finish the
   * part itself, and a `tool-call` must carry the name its `tool-input-start`
   * did (h #g190).
   */
  mappedName?: string
}

export interface TurnState {
  // ---- Facts fixed for the whole turn -------------------------------------

  /** The stream every handler writes into. One controller per turn. */
  readonly controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  /** The plugin's session key (`sk`): every session-manager and broker call keys on it. */
  readonly sessionKey: string
  /** Spawn cwd, as resolved by `resolveSpawnCwdForSession`; a respawn reuses it. */
  readonly cwd: string
  /** The binary this turn spawned; a respawn must reuse it or it crosses accounts. */
  readonly cliPath: string
  /** Passed to a respawn so `claudeSpawnEnv` strips the key the same way. */
  readonly ignoreAnthropicApiKey?: boolean
  /** `verbatimPrompts`, for the envelopes the controller writes itself (h #g276). */
  readonly verbatimPrompts: boolean
  /** Bound `this.toUsage`, so a moved handler keeps the model's own conversion. */
  readonly toUsage: (raw?: ClaudeStreamMessage["usage"]) => LanguageModelV3Usage
  /** Bound `this.toFinishReason`, same reason. */
  readonly toFinishReason: (
    reason?: "stop" | "tool-calls" | "error",
  ) => LanguageModelV3FinishReason
  /** Wire-inactivity delay; `CLAUDE_CODE_RESULT_FALLBACK_MS` is the test seam. */
  readonly resultFallbackMs: number
  /** Start-watchdog delay; `CLAUDE_CODE_START_WATCHDOG_MS` is the test seam. */
  readonly startWatchdogMs: number
  /**
   * A `/compact` turn. What it says is stored as the summary (h #g214), so the
   * watchdog writes no note into it and never resends its request (h #g323).
   */
  readonly compactionMode: boolean
  /** The served model's registered window, which caps a first-turn reading. */
  readonly contextWindow: number

  // ---- Spawn slots --------------------------------------------------------
  // Filled by the spawn block before any handler is attached, and replaced
  // together by the start watchdog's respawn. Declared non-optional because
  // every reader runs after that point, exactly as the `let proc:
  // ChildProcess` they replaced did.

  /** The `ActiveProcess` this turn is attached to; a respawn swaps it. */
  activeProcess: ActiveProcess | undefined
  /** The child. Every stdin write asking for work pairs with `noteTurnStarted`. */
  proc: import("child_process").ChildProcess
  /** The child's line emitter. `cleanupTurn` must detach from this exact object. */
  lineEmitter: import("events").EventEmitter
  /** argv the child was spawned with; the respawn path appends `--resume` to it. */
  cliArgs: string[]
  /** The turn's proxy MCP server, reused across a respawn rather than rebuilt. */
  proxyServer: ProxyMcpServer | null

  // ---- Text blocks --------------------------------------------------------

  /** The open text part, or null. Every `▌` note needs a part of its own. */
  currentTextId: string | null
  /** Content-block indices that are text, so `content_block_stop` closes the part. */
  readonly textBlockIndices: Set<number>
  /** Open a text part, closing any open one first. */
  startTextBlock(): string
  /** Close the open text part, if there is one. */
  endTextBlock(): void

  // ---- Reasoning ----------------------------------------------------------

  /** Content-block index to reasoning part id. Cleared by `conversation_reset`. */
  readonly reasoningIds: Map<number, string>
  /** Whether `reasoning-start` was emitted for that index: only a non-empty `thinking_delta` starts one. */
  readonly reasoningStarted: Map<number, boolean>
  /** Whether the stream already carried thinking text, so the assistant-frame fallback stays quiet. */
  hadThinkingTextFromStream: boolean

  // ---- Turn lifecycle -----------------------------------------------------

  /**
   * This turn has asked the Claude CLI to do work: it wrote the envelope, or
   * it resolved a parked proxy call and set the CLI's turn going again. False
   * means the turn is still being prepared, which is what the abort handler
   * reads to decide that there is nothing to interrupt and nothing to release
   * (h #g182). Never true for a turn that only reused an idle process.
   */
  cliAskedForWork: boolean
  /**
   * `stream-start` has been enqueued. The abort handler is registered before
   * the spawn now, so it can be the first thing to touch the controller, and
   * enqueuing `stream-start` twice is a protocol violation rather than a
   * throw.
   */
  streamStarted: boolean
  /** A terminal `result` was seen. A close without one is a crash, not a stop. */
  turnCompleted: boolean
  /** The stream is finished. Every handler returns early on it. */
  controllerClosed: boolean
  /** `cleanupTurn` ran; it is idempotent so every exit path may call it. */
  cleanedUp: boolean
  /** A buffered `result` from between turns: its late proxy results need recovery. */
  unattendedTurnEnded: boolean
  /** What a respawn re-sends: this turn's envelope, or the late-result message. */
  watchdogMessage: string
  /** Broker subscription for this turn; `cleanupTurn` drops it. */
  pendingProxyUnsubscribe: (() => void) | null
  /** `/btw` inline sink; its unregister deletes only its own sink. */
  asideSinkUnregister: (() => void) | null

  // ---- Watchdogs ----------------------------------------------------------

  /** Wire-inactivity timer. Reset by every line; never arms before content. */
  resultFallbackTimer: ReturnType<typeof setTimeout> | null
  /** Start watchdog timer, armed only on the fresh-turn write path. */
  startWatchdog: ReturnType<typeof setTimeout> | null
  /**
   * The delay the armed start watchdog was given, and whether that was the
   * longer one a child gets before its first `system`/`init` (h #g256). The
   * parser re-arms on that `init`, so a child that answers its MCP wait and
   * then goes silent is still caught one ordinary delay later.
   */
  startWatchdogArmedMs: number
  startWatchdogBeforeInit: boolean
  /** First fire respawns, a second ends the turn. */
  respawnAttempted: boolean
  /**
   * The CLI announced an API request (`system`/`status` with `status:
   * "requesting"`, measured on 2.1.322 about 4 ms before every request) and no
   * answer has started since (`message_start`, or an unstreamed `assistant`
   * frame). What tells a request that got no answer from a reply that stopped
   * (h #g323).
   */
  requestAwaitingReply: boolean
  /**
   * Claude Code is compacting its own context before its next request: from
   * its `system`/`status` `compacting` frame to the `status` frame that closes
   * it, or the `compact_boundary`. It writes nothing while the summary is
   * written, so both watchdogs wait the compaction window meanwhile
   * (`noteCompactionStatus`).
   */
  cliCompacting: boolean
  /** The newest API call's `stop_reason`, from its `message_delta`; null until one arrives. */
  replyStopReason: string | null
  /**
   * The once-per-turn resend of a request that got no answer (h #g323):
   * `idle` until the watchdog uses it, `interrupting` while the CLI's answer
   * to the interrupt is awaited (its `result` is not this turn's answer and is
   * dropped), `resent` once the continuation went out or the resend gave up.
   */
  deadRequestResend: "idle" | "interrupting" | "resent"
  /**
   * Set by the inactivity watchdog right before it closes the turn, so the
   * close handler does not report a CLI crash that did not happen (h #g323).
   * `errorText` null means the reply had finished and the turn ends as a stop.
   */
  watchdogClose: { phase: StreamTimeoutPhase; errorText: string | null } | null

  // ---- Progress -----------------------------------------------------------

  /** The operator has seen text. Gates the inactivity watchdog and the abort grace. */
  hasReceivedContent: boolean
  /**
   * The model did something: text, a tool block, or thinking, which the CLI
   * may show only as a token estimate until the block ends. Disarms the start
   * watchdog.
   */
  hasReceivedProgress: boolean
  /** A `stream_event` envelope was seen, so the whole `assistant` frame is a duplicate. */
  gotPartialEvents: boolean
  /**
   * The API message ids whose content was streamed in this turn
   * (`content_block_start` under that id's `message_start`). An `assistant`
   * frame with an id outside it was never streamed: Claude Code fell back to a
   * non-streaming request, and that frame is the only copy of the reply
   * (h #g300). `streamingMessageId` is the id the next content block belongs
   * to; `streamedBlockWithoutId` is set when a block streamed with no id known,
   * after which no frame can be told apart and every one is a duplicate again.
   */
  streamedMessageIds: Set<string>
  streamingMessageId: string | undefined
  streamedBlockWithoutId: boolean

  // ---- The auto-continue window -------------------------------------------
  // `resetAutoContinueWindow` clears these on every nudge, which is why they
  // can never answer the silent-turn question.

  /** All visible text since the last nudge. */
  visibleTextSinceContinue: string
  /** Visible text of the current block only, for final-answer detection. */
  lastVisibleTextSinceContinue: string
  /** Reasoning since the last nudge. */
  hadReasoningSinceContinue: boolean
  /** CLI tool activity since the last nudge. */
  hadToolActivitySinceContinue: boolean
  /** Proxy tool activity since the last nudge; also gates the result-boundary grace. */
  hadProxyActivitySinceContinue: boolean

  // ---- Stream-scoped snapshot ---------------------------------------------
  // The same four signals for the whole stream. `isSilentTurn` reads these,
  // never the counters above.

  /** Any visible text this whole stream. */
  sawVisibleText: boolean
  /** Any reasoning this whole stream; the silent-turn note says so. */
  sawReasoning: boolean
  /** Any CLI tool activity this whole stream. */
  sawToolActivity: boolean
  /** Any proxy tool activity this whole stream. */
  sawProxyActivity: boolean

  /** The CLI's own stop reason, which `shouldAutoContinueIncompleteTurn` treats as authoritative. */
  lastStopReason: string | null
  /** Attempts, elapsed, abort and the AskUserQuestion latch. */
  readonly autoContinueState: AutoContinueState

  // ---- Tool bookkeeping ---------------------------------------------------

  /** Keyed by content-block index and MUST be deleted at `content_block_stop`. */
  readonly toolCallMap: Map<number, TurnToolCallEntry>
  /** Ids opencode runs itself, so the CLI's own `tool_result` must not be forwarded. */
  readonly skipResultForIds: Set<string>
  /** Tool call id to its MAPPED name: a `tool-result` must carry the name its `tool-call` did. */
  readonly toolCallsById: Map<string, { id: string; name: string; input: unknown }>
  /**
   * Ids a `tool-call` part has already gone out for. Three different frames
   * can be the first to need one (the block's close, the CLI's own result, the
   * end of a step that waits on a proxied call), and opencode aborts a part
   * that gets two (h #g190).
   */
  readonly toolCallEmittedIds: Set<string>
  /**
   * Ids a `tool-result` part has already gone out for. The CLI's result can
   * precede the block's close, so without this the close re-registers an id
   * that is already finished and the step's closeout answers it a second time
   * (h #g190).
   */
  readonly toolCallAnsweredIds: Set<string>
  /**
   * Whether the newest CLI-executed tool result this step was an error
   * (`block.is_error`), or undefined when the step had none. The turn-history
   * sample reads it at the `result` to mark a turn that ended on a failed
   * tool (h #g251): the CLI's own refusal of a tool the model called is the
   * measured case, a subagent opencode then reports as failed.
   */
  lastCliToolResultError: boolean | undefined

  // ---- The terminal result ------------------------------------------------

  /** Filled by the `result` frame; the close handler's finish reads it too. */
  resultMeta: TurnResultMeta
  /**
   * Usage of the newest `assistant` frame that was a real API call, for the
   * whole stream. A finish's usage is read by opencode as context occupancy,
   * and `result.usage` is summed over the turn, so every finish that reports
   * a result's usage goes through `lastCallContextUsage` with this. A
   * zero-usage (`<synthetic>`) frame must never overwrite it.
   */
  lastCallUsage: ClaudeStreamMessage["usage"]
  /**
   * When the request behind `lastCallUsage` was sent: the CLI's
   * `system`/`status` `requesting` frame comes about 4 ms before each request
   * (measured on 2.1.322, h #g323), so this is the earliest moment the call
   * can have touched the prompt cache. The cache keepalive counts its TTL
   * from here (h #g330), erring early, which is the safe direction.
   */
  lastCallAt: number | undefined
  /** When the newest `requesting` frame arrived; see `lastCallAt`. */
  requestStartedAt: number | undefined
  /**
   * The transcript entry Claude's reply has reached so far: the uuid of the
   * newest `assistant` frame that was Claude's own (not the CLI's error
   * reply), the session it was written in, and whether it was a tool call.
   * The `result` records it as the turn's checkpoint, which an undo or edit
   * later cuts a copy of the session at (h #g282), with the frame's last text
   * block, which a fork into another opencode session is matched on (h #g305).
   */
  lastReplyEntry: { uuid: string; sessionId?: string; toolUse: boolean; text?: string } | undefined
  /** Subtype of a failing `result`, so the finish reports an error not a stop. */
  resultFailure: string | undefined
  /**
   * Set only by a REJECTED rate-limit event, the CLI's own `rate_limit` reply,
   * or a known account-limit text. The note and the switch form both read it.
   */
  accountLimitHit: { resetsAt?: number; window?: string; resetsText?: string } | null
  /**
   * A `rate_limit_event` on this turn said the CLI served it from paid extra
   * usage (`isServedOnExtraUsage`). Never a limit: the turn continues. Read by
   * the cost line that names what paid (`turnStatsPayer`).
   */
  servedOnExtraUsage: boolean
  /**
   * The credential this turn's `system`/`init` frame named (`oauth`, `none`
   * or a key source), for the cost line's payer (h #g342). Undefined until
   * an `init` arrives.
   */
  apiKeySource?: string
  /**
   * The sentence of a CLI API-error reply this turn already rendered. A
   * failing `result` repeats it verbatim as `result`, and rendering both put
   * the same sentence on screen twice (measured on a refused model, h #g209).
   */
  apiErrorTextShown: string | null
  /**
   * Whether this turn ends with the `▌ **usage limit:**` note (h #g194).
   * Decided in ONE place, the `result` frame in src/stream-parser.ts, because
   * two things read it and they must never disagree: that frame suppresses the
   * CLI's own error text when the note is coming, and `completeResult` writes
   * the note itself after the switch form and the fallback chain have each had
   * their chance to take the turn instead.
   */
  usageLimitNote: boolean
  /**
   * The CLI's own sentence for the failure that ended a COMPACTION turn, or
   * null. A compaction turn's text is what opencode stores as the summary, so
   * a failed one renders none of the CLI's error prose (a usage limit became
   * the whole of a stored summary, issue #90); the sentence is carried here
   * instead, for the `error` stream part `completeResult` ends the turn on.
   * Never read outside compaction. (h #g214)
   */
  compactionFailureText: string | null
  /** Read from the `error` kind on the CLI's failure reply, never from its text. */
  accountBlock: AccountBlockKind | null
  /** Set only when a fallback is armed, so a turn with no chain is unchanged. */
  modelRefusal: ModelRefusal | null
  /**
   * A message Claude Code ended before the model saw it (a `UserPromptSubmit`
   * hook), from its `system`/`informational` frame. Whether it was this turn's
   * own message or one steered into a turn that went on is only known at the
   * `result`, which sets `ownPromptBlocked`. (h #g314)
   */
  promptBlock: PromptBlock | null
  /** This turn's own message was ended: no API call, nothing answered. */
  ownPromptBlocked: boolean
  /**
   * The CLI answered this turn with its own failure reply (a `<synthetic>`
   * assistant frame, `is_api_error_message` or an `error` kind), which it
   * writes to the transcript right after the user's message. A turn that
   * failed this way on a usage limit or an account block left a session that
   * holds the message, so its resume record is written (h #g315).
   */
  cliFailureReply: boolean

  // ---- The batched drain --------------------------------------------------

  /**
   * The subagent dispatch gate, or null when `subagentDispatch` is off, which
   * is the default. Given the batch the drain is about to emit, it returns the
   * form to raise instead, or null to emit the batch exactly as today. Held on
   * the state rather than closed over because `drainNow` lives in
   * `src/turn-controller.ts` and the gate needs this turn's prologue
   * (the account topology, the live registry, the dispatching session).
   */
  subagentDispatchForm:
    | ((calls: PendingProxyCall[]) => import("./plan-mode-question.js").QuestionToolCall | null)
    | null

  /** Proxy calls waiting to leave in one `tool-calls` finish. */
  readonly drainBuffer: PendingProxyCall[]
  /** Quiet timer for the drain and for the result boundary; they share it. */
  drainTimer: ReturnType<typeof setTimeout> | null
  /**
   * `parallelWebfetch`: a batch of read-only calls waits for the reply's
   * `message_stop` before it drains (h #g289).
   */
  readonly holdReadOnlyDrain: boolean
  /** True between an assistant message's `message_start` and its `message_stop`. */
  replyStreaming: boolean
  /** When the oldest call in `drainBuffer` arrived, for the read-only hold's cap. */
  drainHeldSince: number | null
  /** The `result` whose completion the boundary is holding, or null. */
  pendingResultCompletion: (() => void) | null

  // ---- Handler slots ------------------------------------------------------
  // Assigned once the handlers exist. Held here rather than closed over so the
  // respawn path, which detaches and re-attaches all three, can read them out
  // of the state instead of out of a scope above it.

  lineHandler: (line: string) => void
  closeHandler: () => void
  procErrorHandler: (err: Error) => void
  /** Centralised per-turn teardown; idempotent. */
  cleanupTurn: () => void
}

export interface TurnStateInit {
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  sessionKey: string
  cwd: string
  cliPath: string
  ignoreAnthropicApiKey?: boolean
  /** Stamp the nudge and a late proxy result `client_composed`. Default false. */
  verbatimPrompts?: boolean
  /** `parallelWebfetch`. Absent is off, which keeps hand-built states unchanged. */
  holdReadOnlyDrain?: boolean
  compactionMode?: boolean
  /** `registeredContextWindow` of the served model. Absent is 200,000. */
  contextWindow?: number
  /** This turn's envelope, which is also what a respawn re-sends. */
  userMsg: string
  /** `autoContinueEnabledFor(compactionMode, configured)`, resolved by the caller. */
  autoContinueEnabled: AutoContinueState["enabled"]
  toUsage: (raw?: ClaudeStreamMessage["usage"]) => LanguageModelV3Usage
  toFinishReason: (
    reason?: "stop" | "tool-calls" | "error",
  ) => LanguageModelV3FinishReason
}

/**
 * Wire-inactivity watchdog delay. Read per turn, because the regression test
 * sets the env var between runs.
 *
 * 90 s, not 60 (h #g318, corrected by h #g320): one measured turn streamed a
 * large tool input with no output for about 72 s and was cut off at 60 s. A
 * longer window saves nothing more: most closes were the Mac asleep (h #g316)
 * and the rest dead streams that no window revives.
 */
export function resolveResultFallbackMs(): number {
  const env = process.env.CLAUDE_CODE_RESULT_FALLBACK_MS
  const parsed = env ? Number.parseInt(env, 10) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 90_000
}

/** Start watchdog delay, read per turn for the same reason. */
function resolveStartWatchdogMs(): number {
  const env = process.env.CLAUDE_CODE_START_WATCHDOG_MS
  const parsed = env ? Number.parseInt(env, 10) : NaN
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 90_000
}

/**
 * A slot the spawn block fills before anything reads it. The closure this
 * replaced declared `let proc: ChildProcess` with no initialiser and relied on
 * the same guarantee, so the cast keeps every call site identical rather than
 * spreading `!` through code that was moved verbatim.
 */
function unassigned<T>(): T {
  return undefined as unknown as T
}

export function createTurnState(init: TurnStateInit): TurnState {
  const state: TurnState = {
    controller: init.controller,
    sessionKey: init.sessionKey,
    cwd: init.cwd,
    cliPath: init.cliPath,
    ignoreAnthropicApiKey: init.ignoreAnthropicApiKey,
    verbatimPrompts: init.verbatimPrompts === true,
    toUsage: init.toUsage,
    toFinishReason: init.toFinishReason,
    resultFallbackMs: resolveResultFallbackMs(),
    startWatchdogMs: resolveStartWatchdogMs(),
    compactionMode: init.compactionMode === true,
    contextWindow: init.contextWindow ?? 200_000,

    activeProcess: undefined,
    proc: unassigned(),
    lineEmitter: unassigned(),
    cliArgs: unassigned(),
    proxyServer: null,

    currentTextId: null,
    textBlockIndices: new Set<number>(),
    startTextBlock(): string {
      if (state.currentTextId) {
        state.controller.enqueue({ type: "text-end", id: state.currentTextId })
      }
      const id = generateId()
      state.currentTextId = id
      state.controller.enqueue({ type: "text-start", id } as any)
      return id
    },
    endTextBlock(): void {
      if (state.currentTextId) {
        state.controller.enqueue({ type: "text-end", id: state.currentTextId })
        state.currentTextId = null
      }
    },

    reasoningIds: new Map<number, string>(),
    reasoningStarted: new Map<number, boolean>(),
    hadThinkingTextFromStream: false,

    cliAskedForWork: false,
    streamStarted: false,
    turnCompleted: false,
    controllerClosed: false,
    cleanedUp: false,
    unattendedTurnEnded: false,
    watchdogMessage: init.userMsg,
    pendingProxyUnsubscribe: null,
    asideSinkUnregister: null,

    resultFallbackTimer: null,
    startWatchdog: null,
    startWatchdogArmedMs: 0,
    startWatchdogBeforeInit: false,
    respawnAttempted: false,
    requestAwaitingReply: false,
    cliCompacting: false,
    replyStopReason: null,
    deadRequestResend: "idle",
    watchdogClose: null,

    hasReceivedContent: false,
    hasReceivedProgress: false,
    gotPartialEvents: false,
    streamedMessageIds: new Set(),
    streamingMessageId: undefined,
    streamedBlockWithoutId: false,

    visibleTextSinceContinue: "",
    lastVisibleTextSinceContinue: "",
    hadReasoningSinceContinue: false,
    hadToolActivitySinceContinue: false,
    hadProxyActivitySinceContinue: false,

    sawVisibleText: false,
    sawReasoning: false,
    sawToolActivity: false,
    sawProxyActivity: false,

    lastStopReason: null,
    autoContinueState: {
      enabled: init.autoContinueEnabled,
      attempts: 0,
      startedAt: Date.now(),
      noProgressCount: 0,
    },

    toolCallMap: new Map<number, TurnToolCallEntry>(),
    skipResultForIds: new Set<string>(),
    toolCallsById: new Map<string, { id: string; name: string; input: unknown }>(),
    toolCallEmittedIds: new Set<string>(),
    toolCallAnsweredIds: new Set<string>(),
    lastCliToolResultError: undefined,

    resultMeta: {},
    lastCallUsage: undefined,
    lastCallAt: undefined,
    requestStartedAt: undefined,
    lastReplyEntry: undefined,
    resultFailure: undefined,
    accountLimitHit: null,
    servedOnExtraUsage: false,
    apiErrorTextShown: null,
    usageLimitNote: false,
    compactionFailureText: null,
    accountBlock: null,
    modelRefusal: null,
    promptBlock: null,
    ownPromptBlocked: false,
    cliFailureReply: false,

    subagentDispatchForm: null,
    drainBuffer: [],
    drainTimer: null,
    holdReadOnlyDrain: init.holdReadOnlyDrain === true,
    replyStreaming: false,
    drainHeldSince: null,
    pendingResultCompletion: null,

    lineHandler: unassigned(),
    closeHandler: unassigned(),
    procErrorHandler: unassigned(),
    cleanupTurn: unassigned(),
  }
  return state
}

/**
 * The JSON input accumulated for a CLI-executed call that is still streaming,
 * as a string, or `"{}"` when the block is gone or empty, or its input is cut
 * off in the middle: opencode 2 fails the whole step on a provider-executed
 * call whose input is not JSON (h #g367). The entry is keyed by content-block
 * index and deleted when the block closes (h #g76), so this is a scan over the
 * few blocks of one assistant message.
 */
export function cliToolCallInputJson(state: TurnState, id: string): string {
  for (const entry of state.toolCallMap.values()) {
    if (entry.id !== id) continue
    try {
      JSON.parse(entry.inputJson)
      return entry.inputJson
    } catch {
      return "{}"
    }
  }
  return "{}"
}

/**
 * Emit the `tool-call` part for a CLI-executed id, at most once per turn.
 *
 * `tool-input-start` goes out at `content_block_start`, and until (h #g190)
 * the matching `tool-call` went out only at `content_block_stop`. Both the
 * CLI's own `tool_result` and the end of a step waiting on a proxied call can
 * arrive before that, and each of them needs the part completed, so all three
 * call this and the first one wins.
 */
export function emitCliToolCall(
  state: TurnState,
  id: string,
  name: string,
  inputJson: string,
  executed: boolean,
): void {
  if (state.toolCallEmittedIds.has(id)) return
  state.toolCallEmittedIds.add(id)
  state.controller.enqueue({
    type: "tool-call",
    toolCallId: id,
    toolName: name,
    input: inputJson,
    providerExecuted: executed,
  } as any)
}
