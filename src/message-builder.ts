import type { LanguageModelV3 } from "@ai-sdk/provider"
import {
  ACCOUNT_BLOCK_MARKER,
  FAILOVER_MARKER,
  USAGE_LIMIT_MARKER,
  USAGE_MARKER,
  LOGIN_MARKER,
  stripAccountFailoverParts,
} from "./account-failover.js"
import {
  stripSubagentDispatchParts,
  SUBAGENT_DISPATCH_MARKER,
} from "./subagent-dispatch.js"
import { ACCOUNT_GROUP_MARKER } from "./account-groups.js"
import { attachmentName, imageNameLine } from "./attachment-names.js"
import { CONVERSATION_REWOUND_MARKER } from "./conversation-gap.js"
import { INLINE_ASIDE_MARKER, LEGACY_INLINE_ASIDE_MARKERS } from "./btw-command.js"
import {
  COMPACT_BOUNDARY_MARKER,
  CONVERSATION_RESET_MARKER,
  PROMPT_BLOCKED_MARKER,
  RATE_LIMIT_MARKER,
  REFUSAL_FALLBACK_MARKER,
  REQUEST_RESENT_MARKER,
  RESULT_ERROR_MARKER,
  SILENT_TURN_MARKER,
  STREAM_TIMEOUT_MARKER,
  UNATTENDED_REPLAY_MARKER,
} from "./cli-events.js"
import { BUDGET_MARKER } from "./budget-ledger.js"
import { EXTRA_USAGE_MARKER } from "./extra-usage-gate.js"
import { withoutTrailingDcpMessageRefs } from "./dcp-message-refs.js"
import { DOCTOR_MARKER, parseDoctorCommandContent } from "./doctor.js"
import { log } from "./logger.js"
import { userEnvelope } from "./user-envelope.js"
import { expandShortCommand, ownCommandIn, type OwnCommandContext } from "./user-commands.js"
import { MODEL_FALLBACK_MARKER } from "./model-fallback.js"
import { parseSideQuestionContent } from "./side-question.js"
import { STALE_BUILD_MARKER } from "./stale-build.js"
import { SESSION_ELSEWHERE_MARKER } from "./session-claim.js"
import { TURN_STATS_MARKER } from "./turn-stats.js"
import { TERMINAL_MARKER, boundConversationId, parseTerminalCommandContent } from "./terminal-sessions.js"

type Prompt = Parameters<LanguageModelV3["doGenerate"]>[0]["prompt"]

/**
 * Leading markers of text parts the plugin itself wrote into an assistant
 * reply: the `/btw` aside and its pre-bar form, the turn-stats footer, and the
 * `▌` notes for a CLI compaction, a rate-limit rejection and a failed result
 * subtype. None of them was ever model output or ever in Claude's context, so
 * a transcript rebuilt for a fresh CLI process must not hand any of them back
 * as something Claude said. Each is the first characters of its own text part,
 * which is what makes the strip exact instead of a guess at where a block ends.
 */
const PLUGIN_NOTE_MARKERS = [
  INLINE_ASIDE_MARKER,
  ...LEGACY_INLINE_ASIDE_MARKERS,
  TURN_STATS_MARKER,
  COMPACT_BOUNDARY_MARKER,
  CONVERSATION_RESET_MARKER,
  RATE_LIMIT_MARKER,
  RESULT_ERROR_MARKER,
  DOCTOR_MARKER,
  STREAM_TIMEOUT_MARKER,
  SILENT_TURN_MARKER,
  FAILOVER_MARKER,
  ACCOUNT_BLOCK_MARKER,
  ACCOUNT_GROUP_MARKER,
  CONVERSATION_REWOUND_MARKER,
  USAGE_LIMIT_MARKER,
  USAGE_MARKER,
  LOGIN_MARKER,
  MODEL_FALLBACK_MARKER,
  UNATTENDED_REPLAY_MARKER,
  STALE_BUILD_MARKER,
  SUBAGENT_DISPATCH_MARKER,
  BUDGET_MARKER,
  REFUSAL_FALLBACK_MARKER,
  PROMPT_BLOCKED_MARKER,
  REQUEST_RESENT_MARKER,
  EXTRA_USAGE_MARKER,
  SESSION_ELSEWHERE_MARKER,
  TERMINAL_MARKER,
]

function isPluginNote(part: any): boolean {
  if (!part || part.type !== "text" || typeof part.text !== "string") return false
  const text = part.text.trimStart()
  return PLUGIN_NOTE_MARKERS.some((marker) => text.startsWith(marker))
}

function stripPluginNotes(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  const kept = content.filter((part: any) => !isPluginNote(part))
  return kept.length === content.length ? content : kept
}

/**
 * Drop every plugin-authored exchange and note from a transcript before it is
 * replayed to the CLI: the `/btw` question with its answer, the
 * `/claude-code-doctor` report with its command, and the `▌` blocks listed in
 * `PLUGIN_NOTE_MARKERS`. Named for the `/btw` case it started as; it is the
 * one place all of them are removed, and it is called from both transcript
 * rebuild paths.
 */
export function filterSideQuestionHistory(prompt: Prompt): Prompt {
  // The account-failover form is a synthetic `question` call Claude never
  // issued, answered by a `tool-result` it never saw. It has to come out
  // before anything is replayed, which is on the switch turn by definition.
  prompt = stripSubagentDispatchParts(stripAccountFailoverParts(prompt))
  let pluginCommand = false
  const kept = prompt.filter((message) => {
    if (message.role === "user") {
      pluginCommand =
        parseSideQuestionContent(message.content) !== null ||
        parseDoctorCommandContent(message.content) !== null ||
        parseTerminalCommandContent(message.content) !== null
      return !pluginCommand
    }
    return message.role !== "assistant" || !pluginCommand
  })
  return kept.map((message) =>
    message.role === "assistant" ? ({ ...message, content: stripPluginNotes(message.content) } as typeof message) : message,
  )
}

/**
 * The terminal conversation this opencode session was bound to with
 * `/claude-code-terminal <id>` (h #g356), read back from the exchange itself:
 * the operator's command, and the plugin's note right after it naming the id
 * that command asked for. Both halves are required, and only ahead of the first
 * real message, so nothing a model writes later can bind a session. The last
 * one wins, for an operator who picked again.
 */
export function boundTerminalConversation(
  prompt: Prompt,
): { claudeSessionId: string; hasConversation: boolean } | null {
  let asked: string | null = null
  let claudeSessionId: string | null = null
  for (const message of prompt) {
    if (message.role === "user") {
      const command = parseTerminalCommandContent(message.content)
      asked = command?.argument || null
      const skip =
        command !== null ||
        parseSideQuestionContent(message.content) !== null ||
        parseDoctorCommandContent(message.content) !== null ||
        instructionUpdateText(message) !== null
      if (!skip) break
    } else if (message.role === "assistant" && asked) {
      const id = boundConversationId(message.content)
      if (id?.startsWith(asked)) claudeSessionId = id
    }
  }
  if (!claudeSessionId) return null
  return { claudeSessionId, hasConversation: hasEarlierConversation(prompt) }
}

/** Whether anything besides plugin exchanges came before the newest message. */
export function hasEarlierConversation(prompt: Prompt): boolean {
  return filterSideQuestionHistory(prompt.slice(0, -1)).some(
    (message) => message.role === "user" || message.role === "assistant",
  )
}
/**
 * The last text of the reply a prompt's history ends on: the last assistant
 * message's last text part, plugin notes left out. A fork into a new opencode
 * session is matched on it against the last text block Claude wrote for that
 * turn (h #g305), because the plugin streams each block as one text part.
 */
export function lastReplyText(prompt: Prompt): string | undefined {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const message = prompt[i]
    if (message.role !== "assistant") continue
    if (typeof message.content === "string") return message.content
    for (let j = message.content.length - 1; j >= 0; j--) {
      const part = message.content[j] as { type?: string; text?: unknown }
      if (part?.type === "reasoning" || isPluginNote(part)) continue
      // A reply that ended on a tool call recorded no checkpoint to match.
      return part?.type === "text" && typeof part.text === "string" ? part.text : undefined
    }
    return undefined
  }
  return undefined
}

/**
 * opencode-dcp anchors its nudges into message text as
 * `<dcp-system-reminder>` blocks (its `lib/messages/inject/utils.ts` appends
 * one to an existing text part, or splices in a synthetic part), and the
 * loudest of them orders the model to "use the `compress` tool now". Under
 * this provider that tool is only reachable when the operator forwards it,
 * so otherwise the block is an order that cannot be obeyed, carried by every
 * message it is anchored to.
 *
 * Blocks are removed wherever they sit rather than by matching a whole part,
 * because dcp appends its own `<dcp-message-id>` marker after one and an
 * end-anchored check would miss it. That is the same trap the `/btw`
 * reminder strip hit in production.
 */
const DCP_REMINDER_BLOCK =
  /<dcp-system-reminder\b[^>]*>[\s\S]*?<\/dcp-system-reminder>/gi

/** Remove every dcp reminder block from one piece of text. */
export function stripContextReminderBlocks(text: string): string {
  if (!text.includes("<dcp-system-reminder")) return text
  return text.replace(DCP_REMINDER_BLOCK, "").replace(/\n{3,}/g, "\n\n").trim()
}

/**
 * Whether this turn should strip those blocks: the operator opted in AND no
 * `compress` tool is being proxied. When compress IS proxied the reminder is
 * satisfiable and must survive, or the model is told to compress by nothing
 * and holds a tool it never learns it needs.
 *
 * Resolved from configuration alone so it is available before the spawn
 * block decides anything. A name that is configured but missing from
 * opencode's registry therefore counts as callable and nothing is stripped,
 * which is the conservative direction: the cost is a reminder that stays.
 */
export function shouldStripContextReminders(options: {
  enabled?: boolean
  proxyTools?: readonly string[]
  proxyOpencodeTools?: readonly string[]
}): boolean {
  if (options.enabled !== true) return false
  const namesCompress = (list?: readonly string[]): boolean =>
    (list ?? []).some((name) => String(name).trim().toLowerCase() === "compress")
  return !namesCompress(options.proxyTools) && !namesCompress(options.proxyOpencodeTools)
}

/**
 * Strip dcp reminder blocks from every user and assistant text part.
 *
 * Emptied parts are kept as empty strings rather than dropped: a nudge is
 * sometimes a message's only text part, and removing the part outright could
 * leave a user message with no content at all, which takes the empty-content
 * sentinel path in `getClaudeUserMessage`. Every consumer here already skips
 * a falsy `text`.
 */
export function stripContextReminders(prompt: Prompt): {
  prompt: Prompt
  removed: number
} {
  let removed = 0
  const countIn = (text: string): number =>
    (text.match(DCP_REMINDER_BLOCK) ?? []).length

  const out = prompt.map((message) => {
    if (message.role !== "user" && message.role !== "assistant") return message

    // AI SDK v3 always delivers user/assistant content as a part array, so
    // there is no string form to handle here.
    if (!Array.isArray(message.content)) return message

    let touched = false
    const parts = (message.content as any[]).map((part) => {
      if (!part || part.type !== "text" || typeof part.text !== "string") return part
      const hits = countIn(part.text)
      if (hits === 0) return part
      removed += hits
      touched = true
      return { ...part, text: stripContextReminderBlocks(part.text) }
    })
    return touched ? ({ ...message, content: parts } as typeof message) : message
  })

  return removed > 0 ? { prompt: out, removed } : { prompt, removed: 0 }
}

/**
 * One message of a replay without the dcp reminders a newer message of the same
 * replay repeats word for word (h #g365). `seen` holds the reminders kept so
 * far, so the messages must be handed in newest first.
 *
 * dcp anchors the same block into message after message, and an older copy says
 * nothing the newest does not. Only the text parts it writes into are read: a
 * reminder quoted in a tool result is content. Safe for the prompt cache,
 * because a replay is new text whatever it holds; never use it on a message a
 * live or resumed Claude session was already sent.
 */
function withoutRepeatedReminders(msg: Prompt[number], seen: Set<string>): Prompt[number] {
  if (msg.role !== "user" && msg.role !== "assistant") return msg
  if (!Array.isArray(msg.content)) return msg
  const parts = [...(msg.content as any[])]
  let touched = false
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]
    if (part?.type !== "text" || typeof part.text !== "string") continue
    const blocks: string[] = part.text.match(DCP_REMINDER_BLOCK) ?? []
    const repeated = new Set<number>()
    for (let b = blocks.length - 1; b >= 0; b--) {
      if (seen.has(blocks[b])) repeated.add(b)
      else seen.add(blocks[b])
    }
    if (repeated.size === 0) continue
    let index = 0
    const text = part.text.replace(DCP_REMINDER_BLOCK, (block: string) =>
      repeated.has(index++) ? "" : block,
    )
    parts[i] = { ...part, text }
    touched = true
  }
  return touched ? ({ ...msg, content: parts } as Prompt[number]) : msg
}

const PDF_MEDIA_TYPE = "application/pdf"

const SUPPORTED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
])

/** An image or PDF file part as a Claude content block, or null to skip it. */
function toAttachmentBlock(part: any): any | null {
  const raw: unknown = part.image ?? part.data ?? part.url ?? part.source?.data
  if (!raw) {
    log.warn("file part without data, skipping")
    return null
  }

  let resolvedMediaType: string = part.mediaType || part.mimeType || part.mime || ""
  let base64: string | null = null

  if (typeof raw === "string") {
    if (raw.startsWith("data:")) {
      const match = /^data:([^;,]+)(?:;[^,]*)*(?:;base64)?,(.*)$/s.exec(raw)
      if (!match) {
        log.warn("malformed data URI, skipping file part")
        return null
      }
      resolvedMediaType = resolvedMediaType || match[1]
      base64 = match[2]
    } else if (/^https?:\/\//i.test(raw)) {
      log.warn("remote URL images are not supported by Claude CLI, skipping")
      return null
    } else {
      base64 = raw
    }
  } else if (raw instanceof URL) {
    log.warn("remote URL images are not supported by Claude CLI, skipping")
    return null
  } else if (raw instanceof Uint8Array || Buffer.isBuffer(raw)) {
    base64 = Buffer.from(raw as Uint8Array).toString("base64")
  } else {
    log.warn("unsupported file part data type", { dataType: typeof raw })
    return null
  }

  // A PDF is a `document` block, which the CLI passes to the API as it is
  // (measured on 2.1.288: Haiku 4.5 read a PDF sent this way, h #g213).
  if (resolvedMediaType.toLowerCase() === PDF_MEDIA_TYPE) {
    return {
      type: "document",
      source: { type: "base64", media_type: PDF_MEDIA_TYPE, data: base64 },
    }
  }

  if (!resolvedMediaType || !SUPPORTED_IMAGE_TYPES.has(resolvedMediaType)) {
    log.warn("unsupported media type for Claude attachment block, skipping", {
      mediaType: resolvedMediaType,
    })
    return null
  }

  return {
    type: "image",
    source: { type: "base64", media_type: resolvedMediaType, data: base64 },
  }
}

/**
 * A file part as the content blocks Claude is sent for it, with the file's
 * name (h #g367): a PDF's in the block's `title`, an image's in a text line
 * right before it. Without a name it is the attachment's block alone, and an
 * empty list when the part is skipped.
 */
function toAttachmentBlocks(part: any): any[] {
  const block = toAttachmentBlock(part)
  if (!block) return []
  const name = attachmentName(part.filename)
  if (!name) return [block]
  if (block.type === "document") return [{ ...block, title: name }]
  return [{ type: "text", text: imageNameLine(name) }, block]
}

function getToolResultText(part: any): string {
  const value = part.output ?? part.result

  if (typeof value === "string") {
    return value
  }

  if (!value || typeof value !== "object") {
    return JSON.stringify(value)
  }

  switch (value.type) {
    case "text":
    case "error-text":
      return String(value.value)
    case "json":
    case "error-json":
      return JSON.stringify(value.value)
    case "execution-denied":
      return value.reason ? `Execution denied: ${value.reason}` : "Execution denied"
    case "content":
      return Array.isArray(value.value)
        ? value.value
            .map((item: any) => {
              if (item?.type === "text") return item.text
              return JSON.stringify(item)
            })
            .join("\n")
        : JSON.stringify(value.value)
    default:
      return JSON.stringify(value)
  }
}

// Compaction-mode caps. These are the only knobs that affect how much
// transcript content reaches the model when opencode invokes /compact.
// 180k chars ≈ 60k tokens worst-case — well under Haiku 4.5's 200k window
// after accounting for system prompt + output budget.
const MAX_HISTORY_CHARS = 180_000
const MAX_TOOL_RESULT_CHARS = 10_000
const MAX_TOOL_INPUT_CHARS = 2_000

function clipWithMarker(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`
}

// Fresh-session replay caps. An assistant message keeps every step's tool
// calls ahead of the prose the model wrote last, so clipping from the end
// dropped the answer and kept the tool output in front of it.
const MAX_REPLAY_MESSAGE_CHARS = 2_000
const MAX_REPLAY_HEAD_CHARS = 1_000
/**
 * The newest messages of a replay keep a larger budget each, because they are
 * what the next turn is about: a plan written over a few replies, a decision
 * taken an exchange ago (issue #114). Six messages is three exchanges, and at
 * most 72k characters before the small budget applies.
 */
export const MAX_REPLAY_RECENT_MESSAGES = 6
export const MAX_REPLAY_RECENT_MESSAGE_CHARS = 12_000
/**
 * The whole replay (issue #116). Without a total the per-message clip still
 * let a long session rebuild a multi-megabyte first message, which the API
 * refused as prompt-too-long, and the compaction that would have recovered
 * it failed the same way. The same number as `MAX_HISTORY_CHARS`, for the same
 * reason: about 60k tokens worst case, under every window the plugin serves.
 * Newest first, so what goes is the oldest.
 */
export const MAX_REPLAY_TOTAL_CHARS = 180_000
/**
 * The instruction updates a bounded replay keeps from the messages it drops
 * (h #g338), on top of `MAX_REPLAY_TOTAL_CHARS`. opencode 2 builds the system
 * prompt from the instruction values the session had when its last compaction
 * ended (or when it started) and sends every change since as a
 * `<system-update>` message, so the system prompt the plugin forwards is only
 * right together with every update after it: a replay that keeps the first and
 * drops an update told a session that had left the Plan agent days earlier
 * that it was still in Plan mode. The updates share this budget evenly, each
 * clipped in the middle like an older message, never below
 * `MIN_REPLAY_INSTRUCTION_UPDATE_CHARS`; past the budget the oldest go.
 * Measured over 239 opencode 2 sessions on one machine: one epoch's updates
 * reach 79 messages and 1.3M characters (a `core/instructions` diff alone
 * reaches 389,000), and at a flat 2,000 characters each they still come to
 * 14,500 at p90 and 120,000 at most, so a flat clip either costs too much or
 * drops the oldest.
 */
export const MAX_REPLAY_INSTRUCTION_UPDATE_CHARS = 40_000
export const MIN_REPLAY_INSTRUCTION_UPDATE_CHARS = 400
/** "User: ", the clip marker and the "\n\n" join, per kept update. */
const REPLAY_ENTRY_OVERHEAD_CHARS = 48

/**
 * How opencode 2 lowers a system message on the `aisdk` route
 * (`ProviderShared.wrapSystemUpdate`, read out of `@opencode/core` 2.5.1): a
 * user message of its own whose only content is one text part,
 * `<system-update>\n<text>\n</system-update>`, with the text XML-escaped, so
 * the closing tag can only be the last thing in it. The message carries no
 * metadata, so this shape is the only provenance there is. opencode 1 writes
 * none.
 */
const SYSTEM_UPDATE_OPEN = "<system-update>\n"
const SYSTEM_UPDATE_CLOSE = "\n</system-update>"

/**
 * The text of an opencode instruction update (a system message opencode 2
 * lowered into a user message), or null for every other message. opencode-dcp
 * writes its message references and its reminders after the closing tag, in
 * either order and more than one, so only those may follow it (h #g367); the
 * update itself comes back character for character. A user who types exactly
 * that shape gets the same treatment, which only ever keeps a message in a
 * replay.
 */
export function instructionUpdateText(msg: { role: string; content?: unknown }): string | null {
  if (msg.role !== "user") return null
  const parts =
    typeof msg.content === "string"
      ? [{ type: "text", text: msg.content }]
      : Array.isArray(msg.content)
        ? (msg.content as any[])
        : []
  if (parts.length === 0) return null
  if (!parts.every((part) => part?.type === "text" && typeof part.text === "string")) return null
  const text = parts.map((part) => part.text).join("\n").trimStart()
  if (!text.startsWith(SYSTEM_UPDATE_OPEN)) return null
  // The first closing tag is the real one: the text inside is escaped.
  const close = text.indexOf("</system-update>")
  if (close === -1) return null
  const update = text.slice(0, close + "</system-update>".length)
  if (!update.endsWith(SYSTEM_UPDATE_CLOSE)) return null
  const after = text.slice(update.length).replace(DCP_REMINDER_BLOCK, "")
  return withoutTrailingDcpMessageRefs(after).trim() === "" ? update : null
}

/**
 * The instruction updates among the messages a bounded replay drops, rendered
 * as replay entries in order, under `MAX_REPLAY_INSTRUCTION_UPDATE_CHARS`.
 */
function keptInstructionUpdates(dropped: Prompt): string[] {
  const updates: string[] = []
  for (const msg of dropped) {
    const text = instructionUpdateText(msg)
    if (text !== null) updates.push(text)
  }
  if (updates.length === 0) return []
  const share = Math.max(
    MIN_REPLAY_INSTRUCTION_UPDATE_CHARS,
    Math.min(
      MAX_REPLAY_MESSAGE_CHARS,
      Math.floor(MAX_REPLAY_INSTRUCTION_UPDATE_CHARS / updates.length) - REPLAY_ENTRY_OVERHEAD_CHARS,
    ),
  )
  const kept: string[] = []
  let total = 0
  for (let i = updates.length - 1; i >= 0; i--) {
    const entry = `User: ${clipMiddle(updates[i], share)}`
    if (total + entry.length > MAX_REPLAY_INSTRUCTION_UPDATE_CHARS) break
    kept.push(entry)
    total += entry.length + 2
  }
  return kept.reverse()
}

/** Keep the start and, above all, the end; drop the middle. */
function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.min(Math.floor(max / 4), MAX_REPLAY_HEAD_CHARS)
  const tail = max - head
  return `${text.slice(0, head)}\n…[${text.length - max} chars omitted]…\n${text.slice(-tail)}`
}

function renderToolInput(input: unknown): string {
  let raw: string
  try {
    raw = typeof input === "string" ? input : JSON.stringify(input)
  } catch {
    raw = String(input)
  }
  return clipWithMarker(raw, MAX_TOOL_INPUT_CHARS)
}

function renderMessageContentForCompaction(
  msg: any,
): { text: string; toolResultCount: number } {
  const lines: string[] = []
  let toolResultCount = 0

  if (typeof msg.content === "string") {
    return { text: msg.content, toolResultCount: 0 }
  }

  if (!Array.isArray(msg.content)) {
    return { text: "", toolResultCount: 0 }
  }

  for (const part of msg.content as any[]) {
    if (!part) continue
    switch (part.type) {
      case "text":
        if (part.text) lines.push(part.text)
        break
      case "tool-call":
        lines.push(
          `[tool_use:${part.toolName ?? "unknown"}(${renderToolInput(part.input)})]`,
        )
        break
      case "tool-result":
        toolResultCount++
        lines.push(
          `[tool_result:${part.toolName ?? part.toolCallId ?? "unknown"}]\n${clipWithMarker(
            getToolResultText(part),
            MAX_TOOL_RESULT_CHARS,
          )}`,
        )
        break
      case "image":
        lines.push(
          `[image: ${part.mediaType ?? part.mimeType ?? "unknown"}]`,
        )
        break
      case "file":
        lines.push(
          `[file: ${part.mediaType ?? part.mimeType ?? "unknown"}]`,
        )
        break
      case "reasoning":
        // Skip reasoning blocks in compaction — they bloat input without
        // helping the summarizer.
        break
    }
  }

  return { text: lines.join("\n"), toolResultCount }
}

function isConversationMessage(msg: { role: string }): boolean {
  return msg.role === "user" || msg.role === "assistant" || msg.role === "tool"
}

/**
 * Compact conversation history into a context summary.
 *
 * - mode "fresh-session" (default): includes user, assistant and tool roles,
 *   renders each with the same serializer /compact uses so tool inputs and
 *   result bodies survive, then clips each message by dropping the MIDDLE, so
 *   the prose a message ends on is kept: the newest MAX_REPLAY_RECENT_MESSAGES
 *   at MAX_REPLAY_RECENT_MESSAGE_CHARS each, everything older at
 *   MAX_REPLAY_MESSAGE_CHARS, and the whole replay at MAX_REPLAY_TOTAL_CHARS,
 *   dropping the oldest messages first under one `[N earlier messages
 *   omitted ...]` line (issues #114 and #116), except opencode's instruction
 *   updates, which are kept in order under their own budget (h #g338). Used when starting a fresh CLI
 *   session that lost its prior session id. It used to filter to
 *   user/assistant only and reduce tool content to `[Called N tool(s)]`
 *   placeholders, which silently dropped subagent output entirely (issue #29).
 * - mode "compaction": rich serializer for opencode /compact. Includes
 *   tool roles, renders tool_use input and tool_result content (each
 *   clipped at MAX_TOOL_RESULT_CHARS), and caps aggregate output at
 *   MAX_HISTORY_CHARS by dropping oldest entries first, after clipping the
 *   first one that does not fit whole into the room left (h #g352).
 *   `omitSystem` leaves the `system` messages out, for opencode 2 (h #g361).
 *
 * `messages` renders an explicit run of messages instead of the prompt's own
 * history: the stretch a reused Claude session missed while the conversation
 * ran under another session key (issue #114). The whole run is rendered, on the
 * same budget. The default ends at the last assistant message, because
 * `getClaudeUserMessage` sends everything after it, whole, as the current
 * message (h #g362).
 */
export function compactConversationHistory(
  prompt: Prompt,
  opts: {
    mode?: "fresh-session" | "compaction"
    messages?: Prompt
    omitSystem?: boolean
    /** Keep one copy of a repeated dcp reminder, the newest. Not in "compaction" mode. */
    dropRepeatedReminders?: boolean
  } = {},
): string | null {
  const mode = opts.mode ?? "fresh-session"
  const dropRepeatedReminders = opts.dropRepeatedReminders === true

  if (mode === "compaction") {
    return buildCompactionHistory(filterSideQuestionHistory(prompt), opts.omitSystem === true)
  }

  if (opts.messages) {
    const run = filterSideQuestionHistory(opts.messages).filter(isConversationMessage)
    return run.length === 0 ? null : renderReplay(run, dropRepeatedReminders)
  }

  // `tool`-role messages carry the results of everything opencode ran itself,
  // so they belong in the transcript. Filtering them out (issue #29) meant a
  // subagent's whole answer vanished: the assistant message kept a
  // `[Called 1 tool(s): task]` placeholder and the result it referred to was
  // never rendered at all.
  //
  // It ends where the current message begins. Everything but the prompt's last
  // message used to go in, so whatever else followed the last reply went out
  // twice, the copy in here clipped: opencode 2's compaction checkpoint, a
  // message whose turn failed before it was answered, an instruction update.
  // The boundary is found before the asides are filtered out, on the same
  // prompt `getClaudeUserMessage` looks at.
  const history = filterSideQuestionHistory(
    prompt.slice(0, currentMessageStart(prompt)),
  ).filter(isConversationMessage)
  return history.length === 0 ? null : renderReplay(history, dropRepeatedReminders)
}

/**
 * Where the current message begins: right after the last assistant message.
 * What precedes it is history, what follows it is sent whole, so a message is
 * on exactly one side (h #g362).
 */
function currentMessageStart(prompt: Prompt): number {
  let start = prompt.length
  while (start > 0 && prompt[start - 1].role !== "assistant") start--
  return start
}

/**
 * Render a run of conversation messages as a text replay: newest first within
 * the budget, then back into order, so what a bounded replay loses is always
 * the oldest.
 */
function renderReplay(messages: Prompt, dropRepeatedReminders: boolean): string | null {
  const entries: string[] = []
  const reminders = new Set<string>()
  let total = 0
  let rank = 0
  let omitted = 0

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    const role =
      msg.role === "user" ? "User" : msg.role === "assistant" ? "Assistant" : "Tool"

    // Same renderer the /compact transcript uses, so tool inputs and result
    // bodies survive instead of collapsing to counts. This path used to write
    // `[Called N tool(s): ...]` / `[Received N tool result(s)]` and discard
    // every byte of the payload, which is the second half of issue #29.
    // Repeated reminders go before the clip, which would otherwise keep one at
    // the end of a message in place of the message's own last lines.
    const { text } = renderMessageContentForCompaction(
      dropRepeatedReminders ? withoutRepeatedReminders(msg, reminders) : msg,
    )
    if (!text.trim()) continue

    const max =
      rank < MAX_REPLAY_RECENT_MESSAGES
        ? MAX_REPLAY_RECENT_MESSAGE_CHARS
        : MAX_REPLAY_MESSAGE_CHARS
    rank++
    const entry = `${role}: ${clipMiddle(text, max)}`
    if (total + entry.length > MAX_REPLAY_TOTAL_CHARS) {
      omitted = i + 1
      break
    }
    entries.push(entry)
    total += entry.length + 2 // +2 for the "\n\n" join
  }

  if (entries.length === 0) return null

  entries.reverse()
  if (omitted > 0) {
    // opencode's instruction updates among the dropped messages stay, oldest
    // first, ahead of everything kept (which is newer than all of them): each
    // one amends the system prompt, and the system prompt is still sent whole.
    const updates = keptInstructionUpdates(messages.slice(0, omitted))
    const dropped = omitted - updates.length
    log.info("replay bounded: the oldest messages were dropped", {
      omitted: dropped,
      kept: entries.length,
      chars: total,
      instructionUpdates: updates.length,
    })
    const head: string[] = []
    if (dropped > 0) {
      head.push(
        `[${dropped} earlier message${dropped === 1 ? "" : "s"} omitted: the replay is capped at ${MAX_REPLAY_TOTAL_CHARS} characters]`,
      )
    }
    if (updates.length > 0) {
      head.push(
        `[Kept from those messages, in order: the ${updates.length === 1 ? "instruction update" : `${updates.length} instruction updates`} opencode sent after the system prompt]`,
        ...updates,
      )
    }
    entries.unshift(...head)
  }
  return entries.join("\n\n")
}

/**
 * opencode 2 can compact a session before its first step: it estimates the
 * request (system prompt, every tool schema) and compacts when the estimate
 * crosses its ceiling, even when the session holds nothing but the prompt that
 * started it. A subagent with many direct tools hits this. The model then
 * summarizes an empty conversation ("No prior conversation exists"), and when
 * that summary leaves the prompt out, the next step has no task at all.
 *
 * When the compaction request's history is exactly one user message of text
 * and nothing else, there is nothing to summarize, so the summary is that
 * message, word for word, with no model call. The request's last user message
 * is opencode's compaction instruction (as in `buildCompactionHistory`) and
 * is not history. Returns the summary, or null when the history holds more.
 *
 * Also null for a message longer than `MAX_HISTORY_CHARS`: a prompt that size
 * is itself what crossed the ceiling, so a summary that repeats it whole would
 * leave opencode estimating the same request on the next step and compacting
 * again, by then with a proxied call parked (h #g225).
 */
export function pendingPromptSummary(prompt: Prompt): string | null {
  const messages = prompt.filter((message) => message.role !== "system")
  if (messages.length !== 2) return null
  const [pending, instruction] = messages
  if (pending.role !== "user" || instruction.role !== "user") return null

  const parts = pending.content as ReadonlyArray<{ type: string; text?: string }>
  if (parts.length === 0 || parts.some((part) => part.type !== "text")) return null
  const text = parts
    .map((part) => part.text ?? "")
    .join("\n")
    .trim()
  if (!text || text.length > MAX_HISTORY_CHARS) return null

  const note = [
    "This session's history holds only the task below: no reply or tool result is recorded in it yet.",
    "The task is the user's message below, word for word. Carry it out now.",
    "",
    text,
  ].join("\n")

  // opencode 2 checks the summary against the template in its instruction and
  // asks again when no line is one of the template's `## ` headings. That retry
  // adds a message, so this guard no longer matches it and the model writes an
  // empty template, without the task. Answer in the template's own headings.
  const headings = compactionTemplateHeadings(instruction)
  if (headings.length === 0) return note
  return [
    `${headings[0]}\n${note}`,
    ...headings.slice(1).map((heading) => `${heading}\n- (none)`),
  ].join("\n\n")
}

/**
 * The `## ` headings of the summary template in opencode's compaction
 * instruction, in order. Lower levels (`### `) are left out: they sit under a
 * `## ` heading, which alone is enough for opencode's template check.
 */
function compactionTemplateHeadings(instruction: Prompt[number]): string[] {
  const parts = instruction.content as ReadonlyArray<{ type: string; text?: string }>
  const text = parts.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("\n")
  const template = /<template>([\s\S]*?)<\/template>/.exec(text)?.[1] ?? ""
  return template
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^## \S/.test(line))
}

/**
 * The least room a message that does not fit whole is clipped into; below it
 * the message is dropped like every older one. The replay's per-message
 * budget, so a clipped message still says something.
 */
const MIN_COMPACTION_CLIP_CHARS = MAX_REPLAY_MESSAGE_CHARS
/** The `\n…[N chars omitted]…\n` marker `clipMiddle` writes, with room to spare. */
const CLIP_MARKER_CHARS = 48

/**
 * `omitSystem` is opencode 2's case (h #g361). There the request's `system`
 * messages are the conversation's own system prompt, sent for opencode's own
 * cache reuse, and its instruction (the last user message) is complete and
 * asks for setup to be left out: 76,691 of 79,571 characters in one measured
 * transcript. On opencode 1 the one `system` message is the compaction
 * agent's own prompt, which nothing else in the request repeats, so it stays.
 * Instruction updates (`<system-update>`) are user messages and always stay.
 */
function buildCompactionHistory(prompt: Prompt, omitSystem: boolean): string | null {
  // Iterate newest-first, accumulate up to MAX_HISTORY_CHARS, then reverse
  // to chronological order. Oldest messages get dropped when the budget
  // is exhausted, since they are the least relevant for a summary of recent
  // work. The first message that does not fit whole is clipped in the middle
  // into the room left, as `renderReplay` clips (h #g352): dropped whole, a
  // compaction of one message larger than the budget handed the model only
  // the instruction, and a huge message just past newer ones vanished.
  const entries: string[] = []
  let total = 0
  let totalToolResults = 0
  let droppedOldest = 0
  let clippedChars = 0

  // Skip the trailing user message: opencode's /compact appends the
  // synthesis instruction as the final user turn. The instruction itself
  // is added by getClaudeUserMessage after the transcript block, so we
  // don't want it duplicated inside the transcript.
  const end = prompt.length > 0 && prompt[prompt.length - 1].role === "user"
    ? prompt.length - 1
    : prompt.length

  for (let i = end - 1; i >= 0; i--) {
    const msg = prompt[i] as any
    if (omitSystem && msg.role === "system") continue
    const roleLabel =
      msg.role === "user"
        ? "User"
        : msg.role === "assistant"
          ? "Assistant"
          : msg.role === "tool"
            ? "Tool"
            : msg.role

    const { text, toolResultCount } = renderMessageContentForCompaction(msg)
    if (!text.trim()) continue

    const entry = `${roleLabel}: ${text}`
    if (total + entry.length > MAX_HISTORY_CHARS) {
      const room = MAX_HISTORY_CHARS - total - roleLabel.length - 2 - CLIP_MARKER_CHARS
      if (room >= MIN_COMPACTION_CLIP_CHARS) {
        entries.push(`${roleLabel}: ${clipMiddle(text, room)}`)
        total += entries[entries.length - 1].length
        totalToolResults += toolResultCount
        clippedChars = text.length - room
        droppedOldest = i
      } else {
        droppedOldest = i + 1
      }
      break
    }
    entries.push(entry)
    total += entry.length + 2 // +2 for the "\n\n" join
    totalToolResults += toolResultCount
  }

  if (entries.length === 0) return null

  entries.reverse()
  log.info("built compaction history", {
    entries: entries.length,
    chars: total,
    toolResults: totalToolResults,
    droppedOldestBefore: droppedOldest,
    clippedChars,
  })

  return entries.join("\n\n")
}

/**
 * Convert AI SDK prompt into a Claude CLI stream-json user message.
 *
 * `compactionMode` switches behavior for opencode /compact: the prior
 * transcript is rendered with rich tool content (not placeholders) and the
 * wrapper framing tells the model this is the authoritative thread.
 *
 * Reasoning effort is not part of the message. It used to ride here as a
 * thinking keyword ("(ultrathink)"), but Claude Code dropped every keyword
 * except that one, so effort now reaches the CLI as CLAUDE_CODE_EFFORT_LEVEL
 * at spawn time (see `claudeSpawnEnv`).
 */
export function getClaudeUserMessage(
  prompt: Prompt,
  includeHistoryContext: boolean = false,
  opts: {
    compactionMode?: boolean
    /** Leave `system` messages out of the /compact transcript: opencode 2 (`buildCompactionHistory`). */
    compactionOmitSystem?: boolean
    /** PTY compaction has no appended system prompt, so type its instructions. */
    compactionInstructions?: string
    cliToolCallIds?: ReadonlySet<string>
    stripContextReminders?: boolean
    /**
     * In a replay and in the messages a session missed, keep one copy of a
     * repeated dcp reminder, the newest (h #g365). An ordinary turn never
     * reads it.
     */
    dropRepeatedReminders?: boolean
    /**
     * The messages this turn's Claude session never saw, because the
     * conversation ran under another session key in between
     * (`findMissedMessages`, issue #114). Replayed ahead of the current
     * message, on the fresh-session replay's budget. Ignored on a replay turn,
     * which carries everything already, and on a compaction turn.
     */
    missed?: Prompt
    /**
     * Stamp `client_composed` so the CLI delivers the text as written, with
     * no slash-command dispatch and no `@path` expansion (h #g276). The
     * caller resolves `verbatimPrompts`; omitted, the envelope is unchanged.
     */
    verbatimPrompts?: boolean
    /**
     * Where the turn's `claude` finds the operator's own commands. Given, a
     * message that runs one of them goes out unstamped (`ownCommandIn`,
     * h #g280), and a typed short name the CLI lists under one plugin is sent
     * as that plugin's full name (`expandShortCommand`, h #g322); omitted,
     * `verbatimPrompts` alone decides and the text is sent as typed.
     */
    ownCommands?: OwnCommandContext
    /**
     * A text block appended after the current message, for a compaction run
     * on a fork of the conversation (h #g284): the fork already holds the
     * conversation, so it gets opencode's instruction and this line, not a
     * transcript.
     */
    trailingInstruction?: string
  } = {},
): string {
  const compactionMode = opts.compactionMode === true
  const verbatim = opts.verbatimPrompts === true
  const cliToolCallIds = opts.cliToolCallIds
  const content: any[] = []

  // The account-failover form is the plugin's own dialog: Claude never issued
  // that call and never saw its answer. The transcript rebuilds stripped it
  // already; the current message did not, so on the turn after a form the
  // answer reached Claude as a stray `<opencode_tool_result>` ("The user
  // dismissed this question"), measured 2026-09-23.
  prompt = stripSubagentDispatchParts(stripAccountFailoverParts(prompt))

  // Done once here, at the top, so every path below (the current message,
  // the fresh-session rebuild and the /compact transcript) sees the cleaned
  // text without each needing its own flag.
  if (opts.stripContextReminders) {
    const stripped = stripContextReminders(prompt)
    if (stripped.removed > 0) {
      log.info("stripped unsatisfiable context reminders", {
        blocks: stripped.removed,
      })
      prompt = stripped.prompt
    }
  }

  /**
   * A `tool_result` block is only meaningful to a resumed CLI session when
   * that session issued the matching `tool_use`. Anything opencode ran on its
   * own behalf (a `subtask: true` command's `task` call, issue #29) has an id
   * the CLI never emitted, so the block is orphaned: Claude cannot resolve it
   * and the payload, which is right there in the envelope, is unreachable.
   * Those are rendered as plain text instead, which keeps the content and
   * loses only the pairing the CLI could not have honoured anyway.
   *
   * `cliToolCallIds` is the set of calls this CLI process is waiting on. When
   * a caller does not supply it we keep the old unconditional block, so a
   * forgotten call site degrades to today's behaviour rather than breaking
   * the proxy round-trip.
   *
   * A replay starts a session that issued no call at all, and the result is
   * nowhere else in the envelope, so there it is always text (h #g362).
   */
  const issuedByThisSession = (id: string): boolean =>
    (compactionMode || !includeHistoryContext) && (!cliToolCallIds || cliToolCallIds.has(id))
  const pushToolResult = (part: any): void => {
    const id = part.toolCallId
    const text = getToolResultText(part)
    if (issuedByThisSession(id)) {
      content.push({ type: "tool_result", tool_use_id: id, content: text })
      return
    }
    log.info("rendering opencode-side tool result as text", {
      toolCallId: id,
      toolName: part.toolName,
      chars: text.length,
    })
    content.push({
      type: "text",
      text: `<opencode_tool_result tool="${part.toolName ?? "unknown"}">\n${text}\n</opencode_tool_result>`,
    })
  }

  if (compactionMode) {
    const transcript = compactConversationHistory(prompt, {
      mode: "compaction",
      omitSystem: opts.compactionOmitSystem,
    })
    if (transcript) {
      log.info("including compaction transcript", {
        historyLength: transcript.length,
      })
      content.push({
        type: "text",
        text: `<conversation_transcript>
${transcript}
</conversation_transcript>

The complete prior conversation appears above. The synthesis instructions follow below.

`,
      })
    }
    if (opts.compactionInstructions?.trim()) {
      content.push({ type: "text", text: opts.compactionInstructions })
    }
  } else if (includeHistoryContext) {
    const historyContext = compactConversationHistory(prompt, {
      dropRepeatedReminders: opts.dropRepeatedReminders,
    })
    if (historyContext) {
      log.info("including conversation history context", {
        historyLength: historyContext.length,
      })
      content.push({
        type: "text",
        text: `<conversation_history>
The following is a summary of our conversation so far, replayed as text because no Claude session was available to continue it:

${historyContext}

</conversation_history>

Now continuing with the current message:

`,
      })
    }
  } else if (opts.missed && opts.missed.length > 0) {
    const missed = compactConversationHistory(prompt, {
      messages: opts.missed,
      dropRepeatedReminders: opts.dropRepeatedReminders,
    })
    if (missed) {
      log.info("including the messages this claude session missed", {
        messages: opts.missed.length,
        chars: missed.length,
      })
      content.push({
        type: "text",
        text: `<missed_conversation>
The conversation continued under another opencode agent or model while this session was not asked. These are the messages exchanged since your last reply, replayed as text. They are part of this conversation: decisions and plans made there stand, and work done there is done.

${missed}

</missed_conversation>

Now continuing with the current message:

`,
      })
    }
  }

  // Every message since the last assistant message, which a replay leaves out.
  for (const msg of prompt.slice(currentMessageStart(prompt))) {
    if (msg.role === "user") {
      if (parseSideQuestionContent(msg.content) !== null) continue
      if (typeof msg.content === "string") {
        const str = msg.content as string
        if (str.trim()) {
          content.push({ type: "text", text: str })
        }
      } else if (Array.isArray(msg.content)) {
        for (const part of msg.content as any[]) {
          if (part.type === "text") {
            if (part.text && part.text.trim()) {
              content.push({ type: "text", text: part.text })
            }
          } else if (part.type === "file" || part.type === "image") {
            const blocks = toAttachmentBlocks(part)
            if (blocks.length > 0) {
              content.push(...blocks)
            } else {
              log.debug("skipped unsupported file part", {
                mediaType: part.mediaType,
              })
            }
          } else if (part.type === "tool-result") {
            pushToolResult(part)
          }
        }
      }
    } else if (msg.role === "tool") {
      // AI SDK V3 delivers tool results in `tool`-role messages, not `user`.
      // Without this branch we'd hit the empty-content sentinel path and
      // send "(empty)" to Claude CLI instead of the actual tool result —
      // forcing the user to press "continue" between proxy tool calls.
      if (Array.isArray(msg.content)) {
        for (const part of msg.content as any[]) {
          if (part?.type === "tool-result") {
            pushToolResult(part)
          }
        }
      }
    }
  }

  if (opts.trailingInstruction?.trim()) {
    content.push({ type: "text", text: opts.trailingInstruction })
  }

  if (content.length === 0) {
    // CLI rejects a zero-block message with 400, and Anthropic rejects
    // whitespace-only text blocks — so we need a non-whitespace sentinel.
    // "(empty)" matches the parenthetical meta-note convention this file
    // already uses for reasoning keywords ("(think)", "(megathink)", etc.),
    // which the model reads as out-of-band metadata rather than a prompt to
    // continue its previous turn.
    log.warn("empty user content; sending sentinel to satisfy CLI")
    return userEnvelope([{ type: "text", text: "(empty)" }], verbatim)
  }

  // Headless Claude Code does not resolve a plugin skill's short name
  // (`/test-cards` for `stripe:test-cards`, measured on 2.1.322), so a short
  // name the CLI listed under exactly one plugin is sent under its full name.
  // Done with `verbatimPrompts` off too: the CLI parses the text either way.
  const expanded: ReturnType<typeof expandShortCommand> = opts.ownCommands
    ? expandShortCommand(content, opts.ownCommands)
    : { content }
  if (expanded.to) {
    log.info("sending a claude code command under the full name it was listed with", {
      typed: expanded.from,
      command: expanded.to,
    })
  }
  const message = expanded.content as any[]
  const ownCommand = verbatim && opts.ownCommands ? ownCommandIn(message, opts.ownCommands) : null
  if (ownCommand) {
    log.info("sending the operator's own claude code command as typed", { command: ownCommand })
  }
  return userEnvelope(message, verbatim && !ownCommand)
}

/**
 * The plain user messages that follow the last assistant message, one array of
 * content blocks per message, plus the prompt index of that assistant message.
 *
 * A tool-result turn resolves the parked proxy calls and never writes a user
 * envelope, so anything the host promoted into the prompt beside the results
 * (a background-PTY notice, a mail-watch notice, a steered prompt) has to be
 * forwarded by the caller or the CLI never sees it. `tool` messages and
 * `tool-result` parts are skipped: those are what the resolution already
 * delivers. The index identifies which assistant boundary the messages belong
 * to, so a later tool-result turn for the same boundary does not send them twice.
 */
export function getTrailingUserMessages(
  prompt: Prompt,
  opts: { stripContextReminders?: boolean } = {},
): {
  assistantIndex: number
  messages: any[][]
} {
  // The same cleaning `getClaudeUserMessage` applies, so a forwarded message
  // never carries what the envelope path would have removed.
  prompt = stripSubagentDispatchParts(stripAccountFailoverParts(prompt))
  if (opts.stripContextReminders) prompt = stripContextReminders(prompt).prompt
  let assistantIndex = -1
  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i].role === "assistant") {
      assistantIndex = i
      break
    }
  }
  const messages: any[][] = []
  for (let i = assistantIndex + 1; i < prompt.length; i++) {
    const msg = prompt[i]
    if (msg.role !== "user") continue
    if (parseSideQuestionContent(msg.content) !== null) continue
    const blocks: any[] = []
    if (typeof msg.content === "string") {
      if ((msg.content as string).trim()) blocks.push({ type: "text", text: msg.content })
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as any[]) {
        if (part.type === "text") {
          if (part.text && part.text.trim()) blocks.push({ type: "text", text: part.text })
        } else if (part.type === "file" || part.type === "image") {
          blocks.push(...toAttachmentBlocks(part))
        }
      }
    }
    if (blocks.length > 0) messages.push(blocks)
  }
  return { assistantIndex, messages }
}
