/**
 * The extra-usage gate (`extraUsageAsk`, h #g342): before a NEW turn on an
 * account the CLI is serving on paid extra usage, one form asks whether to
 * keep paying, move the conversation to another configured account, or stop.
 * Off by default, so nothing changes for anyone who has not asked for it.
 *
 * ## When it asks
 *
 * Only on a turn that starts with the operator's own message (never on a step
 * that answers a parked proxy call), on a top-level session (a subagent
 * follows its parent's choice, as it follows the failover form's), with
 * opencode's `question` tool on offer, when the usage store has the account on
 * extra usage (`EXTRA_USAGE_STATUS`, written from the CLI's own
 * `rate_limit_event`) and the operator has not already chosen to keep it there
 * for this window. Nothing is sent to Claude before the answer, so a stop
 * costs nothing.
 *
 * The first turn that crosses into extra usage cannot be stopped: the event
 * that says so arrives with that turn's own request. `usageSwitchAt` (h #g244)
 * keeps that rare by moving work off an account before its window runs out.
 *
 * ## What each answer does
 *
 *   - `continue`: the choice is remembered in `account-funds.json` until the
 *     window resets (`recordExtraUsageConsent`), so the gate asks once per
 *     account per window, across sessions and restarts, and the turn runs.
 *   - an account: the failover form's switch, exactly (an override until the
 *     reset, the conversation carried or replayed), with the operator's own
 *     message sent there as it was written rather than a "continue" note,
 *     because it was never sent anywhere.
 *   - `stop`, a dismissal or anything else: the turn ends with one note and
 *     nothing spawned. Not remembered: the next message asks again.
 *
 * The form's tool call and its answer carry ids starting
 * `EXTRA_USAGE_GATE_TOOL_CALL_PREFIX`, which `stripAccountFailoverParts`
 * removes from every transcript rebuilt for Claude, as it removes the
 * failover form's: Claude never issued the call.
 */
import { formatResetsAtLocal } from "./cli-events.js"
import { formatMinor, type ExtraUsageReading } from "./account-funds.js"
import { DEFAULT_ACCOUNT, normalizeAccountName } from "./accounts.js"
import {
  QUESTION_TOOL_NAME,
  collectAnswerStrings,
  unwrapToolOutput,
  type QuestionToolCall,
} from "./plan-mode-question.js"

export const EXTRA_USAGE_GATE_TOOL_CALL_PREFIX = "extra_usage_gate_"
export const EXTRA_USAGE_MARKER = "▌ **extra usage:**"
export const CONTINUE_ANSWER = "continue"
export const STOP_ANSWER = "stop"

/** The reason a switch note gives: `"appical" is on paid extra usage, so ...`. */
export const EXTRA_USAGE_SWITCH_REASON = "is on paid extra usage"

/**
 * `extraUsageAsk`: `true` asks about every account, a list of names about
 * those, anything else is off. Null for off.
 */
export function resolveExtraUsageAsk(value: unknown): true | ReadonlySet<string> | null {
  if (value === true) return true
  if (!Array.isArray(value)) return null
  const names = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => normalizeAccountName(entry))
    .filter(Boolean)
  return names.length > 0 ? new Set(names) : null
}

/** Whether the resolved option asks about `account`. */
export function asksAboutAccount(ask: true | ReadonlySet<string> | null | undefined, account: string): boolean {
  if (!ask) return false
  if (ask === true) return true
  return ask.has(normalizeAccountName(account) || DEFAULT_ACCOUNT)
}

/**
 * Whether this turn is one the gate may stop: the newest message is the
 * operator's own (a `user` message), and no proxied call is parked, which
 * would make it a step inside a running turn.
 */
export function startsOperatorTurn(prompt: ReadonlyArray<{ role: string }>, parkedCalls: number): boolean {
  return parkedCalls === 0 && prompt.length > 0 && prompt[prompt.length - 1].role === "user"
}

interface PendingGate {
  /** The account on extra usage, which a `continue` is remembered for. */
  account: string
  /** Epoch ms the window resets, which is when a `continue` stops applying. */
  until: number
  candidates: string[]
  question: string
  at: number
}

const MAX_PENDING_GATES = 64
const pendingGates = new Map<string, PendingGate>()

function pendingKey(sessionKey: string, toolCallId: string): string {
  return `${sessionKey}\u0000${toolCallId}`
}

/** What the reading says has been spent, for the question: `€147.29 of €300 spent this month`. */
export function describeExtraUsageSpend(reading: ExtraUsageReading | undefined): string | undefined {
  if (!reading?.enabled || reading.usedMinor === undefined) return undefined
  const money = (minor: number) => formatMinor(minor, reading.decimals, reading.currency)
  return reading.limitMinor !== undefined
    ? `${money(reading.usedMinor)} of ${money(reading.limitMinor)} spent this month`
    : `${money(reading.usedMinor)} spent this month`
}

export function createExtraUsageGateCall(
  sessionKey: string,
  input: {
    account: string
    until: number
    /** The CLI's `rateLimitType` of the spent window, for the question. */
    window?: string
    candidates: readonly string[]
    /** The account's last extra-usage reading, when `showExtraUsage` keeps one. */
    reading?: ExtraUsageReading
  },
  toolCallId = `${EXTRA_USAGE_GATE_TOOL_CALL_PREFIX}${Math.random().toString(36).slice(2, 10)}`,
  now = Date.now(),
): QuestionToolCall {
  const account = normalizeAccountName(input.account) || DEFAULT_ACCOUNT
  const candidates = input.candidates.map((candidate) => normalizeAccountName(candidate)).filter(Boolean)
  const resets = formatResetsAtLocal(input.until) ?? "the window resets"
  const spend = describeExtraUsageSpend(input.reading)
  const window = input.window === "five_hour" ? "five-hour" : input.window === "seven_day" ? "weekly" : input.window
  const question = [
    `The Claude account "${account}" has used its plan's ${window ? `${window} ` : ""}usage`,
    ` and is running on paid extra usage until ${resets}`,
    spend ? ` (${spend})` : "",
    ". Nothing has been sent yet. Keep paying, move this conversation, or stop?",
  ].join("")

  pendingGates.set(pendingKey(sessionKey, toolCallId), {
    account,
    until: input.until,
    candidates: [...candidates],
    question,
    at: now,
  })
  while (pendingGates.size > MAX_PENDING_GATES) {
    const oldest = pendingGates.keys().next().value
    if (oldest === undefined) break
    pendingGates.delete(oldest)
  }

  return {
    toolCallId,
    toolName: QUESTION_TOOL_NAME,
    input: {
      questions: [
        {
          header: "Extra usage",
          question,
          options: [
            {
              label: CONTINUE_ANSWER,
              description: `Send it on "${account}", paid from extra usage, and stop asking about "${account}" until ${resets}.`,
            },
            ...candidates.map((candidate) => ({
              label: candidate,
              description: `Move this conversation to "${candidate}" until ${resets} and send it there.`,
            })),
            {
              label: STOP_ANSWER,
              description: "Send nothing. The next message asks again.",
            },
          ],
          multiple: false,
          custom: true,
        },
      ],
    },
    text: "",
  }
}

export type ExtraUsageGateAnswer =
  | { kind: "continue"; account: string; until: number }
  | { kind: "switch"; account: string; target: string; until: number }
  | { kind: "stop"; account: string; until: number; reason: string }

function classify(pending: PendingGate, part: any): ExtraUsageGateAnswer {
  const base = { account: pending.account, until: pending.until }
  const outputType = part?.output?.type
  if (outputType === "error-text" || outputType === "error-json") {
    return { kind: "stop", ...base, reason: "the form was dismissed" }
  }
  const output = unwrapToolOutput(part)
  if (output && typeof output === "object" && (output as { denied?: unknown }).denied === true) {
    return { kind: "stop", ...base, reason: "the form was dismissed" }
  }
  const answer = collectAnswerStrings(output, pending.question)
    .map((value) => value.trim())
    .find(Boolean)
  if (!answer) return { kind: "stop", ...base, reason: "no answer" }
  const picked = normalizeAccountName(answer)
  if (picked === CONTINUE_ANSWER) return { kind: "continue", ...base }
  if (picked === STOP_ANSWER) return { kind: "stop", ...base, reason: "the operator chose to stop" }
  const target = pending.candidates.find((candidate) => candidate === picked)
  if (target) return { kind: "switch", ...base, target }
  return { kind: "stop", ...base, reason: "unrecognised answer" }
}

/**
 * Take the operator's answer to a gate this session asked, from the newest
 * tool result that answers one. An answer whose question this process did not
 * ask (a restart in between) is not read: its parts are stripped like any
 * gate part, and the turn the gate then sees asks again.
 */
export function consumeExtraUsageGateAnswer(
  sessionKey: string,
  prompt: ReadonlyArray<{ content?: unknown }>,
): ExtraUsageGateAnswer | null {
  for (let index = prompt.length - 1; index >= 0; index--) {
    const content = prompt[index].content
    if (!Array.isArray(content)) continue
    for (const part of content as any[]) {
      if (part?.type !== "tool-result" || typeof part.toolCallId !== "string") continue
      const key = pendingKey(sessionKey, part.toolCallId)
      const pending = pendingGates.get(key)
      if (!pending) continue
      pendingGates.delete(key)
      return classify(pending, part)
    }
  }
  return null
}

/** Whether a stream part belongs to the gate's form. */
export function isExtraUsageGatePart(part: any): boolean {
  return typeof part?.toolCallId === "string" && part.toolCallId.startsWith(EXTRA_USAGE_GATE_TOOL_CALL_PREFIX)
}

/** The note a stopped turn ends on: what happened, and that nothing was sent. */
export function formatExtraUsageStopNote(answer: { account: string; until: number; reason: string }): string {
  const resets = formatResetsAtLocal(answer.until)
  return `\n${EXTRA_USAGE_MARKER} Nothing was sent (${answer.reason}): "${answer.account}" is on paid extra usage${
    resets ? ` until ${resets}` : ""
  }. Pick a model on another account, or send again to be asked again.\n`
}

/** Test seam. */
export function _resetExtraUsageGates(): void {
  pendingGates.clear()
}
