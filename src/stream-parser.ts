import { generateId } from "./ids.js"
import type { ClaudeCodeConfig, ClaudeStreamMessage } from "./types.js"
import type { TurnState, TurnToolCallEntry } from "./turn-state.js"
import { emitCliToolCall } from "./turn-state.js"
import { log } from "./logger.js"
import { mapTool, isWebSearchTool, isWebSearchHandledByCli } from "./tool-mapping.js"
import { applyTaskCreateToolResult } from "./todo-ledger.js"
import {
  compactionForkSource,
  getClaudeSessionId,
  rewindForkSource,
  setClaudeSessionId,
} from "./session-manager.js"
import { forgetConversationCheckpoints } from "./conversation-gap.js"
import { reportFastModeState } from "./fast-mode.js"
import {
  describeResultFailure,
  describeSchemaFailure,
  formatPromptBlockedNote,
  formatRefusalFallbackNote,
  formatResultFailureNote,
  resultStartupDetail,
  resultStartupReason,
  SCHEMA_FAILURE_STOP_REASON,
  isRateLimitRejected,
  isServedOnExtraUsage,
  parseCredentialExpiresAt,
  parsePromptBlock,
  parseRateLimitEvent,
  parseRefusalFallback,
  parseSystemInit,
  reportCompactBoundary,
  reportConversationReset,
  reportRefusalFallback,
  reportHookEvent,
  reportRateLimitEvent,
  reportSystemInit,
  reportToolProgress,
  resetsAtToMs,
} from "./cli-events.js"
import {
  EXTRA_USAGE_STATUS,
  extraUsageState,
  recordLoginExpiry,
  recordRateLimitObservation,
  recordUsageReading,
  resolveLoginExpiryWarnDays,
} from "./account-usage.js"
import { noteApiCreditCall, noteApiCreditLogin, noteApiCreditResult } from "./api-credit-ledger.js"
import { noteExtraUsageLogin } from "./extra-usage-fetch.js"
import {
  accountBlockKind,
  formatAccountBlockNote,
  isAccountLimitError,
  limitFactsFromText,
  recallAccountLimit,
  rememberAccountLimit,
} from "./account-failover.js"
import {
  extractTurnStats,
  footerCostUsd,
  formatTurnStatsBlock,
  turnPayer,
  turnStatsLogPayload,
} from "./turn-stats.js"
import {
  recordResultCost,
  takeBudgetNote,
  takeResultCost,
  type TurnBudget,
} from "./budget-ledger.js"
import { isTerminalForkSource } from "./terminal-sessions.js"
import { noteTurnOutput } from "./turn-history.js"
import { formatAskUserQuestion, isAskUserQuestionTool } from "./ask-user-question.js"
import { createExitPlanModeQuestionCall } from "./plan-mode-question.js"
import { PROXY_TOOL_PREFIX } from "./proxy-mcp.js"
import {
  modelRefusalFromAssistant,
  modelRefusalFromResult,
  provesModelServing,
  type ModelFallbackAttempt,
} from "./model-fallback.js"
import {
  clearFallbackTimer,
  clearStartWatchdog,
  currentDrainQuietMs,
  deliverPendingCompletions,
  finishWithQuestionCall,
  finishAwaitingPlanApproval,
  noteAnnouncedRetry,
  noteCompactionStatus,
  noteProxyActivity,
  noteProxyResultsAnswered,
  noteReasoning,
  noteStartWatchdogInit,
  noteToolActivity,
  noteVisibleText,
  resetLastVisibleTextBlock,
  scheduleResultBoundary,
  startResultFallback,
} from "./turn-controller.js"

/**
 * The Claude CLI stream-json line handler, moved out of `doStreamForHost`'s
 * `start()` closure verbatim.
 *
 * It is the largest thing that was in there and the densest in invariants:
 * `toolCallMap` deleted at `content_block_stop`, `tool-input-delta` gated on
 * `started` while `inputJson` accumulates either way, `signature_delta`
 * ignored quietly, a reasoning part started only on the first non-empty
 * `thinking_delta`, the twin `AskUserQuestion` and `ExitPlanMode` sites on the
 * partial and the whole-message paths, and the `conversation_reset` clear of
 * exactly the four index-keyed collections. None of that changed: the body
 * below is the same text, reading its state off `TurnState` and the twelve
 * values it took from the turn's prologue off `StreamParserContext`.
 */

/**
 * What the handler needs beyond the turn's own state. Everything here is
 * fixed for the turn except `attempt`, which the handler writes
 * (`attempt.serving`) because the model-fallback chain reads it back after
 * the handler returns, and `completeResult`, which stays in the model because
 * it also reads the failover gate and the chain.
 */
export interface StreamParserContext {
  config: ClaudeCodeConfig
  compactionMode: boolean
  fastMode: boolean
  planModeQuestionActive: boolean
  /** The interactive transport, whose TUI parks on `ExitPlanMode`'s dialog. */
  interactive: boolean
  /**
   * This turn's envelope replays the conversation's history as text into a
   * session that held none of it, so a hook ending it leaves that session
   * empty (h #g314).
   */
  replayCarried: boolean
  /** The account this turn spawned on; the account-block note names it. */
  sourceAccount: string
  /**
   * The account whose CLI is actually answering, which is what a usage
   * reading describes (`recordUsageReading`, h #g244). It differs from
   * `sourceAccount` under `"off"` and `"ask"` while an override is moving this
   * account's work elsewhere.
   */
  usageAccount: string
  /** That account's config dir, for the account-block note's login command. */
  accountConfigDir: string | undefined
  /** Whether a usage limit should end the turn on the switch form. */
  failoverAskActive: boolean
  /**
   * The account a usage limit or an account block on this turn moves the same
   * request to (`accountFailover: "auto"`), or undefined for none. Chosen on
   * the first call, which is made only once the turn has failed on its
   * account, and the same answer every time after, so this parser and
   * `completeResult` agree. When there is one, the failing account's own prose
   * must stay out of the turn: the other account's answer follows it in the
   * same assistant message.
   */
  autoFailoverTarget: () => string | undefined
  /**
   * Whether a usage limit should end the turn on the `▌ **usage limit:**`
   * note, the complement of `failoverAskActive` (h #g194); a turn
   * `autoFailoverTarget` moves elsewhere drops it too (h #g236). The limit itself is
   * not known until the `result` frame, which is where this becomes
   * `TurnState.usageLimitNote`.
   */
  usageLimitNoteActive: boolean
  /** The other configured accounts, for a note that names where to move the work. */
  failoverAccounts: readonly string[]
  /**
   * The session budget this turn keeps (`maxBudgetUsd`, h #g245), or null when
   * there is none, which is a default install.
   */
  budget: TurnBudget | null
  /** Whether a refusal on this turn may move to the next model in the chain. */
  modelFallbackArmed: boolean
  attempt?: ModelFallbackAttempt
  /**
   * Claude Code moved this child to `model` after a safety refusal, for the
   * rest of its life (`model_refusal_fallback`, h #g300): the spawn record
   * names it from here on.
   */
  onRefusalFallback?: (model: string) => void
  /**
   * A `result` on an account served on paid extra usage, this turn or as the
   * store still has it (h #g342): the sidebar's extra-usage amount is read
   * again, when `showExtraUsage` shows it.
   */
  onExtraUsage?: () => void
  handleControlRequest: (
    msg: ClaudeStreamMessage,
    proc: import("child_process").ChildProcess,
  ) => boolean
  completeResult: (msg: ClaudeStreamMessage) => void
}

/**
 * Stream delta types we handle explicitly. `signature_delta` is listed as
 * known-and-silent: it carries encrypted thinking-block signatures that
 * are opaque to clients (the server uses them to reconstitute thinking
 * across turns), so there's nothing for us to do but ignore it.
 */
const KNOWN_DELTA_TYPES = new Set([
  "thinking_delta",
  "text_delta",
  "input_json_delta",
  "signature_delta",
])

const PROXY_RESULT_BOUNDARY_GRACE_MS = 250

let proxyResultBoundaryGraceMs = PROXY_RESULT_BOUNDARY_GRACE_MS

/**
 * Test seam: `null` restores the default. A test whose call has to arrive
 * inside this window after a `result` widens it instead of racing it, as
 * `_setDrainQuietMs` does for the drain window (h #g286).
 */
export function _setProxyResultBoundaryGraceMs(ms: number | null): void {
  proxyResultBoundaryGraceMs = ms ?? PROXY_RESULT_BOUNDARY_GRACE_MS
}

/**
 * Register, and complete the `tool-call` part of, a CLI-executed call whose
 * content block has not closed yet, so a `tool_result` that arrives first can
 * still be paired. Returns the registration, or `undefined` when the id names
 * no open block the plugin started a part for (a skipped tool, a proxy call,
 * or an id from an earlier message). See (h #g190).
 */
function adoptOpenCliToolCall(
  state: TurnState,
  ctx: StreamParserContext,
  id: string,
): { id: string; name: string; input: unknown } | undefined {
  for (const entry of state.toolCallMap.values()) {
    if (entry.id !== id || !entry.started || !entry.mappedName) continue
    let parsedInput: Record<string, unknown> = {}
    try {
      parsedInput = JSON.parse(entry.inputJson || "{}")
    } catch {}
    const { input: mappedInput, executed } = mapTool(entry.name, parsedInput, {
      webSearch: ctx.config.webSearch,
      sessionId: getClaudeSessionId(state.sessionKey),
      toolUseId: entry.id,
    })
    const registration = { id: entry.id, name: entry.mappedName, input: parsedInput }
    state.toolCallsById.set(entry.id, registration)
    emitCliToolCall(state, entry.id, entry.mappedName, JSON.stringify(mappedInput), executed)
    return registration
  }
  return undefined
}

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

/**
 * Whether a frame, already unwrapped from its `stream_event` envelope, shows
 * the model itself at work: an `assistant` message with content, a tool block
 * opening, a text delta, or a thinking delta. It disarms the start watchdog
 * and arms the inactivity watchdog, which every later line then resets.
 *
 * A thinking delta counts by its text OR by its token estimate. Measured on
 * 2.1.358 (Sonnet 5.6, `--thinking enabled --thinking-display summarized`,
 * the request's `thinking.type` being `adaptive`): while the model thinks, the
 * CLI writes about once a second a `system`/`thinking_tokens` frame and a
 * `thinking_delta` whose `thinking` is `""` and whose `estimated_tokens` is
 * the growth since the last one. The summary's text comes in ONE delta when
 * the block ends (3,928 and 4,039 characters, 30 s and 28 s after the block
 * opened). Counting only a delta with text, a model that thought for longer
 * than the start watchdog's 90 s was taken for a child that wrote nothing,
 * although it wrote two lines a second: the child was killed in the middle of
 * its answer, the respawn's `--resume` thought the same thought again, and the
 * second fire ended the turn with the start-watchdog error. On 2026-12-30 that
 * ended four subagent turns in fifteen minutes; in three days of transcripts
 * the slowest first block that survived was a thinking block of 14,443
 * characters, complete 74 s after its request.
 *
 * An empty delta with no estimate stays what it was, nothing: a thinking
 * block that opens and streams no text must not start a reasoning part, and
 * proves no work either.
 */
export function isModelProgress(msg: ClaudeStreamMessage): boolean {
  if (msg.type === "assistant") return !!msg.message?.content?.length
  if (msg.type === "content_block_start") return msg.content_block?.type === "tool_use"
  if (msg.type !== "content_block_delta") return false
  if (msg.delta?.type === "text_delta") return !!msg.delta.text
  if (msg.delta?.type !== "thinking_delta") return false
  return !!msg.delta.thinking || positive((msg.delta as { estimated_tokens?: unknown }).estimated_tokens)
}

/**
 * The `system`/`thinking_tokens` frame that precedes each of those deltas:
 * `estimated_tokens` so far and `estimated_tokens_delta` since the last one.
 * Read for liveness only, never for a tally: the CLI's schema calls it an
 * approximate figure for spinners, and the billed number is the usage's own
 * `output_tokens_details.thinking_tokens` (h #g191). It carries no
 * `parent_tool_use_id`, so it holds the watchdogs like the delta it comes
 * with but is no proof that a proxied result was answered (h #g324).
 */
export function isThinkingEstimate(msg: ClaudeStreamMessage): boolean {
  if (msg.type !== "system" || msg.subtype !== "thinking_tokens") return false
  const frame = msg as { estimated_tokens?: unknown; estimated_tokens_delta?: unknown }
  return positive(frame.estimated_tokens_delta) || positive(frame.estimated_tokens)
}

export function createLineHandler(
  state: TurnState,
  ctx: StreamParserContext,
): (line: string) => void {
  return (line: string) => {
    if (!line.trim()) return
    if (state.controllerClosed) return

    // Any line from the CLI counts as activity — reset the inactivity
    // watchdog so mid-turn pauses between blocks don't get killed.
    startResultFallback(state)

    try {
      const outer: ClaudeStreamMessage = JSON.parse(line)

      // Unwrap stream_event envelope (--include-partial-messages).
      // Inner event uses the same content_block_* / message_* shape.
      const msg: ClaudeStreamMessage =
        outer.type === "stream_event" && outer.event
          ? { ...outer.event, session_id: outer.session_id }
          : outer

      const modelProgress = isModelProgress(msg)
      if (modelProgress || isThinkingEstimate(msg)) {
        state.hasReceivedProgress = true
        clearStartWatchdog(state)
        startResultFallback(state)
      }
      // Not `modelProgress` alone: what proves a proxied result was used is
      // narrower (h #g324).
      noteProxyResultsAnswered(state, outer, msg, modelProgress)

      // Read before anything is enqueued for this message, because the
      // chain runner keys its withhold-or-flush decision on these two
      // flags and reads them only after the handler has returned.
      // `modelProgress` above cannot stand in: it counts the CLI's own
      // synthetic error reply, which is precisely a refusal.
      if (ctx.attempt && !ctx.attempt.serving && provesModelServing(msg)) {
        ctx.attempt.serving = true
      }
      if (ctx.modelFallbackArmed && !state.modelRefusal) {
        state.modelRefusal = modelRefusalFromAssistant(msg)
      }

      if (outer.type === "stream_event") {
        state.gotPartialEvents = true
        // Which API messages streamed their content, so an `assistant` frame
        // for one that did not can be told apart from a duplicate (h #g300).
        // The envelope names its message (`api_message_id`, 2.1.293 to
        // 2.1.322, equal to the `assistant` frame's `message.id`); the
        // `message_start` id stands in where it does not.
        const envelopeId = (outer as { api_message_id?: unknown }).api_message_id
        if (msg.type === "message_start") {
          const id = (msg.message as { id?: unknown } | undefined)?.id
          state.streamingMessageId = typeof id === "string" && id.length > 0 ? id : undefined
        } else if (msg.type === "content_block_start") {
          const id =
            typeof envelopeId === "string" && envelopeId.length > 0 ? envelopeId : state.streamingMessageId
          if (id) state.streamedMessageIds.add(id)
          else state.streamedBlockWithoutId = true
        }
      }
      // Whether a reply is still streaming, for the drain's read-only hold
      // (h #g289): its read-only calls can still arrive until `message_stop`.
      if (msg.type === "message_start") state.replyStreaming = true
      if (msg.type === "message_stop" || msg.type === "result") state.replyStreaming = false

      // Where the current API call stands, for the inactivity watchdog's
      // wording and its one resend (h #g323). Measured on 2.1.322: `requesting`
      // comes about 4 ms before each request, `message_start` when its answer
      // starts, `message_delta` with the call's `stop_reason`. An `assistant`
      // frame with no streamed start (h #g300) or a `<synthetic>` error reply
      // is an answer too.
      if (msg.type === "system" && msg.subtype === "status" && (msg as { status?: unknown }).status === "requesting") {
        state.requestAwaitingReply = true
        state.replyStopReason = null
        state.requestStartedAt = Date.now()
      }
      if (msg.type === "message_start" || msg.type === "assistant" || msg.type === "result") {
        state.requestAwaitingReply = false
      }
      if (msg.type === "message_start") state.replyStopReason = null
      if (msg.type === "message_delta" && typeof (msg as any).delta?.stop_reason === "string") {
        state.replyStopReason = (msg as any).delta.stop_reason
      }
      // Claude Code compacting its own context ahead of that request writes
      // nothing until the summary is done, which on a long conversation
      // outlasts both watchdogs' ordinary delay.
      if (msg.type === "system" && (msg.subtype === "status" || msg.subtype === "compact_boundary")) {
        noteCompactionStatus(state, msg)
      }

      // The watchdog interrupted a request that got no answer and is about to
      // ask the same process to go on (h #g323). The `result` the interrupt
      // produces (measured: `error_during_execution`, `aborted_streaming`, 2 to
      // 4 ms after it) ends the abandoned attempt, not this turn: nothing below
      // may finish the turn on it. The resend writes the continuation once the
      // session manager has seen the CLI go idle.
      if (
        msg.type === "result" &&
        state.deadRequestResend === "interrupting" &&
        !state.autoContinueState.aborted
      ) {
        clearFallbackTimer(state)
        log.info("dropping the result of the interrupted request; the turn goes on", {
          sessionKey: state.sessionKey,
          subtype: msg.subtype,
        })
        return
      }

      if (ctx.handleControlRequest(msg, state.proc)) {
        return
      }

      log.debug("stream message", {
        type: msg.type,
        subtype: msg.subtype,
      })

      // Handle system init
      if (msg.type === "system" && msg.subtype === "init") {
        // The child got past its MCP servers: the start watchdog's longer
        // pre-`init` delay gives way to the configured one (h #g256).
        noteStartWatchdogInit(state)
        if (msg.session_id) {
          setClaudeSessionId(state.sessionKey, msg.session_id)
          log.info("session initialized", {
            claudeSessionId: msg.session_id,
          })
        }
        reportFastModeState(msg, ctx.fastMode, "init")
        const apiKeySource = parseSystemInit(msg)?.apiKeySource
        // How the account logs in, for `apiCredits` (h #g343): only an API
        // key spends the API credit. A map lookup unless it is configured.
        noteApiCreditLogin(ctx.usageAccount, apiKeySource)
        // And for `showExtraUsage` (h #g344): an API-key account is never
        // read. A map lookup unless the watch runs and the login changed.
        noteExtraUsageLogin(ctx.usageAccount, apiKeySource)
        // Which credential this turn bills to, for the cost line's payer
        // (h #g342). A reused process writes `init` on every turn, so this is
        // always the current one.
        if (apiKeySource) state.apiKeySource = apiKeySource
        reportSystemInit(msg, {
          ignoreAnthropicApiKey: ctx.config.ignoreAnthropicApiKey,
          configDir: ctx.accountConfigDir,
        })
      }

      // The CLI compacted its own context. Nothing else tells the user
      // that everything before this point is now a summary.
      if (msg.type === "system" && msg.subtype === "compact_boundary") {
        // A cut before the boundary would bring back the long conversation
        // the CLI just summarised because it was nearly full (h #g282).
        forgetConversationCheckpoints(state.sessionKey)
        const note = reportCompactBoundary(msg)
        if (note) {
          state.controller.enqueue({ type: "text-delta", id: state.startTextBlock(), delta: note })
          state.endTextBlock()
        }
      }

      // A hook the user configured ran. Only the SessionStart family
      // reaches a plugin spawn (everything else needs
      // `--include-hook-events`, which the plugin never passes), and a
      // failing one is silent today: the turn succeeds, the context the
      // hook was meant to add is simply absent. The reporter warns once
      // and keeps the row for `/claude-code-doctor`; it writes no
      // transcript note, because a broken hook is a property of the
      // session rather than of this answer.
      if (msg.type === "system") {
        reportHookEvent(msg)
      }

      // The CLI failed an API attempt and says how long it will wait before
      // the next one; neither watchdog may take that backoff for silence
      // (h #g316).
      if (msg.type === "system" && msg.subtype === "api_retry") {
        noteAnnouncedRetry(state, msg)
      }

      // A `UserPromptSubmit` hook (or a Claude plugin's code module) ended a
      // message before the model saw it. This turn's own message then ends the
      // turn on a `success` result with no API call, which read as an empty
      // reply under a `no reply` note saying nothing failed; one steered into a
      // running turn is dropped while the turn goes on. Which of the two it was
      // is decided at the `result`. Only the outcome is read: the frame's
      // `content` repeats the whole prompt the hook refused. (h #g314)
      const promptBlock = parsePromptBlock(msg)
      if (promptBlock) {
        state.promptBlock = promptBlock
        log.warn("claude code ended a message before the model saw it", {
          sessionKey: state.sessionKey,
          kind: promptBlock.kind,
          promptKept: promptBlock.promptKept,
          reasonChars: promptBlock.reason?.length ?? 0,
        })
        return
      }

      // The CLI is still inside a tool it is running itself. Nothing is
      // enqueued: the watchdog reset this frame is worth already happened
      // at the top of the handler, and the rest is a log line naming the
      // tool and how long it has been going.
      if (msg.type === "tool_progress") {
        reportToolProgress(msg)
        return
      }

      // Claude Code started a new conversation (`/clear`, plan-mode
      // exit). Content-block indices restart with it, so nothing keyed
      // by index may survive: a stale `toolCallMap` entry re-emits a
      // finished tool call on the new conversation's first block, the
      // failure fixed on 2026-09-06. The Claude session id needs nothing
      // here; the `system/init` that follows carries the new one.
      if (msg.type === "conversation_reset") {
        const note = reportConversationReset(msg)
        if (note) {
          state.toolCallMap.clear()
          state.reasoningIds.clear()
          state.reasoningStarted.clear()
          state.textBlockIndices.clear()
          state.controller.enqueue({ type: "text-delta", id: state.startTextBlock(), delta: note })
          state.endTextBlock()
        }
        return
      }

      // Claude Code answered a safety refusal on another model, which only
      // happens when the operator turned its fallback back on
      // (`CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=0`, h #g300). The swap is
      // silent everywhere else: the `result` is a plain success and every
      // model-keyed record names the model the operator picked. So the child
      // remembers the model it now runs, and the reply says it, between the
      // refused model's text and the fallback model's answer. Never on a
      // compaction turn, whose text becomes the stored summary (h #g214).
      if (msg.type === "system" && msg.subtype === "model_refusal_fallback") {
        const fallback = parseRefusalFallback(msg)
        if (fallback) {
          reportRefusalFallback(fallback)
          if (fallback.scope === "session") {
            if (state.activeProcess) state.activeProcess.refusalFallbackModel = fallback.fallbackModel
            ctx.onRefusalFallback?.(fallback.fallbackModel)
            if (!ctx.compactionMode) {
              state.controller.enqueue({
                type: "text-delta",
                id: state.startTextBlock(),
                delta: formatRefusalFallbackNote(fallback),
              })
              state.endTextBlock()
            }
          }
        }
        return
      }

      // Not returned from: the reply's own text still renders below.
      const block = accountBlockKind(msg)
      if (block) state.accountBlock = block

      // A rejection is why the turn is about to fail. Put it in the
      // transcript so the reason does not live only in a log file that
      // is off by default.
      if (msg.type === "rate_limit_event") {
        // Parsed separately from the reporter, which dedupes per
        // process and returns null on a repeat: the second rejection in
        // a session is still a rejection this turn has to act on.
        const info = parseRateLimitEvent(msg)
        // Served from paid extra usage (h #g342): not a limit, the turn goes
        // on. The cost line names it, and the account is recorded as on
        // extra usage until the window resets rather than as refused.
        const onExtraUsage = !!info && isServedOnExtraUsage(info)
        if (onExtraUsage) state.servedOnExtraUsage = true
        if (info && isRateLimitRejected(info)) {
          state.accountLimitHit = {
            resetsAt: info.resetsAt ?? info.overageResetsAt,
            window: info.rateLimitType,
          }
          // Kept for the rest of the window, because a later limited turn on
          // a reused child gets no event of its own. See
          // `rememberAccountLimit`.
          rememberAccountLimit(ctx.sourceAccount, state.accountLimitHit)
        }
        // Every event is a reading, not only a rejection: the window filling
        // up is what lets the operator hear about it before the wall
        // (h #g244). Recorded on every turn, compaction and subagents
        // included, because it is a fact about the account; only the note is
        // kept to the turns that can speak (`completeResult`).
        // Every window the event carries is a reading of its own
        // (`unifiedWindows`, h #g266), not only the one that limits.
        if (info) {
          recordRateLimitObservation(ctx.usageAccount, {
            window: info.rateLimitType,
            status: onExtraUsage ? EXTRA_USAGE_STATUS : info.status,
            utilization: info.utilization,
            resetsAt: resetsAtToMs(info.resetsAt),
            windows: info.windows
              ? Object.fromEntries(
                  Object.entries(info.windows).map(([window, own]) => [
                    window,
                    { utilization: own.utilization, resetsAt: resetsAtToMs(own.resetsAt) },
                  ]),
                )
              : undefined,
          })
        }
        const note = reportRateLimitEvent(msg)
        if (note) {
          state.controller.enqueue({ type: "text-delta", id: state.startTextBlock(), delta: note })
          state.endTextBlock()
        }
        return
      }

      // content_block_start
      if (
        msg.type === "content_block_start" &&
        msg.content_block &&
        msg.index !== undefined
      ) {
        const block = msg.content_block
        const idx = msg.index

        if (block.type === "thinking") {
          noteReasoning(state)
          const reasoningId = generateId()
          state.reasoningIds.set(idx, reasoningId)
        }

        if (block.type === "text") {
          state.textBlockIndices.add(idx)
          // New text block — clear last-block buffer so final-answer
          // detection only considers this block's contents, not earlier
          // mid-task narration.
          resetLastVisibleTextBlock(state)
          if (block.text) {
            if (!state.currentTextId) state.startTextBlock()
            state.controller.enqueue({
              type: "text-delta",
              id: state.currentTextId!,
              delta: block.text,
            })
            noteVisibleText(state, block.text)
            state.hasReceivedContent = true
          }
        }

        if (block.type === "tool_use" && block.id && block.name) {
          noteToolActivity(state)
          const entry: TurnToolCallEntry = {
            id: block.id,
            name: block.name,
            inputJson: "",
            started: false,
          }
          state.toolCallMap.set(idx, entry)

          if (
            block.name !== "AskUserQuestion" &&
            block.name !== "ask_user_question" &&
            block.name !== "ExitPlanMode" &&
            !block.name.startsWith(PROXY_TOOL_PREFIX)
          ) {
            const { name: mappedName, skip, executed } = mapTool(
              block.name,
              undefined,
              {
                webSearch: ctx.config.webSearch,
                sessionId: getClaudeSessionId(state.sessionKey),
                toolUseId: block.id,
              },
            )
            if (!skip) {
              entry.started = true
              entry.mappedName = mappedName
              state.controller.enqueue({
                type: "tool-input-start",
                id: block.id,
                toolName: mappedName,
                providerExecuted: executed,
              } as any)
              log.info("tool started", {
                name: block.name,
                mappedName,
                id: block.id,
              })
            }
          }
        }
      }

      // content_block_delta
      if (
        msg.type === "content_block_delta" &&
        msg.delta &&
        msg.index !== undefined
      ) {
        const delta = msg.delta
        const idx = msg.index

        if (delta.type === "thinking_delta" && delta.thinking) {
          noteReasoning(state)
          state.hadThinkingTextFromStream = true
          const reasoningId = state.reasoningIds.get(idx)
          if (reasoningId) {
            if (!state.reasoningStarted.get(idx)) {
              state.controller.enqueue({
                type: "reasoning-start",
                id: reasoningId,
              } as any)
              state.reasoningStarted.set(idx, true)
            }
            state.controller.enqueue({
              type: "reasoning-delta",
              id: reasoningId,
              delta: delta.thinking,
            } as any)
          }
        }

        if (delta.type === "text_delta" && delta.text) {
          if (!state.currentTextId) state.startTextBlock()
          state.controller.enqueue({
            type: "text-delta",
            id: state.currentTextId!,
            delta: delta.text,
          })
          noteVisibleText(state, delta.text)
          state.hasReceivedContent = true
        }

        if (delta.type === "input_json_delta" && delta.partial_json) {
          const tc = state.toolCallMap.get(idx)
          if (tc) {
            tc.inputJson += delta.partial_json
            // Only forward deltas for tool calls whose tool-input-start
            // was actually emitted. Skipped tools (CLAUDE_INTERNAL_TOOLS,
            // TaskCreate/TaskUpdate, CLI-internal WebSearch, AskUserQuestion,
            // ExitPlanMode, proxy tools) never get a named start part, so
            // forwarding their deltas makes opencode's AI SDK bridge fall
            // back to a nameless pending part rendered as `⚙ unknown`.
            if (tc.started) {
              state.controller.enqueue({
                type: "tool-input-delta",
                id: tc.id,
                delta: delta.partial_json,
              } as any)
            }
          }
        }

        if (!KNOWN_DELTA_TYPES.has(delta.type)) {
          log.debug("unrecognized content_block_delta type", {
            type: delta.type,
            idx,
            keys: Object.keys(delta),
          })
        }
      }

      // content_block_stop
      if (
        msg.type === "content_block_stop" &&
        msg.index !== undefined
      ) {
        const idx = msg.index

        const reasoningId = state.reasoningIds.get(idx)
        if (reasoningId && state.reasoningStarted.get(idx)) {
          state.controller.enqueue({
            type: "reasoning-end",
            id: reasoningId,
          } as any)
          state.reasoningStarted.delete(idx)
        }

        if (state.textBlockIndices.has(idx)) {
          state.endTextBlock()
          state.textBlockIndices.delete(idx)
        }

        const tc = state.toolCallMap.get(idx)
        if (tc) {
          // Block indices restart at 0 on every assistant message, and a
          // turn can hold several (tool_use -> tool_result -> answer).
          // Without this delete the entry outlives its message, so the
          // next message's block at the same index re-emits a tool-call
          // for an id opencode already completed. That second part never
          // gets a result, opencode aborts it at stream end, and a
          // subagent's `task` call reports "Tool execution aborted"
          // even though the child answered correctly.
          state.toolCallMap.delete(idx)
          let parsedInput: any = {}
          try {
            parsedInput = JSON.parse(tc.inputJson || "{}")
          } catch {}

          if (isAskUserQuestionTool(tc.name)) {
            // Latch: the model handed control to the operator. Block any
            // auto-continue nudge for the rest of the turn so it can't
            // proceed on its own before the operator replies.
            state.autoContinueState.sawAskUserQuestion = true
            const askId = state.startTextBlock()
            state.controller.enqueue({
              type: "text-delta",
              id: askId,
              delta: formatAskUserQuestion(parsedInput),
            })
            state.endTextBlock()
          } else if (tc.name === "ExitPlanMode") {
            const plan = (parsedInput?.plan as string) || ""

            if (ctx.planModeQuestionActive) {
              // Approval bridge: render the plan, then hand the
              // yes/no back to opencode's own `question` tool and end
              // the turn on "tool-calls" so the outer loop runs it.
              const questionCall = createExitPlanModeQuestionCall(
                state.sessionKey,
                tc.id,
                plan,
              )
              const planId = state.startTextBlock()
              state.controller.enqueue({
                type: "text-delta",
                id: planId,
                delta: questionCall.text,
              })
              finishWithQuestionCall(state, questionCall)
              return
            }

            const planId = state.startTextBlock()
            state.controller.enqueue({
              type: "text-delta",
              id: planId,
              delta: `\n\n${plan}\n\n---\n**Do you want to proceed with this plan?** (yes/no)\n`,
            })
            state.endTextBlock()
          } else if (
            isWebSearchTool(tc.name) &&
            isWebSearchHandledByCli(ctx.config.webSearch)
          ) {
            // Claude CLI runs WebSearch internally. Forwarding the
            // "WebSearch" tool-call part would render an invalid tool
            // row in opencode (no registry entry), so show the query
            // as a text line instead. The result stays CLI-internal.
            const query =
              typeof parsedInput?.query === "string"
                ? parsedInput.query
                : JSON.stringify(parsedInput)
            const searchId = state.startTextBlock()
            state.controller.enqueue({
              type: "text-delta",
              id: searchId,
              delta: `\n> **Web search:** ${query}\n`,
            })
            state.endTextBlock()
          } else if (tc.name.startsWith(PROXY_TOOL_PREFIX)) {
            noteProxyActivity(state)
            log.debug("ignoring proxy tool_use block; broker handles it", {
              name: tc.name,
              id: tc.id,
            })
          } else {
            const {
              name: mappedName,
              input: mappedInput,
              executed,
              skip,
            } = mapTool(tc.name, parsedInput, {
              webSearch: ctx.config.webSearch,
              sessionId: getClaudeSessionId(state.sessionKey),
              toolUseId: tc.id,
            })

            if (!skip && !state.toolCallAnsweredIds.has(tc.id)) {
              // Not re-registered once the result has gone out: the CLI can
              // send that before this close, and a re-registered id gets a
              // second, placeholder result at the end of a step that waits on
              // a proxied call (h #g190).
              state.toolCallsById.set(tc.id, {
                id: tc.id,
                name: mappedName,
                input: parsedInput,
              })
              if (!executed) state.skipResultForIds.add(tc.id)
              // A no-op when the CLI's own result already completed this part
              // (h #g190); otherwise the ordinary path.
              emitCliToolCall(state, tc.id, mappedName, JSON.stringify(mappedInput), executed)
            }
            log.info("tool call complete", {
              name: tc.name,
              mappedName,
              id: tc.id,
              executed,
            })
          }
        }
      }

      // Capture protocol-level stop_reason from the streaming
      // `message_delta` event (sent right before the final
      // `message_stop`). Any non-empty value is the source-of-truth
      // for why the turn ended — used to bypass the keyword heuristic.
      if (
        state.gotPartialEvents &&
        msg.type === "message_delta" &&
        typeof (msg as any).delta?.stop_reason === "string"
      ) {
        state.lastStopReason = (msg as any).delta.stop_reason
      }
      // The same event carries the call's real output count, once per API
      // call (the `assistant` frames carry a placeholder: 6 against the
      // call's 41, measured on 2.1.293). The turn's running total is the
      // progress estimate's live channel (h #g251).
      if (msg.type === "message_delta") {
        const output = (msg as any).usage?.output_tokens
        if (typeof output === "number") noteTurnOutput(state.sessionKey, output)
      }

      // assistant message (complete, not streaming).
      // When --include-partial-messages is on, this is a duplicate of
      // what we already streamed via content_block_* events. Skip it
      // for content, but still capture stop_reason from it for the
      // non-partial path.
      if (
        msg.type === "assistant" &&
        msg.message &&
        typeof (msg.message as any).stop_reason === "string"
      ) {
        state.lastStopReason = (msg.message as any).stop_reason
      }
      // An API call arrives as one `assistant` frame per content block (with
      // or without partial messages), all sharing that call's usage, so the
      // newest frame is the newest call. Its input and cache counters are
      // final; its `output_tokens` is a placeholder, which is why output
      // comes from the `result`. The CLI's `<synthetic>` frames carry all
      // zeros and are not a call.
      const callUsage = msg.type === "assistant" ? msg.message?.usage : undefined
      if (
        callUsage &&
        (callUsage.input_tokens ?? 0) +
          (callUsage.cache_read_input_tokens ?? 0) +
          (callUsage.cache_creation_input_tokens ?? 0) >
          0
      ) {
        state.lastCallUsage = callUsage
        // The request this usage belongs to, for the cache keepalive's TTL
        // (h #g330); a CLI that sends no `requesting` frame is timed by its
        // frame instead, which is later and only shortens the margin.
        state.lastCallAt = state.requestStartedAt ?? Date.now()
        // What an API-key account has left of its monthly API credit, while
        // the turn still runs (`apiCredits`, h #g358). A map lookup unless it
        // is configured; the read is throttled, on a timer, off the turn.
        noteApiCreditCall(ctx.usageAccount)
      }
      // Where Claude's reply has reached in its transcript, for the turn's
      // checkpoint (h #g282): each `assistant` frame is one record and carries
      // that record's uuid. The CLI's own error replies (a limit, a refused
      // model, an expired login) are records too, but not Claude's turn, and a
      // turn that ends on one records no checkpoint anyway.
      if (
        msg.type === "assistant" &&
        typeof msg.uuid === "string" &&
        msg.uuid.length > 0 &&
        (msg as { is_api_error_message?: unknown }).is_api_error_message !== true &&
        typeof msg.error !== "string" &&
        msg.message?.model !== "<synthetic>"
      ) {
        const blocks = msg.message?.content ?? []
        // The frame's last text block, which is the text opencode stores last
        // for this reply: what a fork into another session is matched on
        // (h #g305). One frame is one content block, so this is that block.
        const lastText = [...blocks]
          .reverse()
          .find((block) => block.type === "text" && typeof block.text === "string")
        state.lastReplyEntry = {
          uuid: msg.uuid,
          sessionId: msg.session_id,
          toolUse: blocks.some((block) => block.type === "tool_use"),
          ...(lastText ? { text: lastText.text as string } : {}),
        }
      }
      // An `assistant` frame Claude Code never streamed, on a turn that did
      // stream: the CLI fell back to a non-streaming request (a 404 on the
      // streaming endpoint, or a stream that broke before any output), and
      // this frame is the only copy of that reply. Measured on 2.1.322 against
      // a local API: a call after a streamed tool call arrived as `assistant`
      // alone, or as `message_start`, `message_stop` and then `assistant` under
      // another id, and the `result` was a plain success, so until this the
      // answer was dropped with nothing saying so. It takes the whole-message
      // path below, exactly as a turn that never streamed does. The CLI's own
      // `<synthetic>` replies keep the path they have always had. (h #g300)
      const assistantId = (msg.message as { id?: unknown } | undefined)?.id
      const unstreamedReply =
        msg.type === "assistant" &&
        state.gotPartialEvents &&
        !state.streamedBlockWithoutId &&
        typeof assistantId === "string" &&
        assistantId.length > 0 &&
        msg.message?.model !== "<synthetic>" &&
        !state.streamedMessageIds.has(assistantId)
      if (unstreamedReply) {
        log.info("rendering a reply claude code sent without streaming", {
          messageId: assistantId,
          blocks: (msg.message?.content ?? []).map((block) => block.type),
        })
      }
      // Fallback: extract thinking from the complete assistant
      // message. opus-4-7's CLI strips thinking_delta from stream
      // events but may include thinking in the final message.
      if (
        msg.type === "assistant" &&
        msg.message?.content &&
        state.gotPartialEvents &&
        !unstreamedReply
      ) {
        const thinkingBlocks = (msg.message.content as any[]).filter(
          (b) => b.type === "thinking",
        )
        if (thinkingBlocks.length > 0) {
          log.info("assistant message thinking blocks", {
            count: thinkingBlocks.length,
            hasText: thinkingBlocks.some(
              (b) => typeof b.thinking === "string" && b.thinking.length > 0,
            ),
            hadStreamThinking: state.hadThinkingTextFromStream,
          })
          if (!state.hadThinkingTextFromStream) {
            for (const block of thinkingBlocks) {
              if (block.thinking && block.thinking.length > 0) {
                noteReasoning(state)
                state.hadThinkingTextFromStream = true
                const thinkingId = generateId()
                state.controller.enqueue({
                  type: "reasoning-start",
                  id: thinkingId,
                } as any)
                state.controller.enqueue({
                  type: "reasoning-delta",
                  id: thinkingId,
                  delta: block.thinking,
                } as any)
                state.controller.enqueue({
                  type: "reasoning-end",
                  id: thinkingId,
                } as any)
              }
            }
          }
        }
      }
      if (
        msg.type === "assistant" &&
        msg.message?.content &&
        (!state.gotPartialEvents || unstreamedReply)
      ) {
        const hasText = msg.message.content.some(
          (b: any) => b.type === "text" && b.text,
        )
        const hasToolUse = msg.message.content.some(
          (b: any) => b.type === "tool_use",
        )

        if (hasText) {
          state.hasReceivedContent = true
        }

        // A usage limit does not reach us only as the result's error text:
        // measured live on CLI 2.1.288 (2026-10-03), the CLI answers with a
        // `<synthetic>` assistant frame carrying its own sentence ("You've hit
        // your individual spend limit · run /usage-credits …"), flagged
        // `is_api_error_message: true` and `error: "rate_limit"`, and THAT is
        // what reached the transcript. So the suppression the note needs lives
        // here as well as at the `result`, keyed on the same flag the model
        // chain uses to know a frame is the CLI's prose rather than Claude's
        // words.
        //
        // The frame has to say it is about the LIMIT, by its own `error` kind
        // or by its text, rather than merely arriving on a turn that saw a
        // rejection: a `server_error` reply on such a turn is a different
        // failure and its text is the only account of it. Reading it also
        // makes the note certain to fire at the result. (h #g194)
        const apiErrorReply = (msg as { is_api_error_message?: unknown })
          .is_api_error_message === true
        // Either signal means the CLI wrote its own failure reply after the
        // user's message, so the session holds that message (h #g315).
        if (apiErrorReply || typeof (msg as { error?: unknown }).error === "string") {
          state.cliFailureReply = true
        }
        // The limit itself, whichever of the note or the switch form answers
        // it: the interactive transport has no `rate_limit_event`, so this
        // reply is the only signal it gets (h #g209).
        const limitFromReply =
          apiErrorReply &&
          !state.accountBlock &&
          ((msg as { error?: unknown }).error === "rate_limit" ||
            isAccountLimitError({
              resultText: (msg.message.content as any[])
                .filter((b) => b.type === "text" && b.text)
                .map((b) => String(b.text))
                .join("\n"),
            }))
        // Only the note replaces the sentence; the form asks below it.
        const limitErrorReply = limitFromReply && ctx.usageLimitNoteActive
        // The automatic switch drops the sentence too, and the account-block
        // reply's as well (it is not flagged `is_api_error_message`, so only
        // its `error` kind says what it is): either would otherwise sit in
        // the middle of the next account's answer. (`accountFailover: "auto"`)
        const autoFailoverReply =
          (limitFromReply || accountBlockKind(msg) !== null) &&
          ctx.autoFailoverTarget() !== undefined
        // On a compaction turn every failure reply the CLI writes is
        // suppressed, whatever it is about: this stream's text is what
        // opencode stores as the summary, so the CLI's prose would become the
        // conversation's own memory of itself. Measured in issue #90, where a
        // usage-limited compaction stored "You've hit your session limit …" as
        // the summary and every later session started from it. The sentence is
        // kept for the `error` part the turn ends on instead (h #g214).
        //
        // Both signals are needed and neither implies the other: a usage limit
        // is flagged `is_api_error_message`, while an expired login carries
        // only the `error` kind (measured 2026-09-23, the fixture the
        // account-block tests run on).
        const compactionApiError =
          ctx.compactionMode &&
          (apiErrorReply || typeof (msg as { error?: unknown }).error === "string")
        if (limitFromReply) {
          state.accountLimitHit ??= recallAccountLimit(ctx.sourceAccount)
          // What the sentence itself says fills only what no event told us:
          // on the interactive transport there is no `rate_limit_event`, and
          // the TUI's "resets 3pm (Europe/Amsterdam)" is the only reset time
          // there is (h #g208).
          const said = limitFactsFromText(
            (msg.message.content as any[])
              .filter((b) => b.type === "text" && b.text)
              .map((b) => String(b.text))
              .join("\n"),
          )
          const known = state.accountLimitHit
          state.accountLimitHit = {
            ...known,
            window: known.window ?? said.window,
            ...(known.resetsAt === undefined && said.resetsText
              ? { resetsText: said.resetsText }
              : {}),
          }
          // The interactive transport has no `rate_limit_event`, so this reply
          // is the only reading it ever gets: refused, utilization unknown
          // (h #g244). Headless already recorded the event itself.
          if (ctx.interactive) {
            const hit = state.accountLimitHit
            recordUsageReading(ctx.usageAccount, hit.window ?? "unknown", {
              utilization: null,
              resetsAt: resetsAtToMs(hit.resetsAt),
              resetsText: hit.resetsText,
              status: "rejected",
            })
          }
        }

        if (hasText && !hasToolUse) {
          startResultFallback(state)
        }
        if (hasToolUse) {
          clearFallbackTimer(state)
        }

        for (const block of msg.message.content) {
          if (block.type === "text" && block.text) {
            // The usage-limit note says this better and names the account,
            // which the CLI's sentence does not. Dropped rather than
            // rendered, so a limited turn carries exactly one block.
            if (limitErrorReply || autoFailoverReply) continue
            if (compactionApiError) {
              state.compactionFailureText ??= block.text
              continue
            }
            if (apiErrorReply) state.apiErrorTextShown = block.text
            // New text block — keep only this block's text in the
            // last-block buffer for final-answer detection.
            resetLastVisibleTextBlock(state)
            const blockId = state.startTextBlock()
            state.controller.enqueue({
              type: "text-delta",
              id: blockId,
              delta: block.text,
            })
            state.endTextBlock()
            noteVisibleText(state, block.text)
            state.hasReceivedContent = true
          }

          if (block.type === "thinking" && block.thinking) {
            noteReasoning(state)
            const thinkingId = generateId()
            state.controller.enqueue({
              type: "reasoning-start",
              id: thinkingId,
            } as any)
            state.controller.enqueue({
              type: "reasoning-delta",
              id: thinkingId,
              delta: block.thinking,
            } as any)
            state.controller.enqueue({
              type: "reasoning-end",
              id: thinkingId,
            } as any)
          }

          if (block.type === "tool_use" && block.id && block.name) {
            noteToolActivity(state)
            const parsedInput = (block.input ?? {}) as Record<
              string,
              unknown
            >

            if (isAskUserQuestionTool(block.name)) {
              const askId = state.startTextBlock()
              state.controller.enqueue({
                type: "text-delta",
                id: askId,
                delta: formatAskUserQuestion(parsedInput),
              })
              state.endTextBlock()
            } else if (block.name === "ExitPlanMode") {
              const plan = (parsedInput?.plan as string) || ""

              if (ctx.planModeQuestionActive) {
                const questionCall = createExitPlanModeQuestionCall(
                  state.sessionKey,
                  block.id,
                  plan,
                )
                const planId = state.startTextBlock()
                state.controller.enqueue({
                  type: "text-delta",
                  id: planId,
                  delta: questionCall.text,
                })
                finishWithQuestionCall(state, questionCall)
                return
              }

              const planId = state.startTextBlock()
              state.controller.enqueue({
                type: "text-delta",
                id: planId,
                delta: `\n\n${plan}\n\n---\n**Do you want to proceed with this plan?** (yes/no)\n`,
              })
              state.endTextBlock()
              // The TUI is parked on the approval dialog and will draw
              // nothing more until it is answered, so this step ends here and
              // the operator's reply answers it (h #g201).
              if (ctx.interactive) {
                finishAwaitingPlanApproval(state)
                return
              }
            } else if (
              isWebSearchTool(block.name) &&
              isWebSearchHandledByCli(ctx.config.webSearch)
            ) {
              // CLI-internal WebSearch: render the query as text and
              // drop the call/result parts (no opencode registry entry
              // for "WebSearch" — would render as an invalid tool row).
              state.toolCallsById.delete(block.id)
              const query =
                typeof parsedInput?.query === "string"
                  ? parsedInput.query
                  : JSON.stringify(parsedInput)
              const searchId = state.startTextBlock()
              state.controller.enqueue({
                type: "text-delta",
                id: searchId,
                delta: `\n> **Web search:** ${query}\n`,
              })
              state.endTextBlock()
            } else if (block.name.startsWith(PROXY_TOOL_PREFIX)) {
              noteProxyActivity(state)
              log.debug("ignoring proxy tool_use from assistant message", {
                name: block.name,
                id: block.id,
              })
            } else {
              const {
                name: mappedName,
                input: mappedInput,
                executed,
                skip,
              } = mapTool(block.name, parsedInput, {
                webSearch: ctx.config.webSearch,
                sessionId: getClaudeSessionId(state.sessionKey),
                toolUseId: block.id,
              })

              if (!skip) {
                state.toolCallsById.set(block.id, {
                  id: block.id,
                  name: mappedName,
                  input: parsedInput,
                })
                if (!executed) state.skipResultForIds.add(block.id)
                state.controller.enqueue({
                  type: "tool-input-start",
                  id: block.id,
                  toolName: mappedName,
                  providerExecuted: executed,
                } as any)
                emitCliToolCall(state, block.id, mappedName, JSON.stringify(mappedInput), executed)
              }
              log.info("tool_use from assistant message", {
                name: block.name,
                mappedName,
                id: block.id,
                executed,
              })
            }
          }

          if (block.type === "tool_result") {
            log.debug("tool_result", {
              toolUseId: block.tool_use_id,
            })
          }
        }
      }

      // user message (tool results from Claude CLI)
      if (msg.type === "user" && msg.message?.content) {
        for (const block of msg.message.content) {
          if (block.type === "tool_result" && block.tool_use_id) {
            if (state.skipResultForIds.has(block.tool_use_id)) {
              log.debug("skipping tool-result (opencode runs it)", {
                toolUseId: block.tool_use_id,
              })
              continue
            }

            let resultText = ""
            if (typeof block.content === "string") {
              resultText = block.content
            } else if (Array.isArray(block.content)) {
              resultText = block.content
                .filter(
                  (
                    c,
                  ): c is { type: string; text: string } =>
                    c.type === "text" &&
                    typeof c.text === "string",
                )
                .map((c) => c.text)
                .join("\n")
            }

            // Ledger hook: commit pending TaskCreate to opencode's todo
            // panel via a synthetic todowrite emission. Pass-through —
            // returns null for non-TaskCreate ids, so cheap and silent.
            const claudeSessionId = getClaudeSessionId(state.sessionKey)
            if (claudeSessionId) {
              const list = applyTaskCreateToolResult(
                claudeSessionId,
                block.tool_use_id,
                resultText,
              )
              if (list) {
                const synthId = `todowrite_${block.tool_use_id}`
                state.controller.enqueue({
                  type: "tool-input-start",
                  id: synthId,
                  toolName: "todowrite",
                  providerExecuted: false,
                } as any)
                state.controller.enqueue({
                  type: "tool-call",
                  toolCallId: synthId,
                  toolName: "todowrite",
                  input: JSON.stringify({
                    todos: list.map((t) => ({
                      id: t.id,
                      content: t.content,
                      status: t.status,
                      priority: "medium",
                    })),
                  }),
                  providerExecuted: false,
                } as any)
                noteToolActivity(state)
              }
            }

            // The CLI can send this result BEFORE the `content_block_stop`
            // that used to be the only place the call was registered, so the
            // name to pair the result under was simply absent and the result
            // was dropped. Measured on 2.1.286 for a `Write` the CLI refused:
            // the refusal frame arrives one line ahead of the block's close,
            // and opencode 2.x reports the unanswered row as "Provider did
            // not return a tool result". The open block already knows the
            // mapped name, so finish the part from it here; the block's own
            // close then finds the id already emitted and adds nothing
            // (h #g190).
            const toolCall =
              state.toolCallsById.get(block.tool_use_id) ??
              adoptOpenCliToolCall(state, ctx, block.tool_use_id)
            if (toolCall) {
              // A CLI-executed tool that failed carries `is_error`. The
              // AI SDK turns a `tool-result` with `isError` into a
              // `tool-error` part, which is what makes opencode render
              // the row as failed; without the flag every failed CLI
              // tool was forwarded as a success whose output happened
              // to be an error message.
              const isError = block.is_error === true
              state.lastCliToolResultError = isError
              state.controller.enqueue({
                type: "tool-result",
                toolCallId: block.tool_use_id,
                toolName: toolCall.name,
                result: {
                  output: resultText,
                  title: toolCall.name,
                  metadata: isError ? { error: true } : {},
                },
                ...(isError ? { isError: true } : {}),
                providerExecuted: true,
              } as any)
              noteToolActivity(state)
              log.info("tool result emitted", {
                toolUseId: block.tool_use_id,
                name: toolCall.name,
                isError,
              })
              state.toolCallsById.delete(block.tool_use_id)
              state.toolCallAnsweredIds.add(block.tool_use_id)
            }
          }
        }
      }

      // result - end of conversation turn
      if (msg.type === "result") {
        clearFallbackTimer(state)

        // The authoritative fast-mode verdict. The `init` frame's is a
        // prediction and it is measurably wrong: on 2.1.288 an account with
        // usage credits turned off is told `"on"` at init and
        // `"off" / extra_usage_disabled` here, after the turn has run at
        // standard speed (h #g221). See `reportFastModeState` for why only
        // this one may say the request was honoured.
        reportFastModeState(msg, ctx.fastMode, "result")

        // When the account's stored claude.ai login ends, on every result
        // since 2.1.318 (h #g301). Recorded on every turn, compaction and
        // subagents included, because it is a fact about the account; only
        // the `▌ **login:**` note is kept to the turns that can speak
        // (`completeResult`). A result without the field changes nothing.
        const loginEnds = parseCredentialExpiresAt(msg)
        if (loginEnds !== undefined) {
          recordLoginExpiry(ctx.usageAccount, loginEnds, resolveLoginExpiryWarnDays(ctx.config.loginExpiryWarnDays))
        }
        // What an API-key account has left of its monthly API credit
        // (`apiCredits`, h #g343): its transcripts are read off the turn, on a
        // timer, once Claude Code has written this turn's last records.
        noteApiCreditResult(ctx.usageAccount)

        // The turn's calls are billed by now: read the extra-usage amount
        // again for an account that paid with it (h #g342). Only with
        // `showExtraUsage`, and throttled where it is wired.
        if (ctx.onExtraUsage && (state.servedOnExtraUsage || extraUsageState(ctx.usageAccount) !== undefined)) {
          ctx.onExtraUsage()
        }

        // A rewound thread's fork that never started (its cut was not in the
        // parent's transcript) reports the id it would have had, and nothing
        // was written under it (measured on 2.1.314, h #g282). Mapping it
        // would send the next turn to `--resume` a session that does not exist,
        // and keeping the checkpoints would let a retry aim at the same cut:
        // with both gone, the next turn replays the thread instead.
        // A compaction run on a fork of the conversation (h #g284) starts
        // from its parent's total the same way.
        // So does the copy of a terminal conversation (h #g356).
        const branchedFrom = compactionForkSource(state.activeProcess?.cliArgs)
        const forkedFrom =
          rewindForkSource(state.activeProcess?.cliArgs) ??
          (ctx.compactionMode || isTerminalForkSource(branchedFrom) ? branchedFrom : undefined)
        // No `init` mapped the fork's id yet: a later turn of a fork that did
        // start can fail before an API call too, and that is not this case.
        const forkNeverStarted =
          !!forkedFrom &&
          msg.is_error === true &&
          msg.num_turns === 0 &&
          getClaudeSessionId(state.sessionKey) === undefined
        if (forkNeverStarted) forgetConversationCheckpoints(state.sessionKey)
        if (msg.session_id && !forkNeverStarted) {
          setClaudeSessionId(state.sessionKey, msg.session_id)
        }

        // What this result cost, before anything can return: a late result
        // for an abandoned turn was still billed. Every result counts, a
        // failed or refused one included, because the money is spent either
        // way. A headless total is the Claude session's running total, so the
        // ledger takes the difference from the last one it saw (h #g245), and
        // the `turnStats` footer prints that same difference (h #g257). Taken
        // once here: the baseline moves with every read. A rewound thread's
        // fork starts from its parent's total (h #g282).
        const resultCost = ctx.budget
          ? recordResultCost(ctx.budget, msg.session_id, msg.total_cost_usd, forkedFrom)
          : ctx.config.turnStats && typeof msg.total_cost_usd === "number"
            ? takeResultCost(msg.session_id, msg.total_cost_usd, !ctx.interactive, forkedFrom)
            : undefined

        if (deliverPendingCompletions(state)) {
          // Finish the abandoned turn before submitting its late result.
          // Otherwise this result could close the stream for the new turn.
          return
        }

        // The other half of the limit signal: some rejections only ever
        // reach us as the error text of the terminal result. Read BEFORE the
        // error text is emitted below, because for this shape of limit that
        // text IS the limit and the note replaces it.
        if (
          !state.accountLimitHit &&
          msg.is_error &&
          isAccountLimitError({
            resultText: typeof msg.result === "string" ? msg.result : null,
          })
        ) {
          // The result's text says nothing about which window or when it
          // resets, so a limit the plugin has already seen on this account
          // supplies both (`recallAccountLimit`); a first-ever one is `{}`.
          state.accountLimitHit = recallAccountLimit(ctx.sourceAccount)
        }

        // This failed turn is about to be moved to another account
        // (`accountFailover: "auto"`), so nothing below may write about it:
        // not the CLI's text, not the account-block note. `completeResult`
        // makes the switch on the same three facts.
        const autoFailoverResult =
          msg.is_error === true &&
          (!!state.accountLimitHit || !!state.accountBlock) &&
          ctx.autoFailoverTarget() !== undefined

        // The one place this is decided; see `TurnState.usageLimitNote`.
        state.usageLimitNote =
          ctx.usageLimitNoteActive &&
          !!state.accountLimitHit &&
          // An expired login or a billing hold writes its own note just below
          // and says what to run; two notes about one failure is one too many.
          !state.accountBlock &&
          msg.is_error === true &&
          // Moved to another account: that account's answer is this turn's.
          !autoFailoverResult

        // A failed compaction turn must put NOTHING in the conversation,
        // because what this stream says is what opencode stores as the
        // summary. Before this, a usage-limited compaction stored the CLI's
        // limit sentence as the summary and every later session started from
        // a transcript that began with it (issue #90). Every cause counts,
        // because the summary is wrong for all of them; the turn fails as an
        // error in `completeResult` instead (h #g214).
        // A failing subtype is read here as well as `is_error`, because it is
        // the other thing that makes the turn an error below and the CLI does
        // not always set both (h #g161: a refused model is `success` plus
        // `is_error`, so the pair is genuinely independent).
        const compactionFailure =
          ctx.compactionMode &&
          (msg.is_error === true ||
            (typeof msg.subtype === "string" && msg.subtype !== "success"))
        if (compactionFailure) {
          if (typeof msg.result === "string" && msg.result.trim()) {
            state.compactionFailureText ??= msg.result.trim()
          }
          // The most specific name the turn has for what went wrong, in the
          // order the notes below would have used. `usage_limit` matches what
          // an unlimited turn's finish now reports for the same failure.
          state.resultFailure ??=
            state.accountBlock ??
            (state.accountLimitHit ? "usage_limit" : undefined) ??
            (typeof msg.subtype === "string" && msg.subtype !== "success"
              ? msg.subtype
              : "error")
        }

        // A hook ended this turn's own message (h #g314): Claude Code made no
        // API call and still labels the result `success` (its text repeats the
        // whole prompt, so it is never rendered). The turn finishes as an error
        // named for how the message ended, under a note quoting the hook's
        // reason; `completeResult` drops the session when the message was a
        // replay of the history into a session that had none. A message steered
        // into a turn that went on and answered gets the note only. A
        // compaction turn writes no note, because what it says is stored as the
        // summary; its error part names the cause instead (h #g214).
        if (state.promptBlock) {
          const block = state.promptBlock
          state.ownPromptBlocked =
            typeof msg.num_turns === "number"
              ? msg.num_turns === 0
              : !state.sawVisibleText && !state.sawToolActivity && !state.sawProxyActivity
          if (state.ownPromptBlocked) {
            state.resultFailure ??= block.kind
            if (ctx.compactionMode) {
              state.compactionFailureText ??= block.reason
                ? `A UserPromptSubmit hook ended the request: ${block.reason}`
                : "A UserPromptSubmit hook ended the request."
            }
          }
          if (!ctx.compactionMode) {
            state.controller.enqueue({
              type: "text-delta",
              id: state.startTextBlock(),
              delta: formatPromptBlockedNote(block, {
                midTurn: !state.ownPromptBlocked,
                carriedHistory: state.ownPromptBlocked && !block.promptKept && ctx.replayCarried,
              }),
            })
            state.endTextBlock()
          }
        }

        // Some CLI failures only include user-readable text in
        // `result.result` (no prior assistant text blocks). Emit it so
        // opencode users don't see a blank turn. The one exception is a limit
        // the note is about to describe: the CLI's own sentence names no
        // account, gives the reset in UTC or not at all, and would sit
        // directly above a note saying the same thing better.
        if (
          !state.currentTextId &&
          msg.is_error &&
          !compactionFailure &&
          // Already on screen from the reply frame, word for word.
          !(
            typeof msg.result === "string" &&
            state.apiErrorTextShown !== null &&
            msg.result.trim() === state.apiErrorTextShown.trim()
          ) &&
          !state.usageLimitNote &&
          !autoFailoverResult &&
          typeof msg.result === "string" &&
          msg.result.trim().length > 0
        ) {
          const errId = state.startTextBlock()
          state.controller.enqueue({
            type: "text-delta",
            id: errId,
            delta: msg.result,
          })
        }

        // The other half of the refusal signal, for a CLI that reports
        // no assistant frame. The `result`'s own `subtype` is `success`
        // even here, so it can never be the thing that is read.
        if (ctx.modelFallbackArmed && !state.modelRefusal) {
          state.modelRefusal = modelRefusalFromResult(msg)
        }

        // Say which account and what to run. Without this the only
        // thing on screen was the CLI's "Failed to authenticate: OAuth
        // session expired", which names neither.
        if (state.accountBlock && msg.is_error) {
          // The CLI labels this result `success` with `is_error: true`,
          // so nothing else marks the turn failed; without this it
          // finished as an ordinary `stop` with the error as its answer.
          state.resultFailure ??= state.accountBlock
          const offeringSwitch = ctx.failoverAskActive
          // The note is for the operator to read, and on a compaction turn
          // nobody reads it: it would be stored as the summary instead. The
          // WARN below says the same thing where it can be seen (h #g214).
          // An automatic switch names the block in its own note instead.
          if (!compactionFailure && !autoFailoverResult) {
            state.controller.enqueue({
              type: "text-delta",
              id: state.startTextBlock(),
              delta: formatAccountBlockNote({
                kind: state.accountBlock,
                account: ctx.sourceAccount,
                configDir: ctx.accountConfigDir,
                offeringSwitch,
                // Read only when the form is not taking the turn, which is the
                // default: moving the work by hand is then the operator's only
                // route and nothing else on screen says it exists (h #g194).
                candidates: ctx.failoverAccounts,
              }),
            })
            state.endTextBlock()
          }
          log.warn(`Claude account "${ctx.sourceAccount}" cannot serve requests`, {
            sessionKey: state.sessionKey,
            kind: state.accountBlock,
            offeringSwitch,
          })
        }

        // A non-`success` subtype is a failed turn. Name it in the
        // transcript and finish as an error, rather than letting it be
        // recorded as an ordinary reply with the subtype only in a
        // debug log line.
        const failure = describeResultFailure(msg)
        if (failure) {
          state.resultFailure = msg.subtype
          // A turn the CLI could not start (a damaged `.claude.json`, say)
          // says why only in `errors`; the operator needs that sentence, which
          // names the file and how to restore it (h #g351).
          const startupDetail = resultStartupDetail(msg)
          const said = startupDetail ? `${failure} Claude Code said:\n\n${startupDetail}` : failure
          // Same reason as the account note above: on a compaction turn this
          // would be stored as the summary rather than read (h #g214), and an
          // automatically switched turn is not this account's to describe.
          if (!compactionFailure && !autoFailoverResult) {
            state.controller.enqueue({
              type: "text-delta",
              id: state.startTextBlock(),
              delta: formatResultFailureNote(said),
            })
          }
          if (compactionFailure) state.compactionFailureText ??= said
          const startupReason = resultStartupReason(msg)
          log.warn(failure, { sessionKey: state.sessionKey, subtype: msg.subtype, ...(startupReason ? { reason: startupReason } : {}) })
        }

        // The API ended the reply because it did not match its JSON schema.
        // The result is still a `success`, so without this a cut-off reply
        // finished as an ordinary `stop` (h #g364). No nudge and no resend:
        // tools may already have run in this turn.
        const schemaFailure = failure ? null : describeSchemaFailure(msg, state.lastStopReason)
        if (schemaFailure) {
          state.resultFailure ??= SCHEMA_FAILURE_STOP_REASON
          if (ctx.compactionMode) {
            state.compactionFailureText ??= schemaFailure
          } else {
            state.controller.enqueue({
              type: "text-delta",
              id: state.startTextBlock(),
              delta: formatResultFailureNote(schemaFailure),
            })
          }
          log.warn("claude's reply did not match its JSON schema; the turn ends as an error", {
            sessionKey: state.sessionKey,
            stopReason: state.lastStopReason,
          })
        }

        const turnStats = extractTurnStats(msg)
        // What paid (h #g342), only when the footer is asked to say so: an
        // API key, this turn's own extra-usage event, or an account the store
        // still has on extra usage (a reused process's later turns carry no
        // event), else the plan.
        if (ctx.config.turnStats === true && ctx.config.turnStatsPayer === true) {
          const payer = turnPayer({
            apiKeySource: state.apiKeySource,
            onExtraUsage: state.servedOnExtraUsage || extraUsageState(ctx.usageAccount) !== undefined,
          })
          if (payer) turnStats.payer = payer
        }
        state.resultMeta = {
          sessionId: msg.session_id,
          costUsd: msg.total_cost_usd,
          durationMs: msg.duration_ms,
          durationApiMs: msg.duration_api_ms,
          numTurns: msg.num_turns,
          usage: msg.usage,
          modelUsage: msg.modelUsage,
          // Names and ids only: a denial's `tool_input` can be a whole
          // file write payload and has no business in metadata.
          permissionDenials: msg.permission_denials?.map((denial) => ({
            tool_name: denial.tool_name,
            tool_use_id: denial.tool_use_id,
          })),
        }

        // Logged whatever `turnStats` is set to: the footer is a
        // display preference, the numbers are diagnostics.
        log.info("conversation result", {
          sessionId: msg.session_id,
          numTurns: msg.num_turns,
          isError: msg.is_error,
          subtype: msg.subtype,
          ...turnStatsLogPayload(turnStats),
          turnCostUsd: resultCost?.deltaUsd,
        })

        // Never on a compaction turn (the footer would be appended to
        // what opencode stores as the summary) and never on a failed
        // one (the error is the thing to read, not the bill).
        if (
          ctx.config.turnStats &&
          !ctx.compactionMode &&
          !msg.is_error &&
          !failure &&
          !schemaFailure &&
          // A message a hook ended was not served either (h #g314).
          !state.ownPromptBlocked
        ) {
          const footer = formatTurnStatsBlock({
            ...turnStats,
            costUsd: footerCostUsd(
              resultCost,
              state.activeProcess?.cliArgs?.includes("--resume") === true,
            ),
          })
          if (footer) {
            state.controller.enqueue({
              type: "text-delta",
              id: state.startTextBlock(),
              delta: footer,
            })
          }
        }

        // A budget threshold this result crossed (h #g245). Its own text part,
        // led by `BUDGET_MARKER`. Not on an attempt that is about to be thrown
        // away (a refused model, a turn moving to another account): its parts
        // never reach the conversation, so the note would be spent on nothing.
        if (ctx.budget && !autoFailoverResult && !state.modelRefusal) {
          const note = takeBudgetNote(ctx.budget)
          if (note) {
            state.controller.enqueue({
              type: "text-delta",
              id: state.startTextBlock(),
              delta: note,
            })
            log.notice("conversation budget threshold crossed", {
              sessionId: msg.session_id,
            })
          }
        }

        state.turnCompleted = true

        state.endTextBlock()

        const shouldDeferResult =
          !msg.is_error &&
          !state.autoContinueState.aborted &&
          !state.autoContinueState.sawAskUserQuestion

        if (state.drainBuffer.length > 0 && shouldDeferResult) {
          log.info(
            "waiting for parallel proxy calls at turn-result boundary",
            {
              sessionKey: state.sessionKey,
              count: state.drainBuffer.length,
            },
          )
          scheduleResultBoundary(
            state,
            () => ctx.completeResult(msg),
            currentDrainQuietMs(),
          )
          return
        }

        if (
          state.drainBuffer.length === 0 &&
          state.hadProxyActivitySinceContinue &&
          shouldDeferResult
        ) {
          log.info(
            "waiting for delayed proxy call at turn-result boundary",
            {
              sessionKey: state.sessionKey,
              graceMs: proxyResultBoundaryGraceMs,
            },
          )
          scheduleResultBoundary(
            state,
            () => ctx.completeResult(msg),
            proxyResultBoundaryGraceMs,
          )
          return
        }

        ctx.completeResult(msg)
      }
    } catch (e) {
      log.debug("failed to parse line", {
        error:
          e instanceof Error ? e.message : String(e),
      })
    }
  }
}
