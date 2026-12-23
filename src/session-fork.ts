import { createHash } from "node:crypto"
import type { LanguageModelV3 } from "@ai-sdk/provider"
import { blankAccountProvider } from "./account-groups.js"
import { DCP_COMPACT_REF_LINE, DCP_MESSAGE_ID_TAG } from "./dcp-message-refs.js"
import { log } from "./logger.js"

type Prompt = Parameters<LanguageModelV3["doGenerate"]>[0]["prompt"]

/**
 * Forking an opencode session with the Claude prompt cache intact.
 *
 * opencode's own fork copies a conversation into a brand new session, and the
 * new session reaches this plugin as a new session key with no Claude session
 * id behind it, so the turn takes the fresh-session path: the whole thread is
 * re-rendered as text into the first message and paid for again as cache
 * writes. `claude --resume <parent> --fork-session` does the same branching on
 * the CLI's side for a fraction of that, and leaves the parent untouched.
 *
 * The hard part is not the flag, it is knowing that the new session IS a fork
 * and of WHAT. Neither opencode major hands that to a provider:
 *
 * - opencode 1.18.34 copies every message into the new session with fresh ids,
 *   sets no `parentID` (that still means "subagent child" and nothing else),
 *   and records the relationship only in the derived title `<parent> (fork
 *   #N)`. A title is renameable, so it is not an identity.
 * - opencode 2.0.16 publishes a `session.forked` event carrying `parentID` and
 *   a boundary, but a plugin is handed neither that event nor a route that
 *   reports it.
 *
 * What a provider does see is the conversation itself, and on a fork that is
 * the parent's conversation verbatim. So the match here is made on content: a
 * per-message digest chain is recorded for every key this provider serves, and
 * a new key whose history starts with a recorded chain is that chain's fork.
 * Content matching is also the only rule that works the same on both majors.
 *
 * Everything below is deliberately conservative: the match must be exact, the
 * binary must be the same one (a transcript cannot be resumed across
 * accounts), and anything that does not match falls back to today's replay.
 */

/** One conversation message, reduced to its role and a content digest. */
export interface ForkMessageDigest {
  role: "user" | "assistant" | "tool"
  digest: string
  /**
   * The images the message holds, in order, `IMAGE_DIGEST_LENGTH` characters
   * each, `REMOVED_IMAGE` for one opencode took out. Kept beside `digest`
   * rather than in it, because an image and its removal must compare alike
   * while two different images must not (`sameImages`). Absent without images,
   * and in a chain built before version 4.
   */
  images?: string
}

interface ForkFingerprint {
  entries: ForkMessageDigest[]
  /**
   * The binary that served this conversation. A Claude transcript lives under
   * one account's config dir and `--resume` can never cross accounts, so a
   * candidate whose path differs is not a candidate at all.
   */
  cliPath: string
  /** Insertion counter, so the freshest of two equally good matches wins. */
  seq: number
}

const fingerprints = new Map<string, ForkFingerprint>()
let fingerprintSeq = 0

/**
 * Same shape and reasoning as `MAX_CLAUDE_SESSION_ENTRIES`: the map is only
 * written for keys this provider actually serves, but a long-lived
 * `opencode serve` hopping projects would otherwise grow it forever.
 */
export const MAX_FORK_FINGERPRINTS = 64

/**
 * How a digest is computed. A chain is only comparable with one built the same
 * way, and the resume store keeps chains across restarts AND upgrades, so a
 * record says which way it was built (h #g258).
 *
 * 1. Every text and tool output hashed as it arrived.
 * 2. The same, with opencode-dcp's message references taken out first.
 * 3. The same, with dcp's context-limit reminder taken out as well.
 * 4. The same, with every image kept beside the digest instead of in it, and
 *    an image opencode removed counted as the image it was.
 *
 * Version 2 exists because dcp numbers messages in memory: it hands every
 * message it sends a provider a `<dcp-message-id>m0004</dcp-message-id>` tag
 * (appended to each user text part and each completed tool output), allocates
 * the numbers in order, never reuses one, and forgets them all when opencode
 * restarts. Measured on opencode 1.19.3 with dcp 3.2.0: after an undo removed
 * the second of three messages, the third carried `m0004` before a restart and
 * `m0003` after it, with every word of it unchanged, so `resumeAfterRestart`
 * refused it as a changed conversation and replayed the thread as text. A
 * plain conversation and a compacted one kept their numbers and resumed.
 *
 * Version 3 is the same mistake one layer out, and it cost far more because it
 * fired mid-session rather than once per restart (h #g262). dcp also appends a
 * `<dcp-system-reminder>` block, its MAX CONTEXT LIMIT warning, to a message
 * that is already in the history, and it keeps doing so as the thread grows.
 * So a user message goes out on its own turn as the operator wrote it and
 * comes back on the next turn 1,091 characters longer, which
 * `classifyConversationChange` read as the thread having been edited:
 * `rewound`, a healthy `claude` killed, the thread replayed as text. Measured
 * over 99 Claude CLI transcripts this plugin wrote, 32 distinct user messages
 * were seen both with the block and without it, against zero for any
 * opencode-authored block; the matching `plugin.log` holds 28 such false
 * verdicts in one day, 22 of them with `removedUserMessages: 1`.
 *
 * Only dcp's own blocks are removed. opencode's `<system-reminder>` blocks are
 * STORED with the message (1,982 parts in the operator's own database carry
 * one), so they are content rather than a per-request injection, and dropping
 * them would blind the digest to a real edit.
 *
 * Version 4 is that mistake once more, made by opencode itself (h #g363). Past
 * 25 MiB of inline images in one request (opencode 2 since 2026-07-31,
 * opencode 1 from 1.19.6) it replaces the oldest with `IMAGE_REMOVED_TEXT`
 * until the rest fit 15 MiB, so messages already in the history change under a
 * live session. Measured on 2.5.1 and 2.6.7: every cut read as `rewound`,
 * ended a healthy `claude` that still had all the images, and replayed the
 * thread as text without any of them; a restart's resume was refused too. See
 * `imageSlot` for what is compared instead, and `carriesToolImages` for the
 * message opencode 2 drops at a cut. A conversation without images hashes the
 * same under versions 3 and 4.
 */
export const DIGEST_VERSION = 4

/**
 * What opencode puts in an image's place, one text part per image, word for
 * word the same in 1.19.6, 2.5.1 and 2.6.7 (`IMAGE_REMOVED` in 1.x
 * `session/message-v2.ts` and 2.x `session/model-request.ts`). Compared whole:
 * any other wording is ordinary text, and a cut then reads as an edit, as it
 * did before version 4. The notes for a PDF, audio or video are other texts and
 * are not covered: opencode writes those only past limits this provider does
 * not reach.
 */
export const IMAGE_REMOVED_TEXT =
  "[This image was removed to reduce the request size and is no longer visible. " +
  "Do not make claims about its contents from memory. If needed, retrieve it again " +
  "with an available tool or ask the user to attach it again.]"

/** The text opencode opens the user message with that carries tool results' media. */
const TOOL_MEDIA_TEXT = "Attached media from tool result:"
/** What opencode 2 leaves in a tool result whose whole content was media. */
const TOOL_MEDIA_FOLLOWS_TEXT = "Media attached in the following user message."

const IMAGE_DIGEST_LENGTH = 16
const REMOVED_IMAGE = "-".repeat(IMAGE_DIGEST_LENGTH)

/** Whether a content part, or an item of a tool result's content, is an image. */
function isImage(part: unknown): boolean {
  const p = part as { type?: unknown; mediaType?: unknown } | null
  return (
    typeof p?.type === "string" &&
    (p.type.startsWith("image") || /^image\//i.test(String(p.mediaType ?? "")))
  )
}

/** Whether a content part stands for an image: the image, or the note opencode left for it. */
function isImageSlot(part: unknown): boolean {
  const p = part as { type?: unknown; text?: unknown } | null
  return isImage(part) || (p?.type === "text" && p.text === IMAGE_REMOVED_TEXT)
}

/** What an image slot is compared by: its bytes, or `REMOVED_IMAGE`. */
function imageSlot(part: unknown): string {
  if (!isImage(part)) return REMOVED_IMAGE
  const p = part as { mediaType?: unknown; data?: unknown; image?: unknown; url?: unknown }
  const hash = createHash("sha256").update(String(p.mediaType ?? "")).update("\u0000")
  hashData(hash, p.data ?? p.image ?? p.url)
  return hash.digest("hex").slice(0, IMAGE_DIGEST_LENGTH)
}

/**
 * Whether two lists of images can be the same one: as long as each other, and
 * in every place the same image, or one opencode has removed on either side. A
 * removed image can come back (an undo takes later images out, so fewer have to
 * go), so it counts for both. An image swapped for another is still a
 * difference; the one swap this cannot see is of an image removed by then, and
 * opencode removes the oldest first, while an edit always makes its message
 * the newest.
 */
function sameImages(a = "", b = ""): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += IMAGE_DIGEST_LENGTH) {
    const x = a.slice(i, i + IMAGE_DIGEST_LENGTH)
    const y = b.slice(i, i + IMAGE_DIGEST_LENGTH)
    if (x !== y && x !== REMOVED_IMAGE && y !== REMOVED_IMAGE) return false
  }
  return true
}

/** Whether two chain entries are the same message. */
export function sameMessage(a: ForkMessageDigest, b: ForkMessageDigest): boolean {
  return a.role === b.role && a.digest === b.digest && sameImages(a.images, b.images)
}

/**
 * Whether this is the user message opencode adds after tool results that held
 * images, for a provider like this one whose tool results are text: a fixed
 * text and the images, nothing else. Nobody typed it.
 *
 * It is no entry of a version 4 chain; its images count for the entry before
 * it. On opencode 2 a removed image's note goes into the tool result the image
 * came from, so a cut shortens this message or takes it away, and a chain that
 * counted it lost a message at every cut (measured on 2.5.1 and 2.6.7). A
 * message with a PDF or anything else in it stays an entry, compared as it is.
 */
function carriesToolImages(msg: { role: string; content: unknown }): boolean {
  if (msg.role !== "user" || !Array.isArray(msg.content) || msg.content.length < 2) return false
  const [first, ...rest] = msg.content as Array<{ type?: unknown; text?: unknown } | null>
  return first?.type === "text" && first.text === TOOL_MEDIA_TEXT && rest.every(isImageSlot)
}

// dcp's message reference in its XML form (opencode 1), anywhere in a text,
// and in its `compact` form (opencode 2) as a text's last line, are
// `DCP_MESSAGE_ID_TAG` and `DCP_COMPACT_REF_LINE` in `src/dcp-message-refs.ts`
// (h #g258, h #g259). Only the XML tag itself goes, not the newlines dcp put
// before it, because those are put there the same way every time.

/**
 * dcp's MAX CONTEXT LIMIT warning, which it appends to a message already in
 * the history and goes on appending to later ones as the thread grows. Removed
 * from version 3 on, for the reason `DIGEST_VERSION` gives.
 */
const DCP_SYSTEM_REMINDER_BLOCK = /<dcp-system-reminder>[\s\S]*?<\/dcp-system-reminder>/g

function withoutDcpRefs(text: string, version: number): string {
  let out = text
  let removed = false
  if (version >= 3 && out.includes("<dcp-system-reminder")) {
    out = out.replace(DCP_SYSTEM_REMINDER_BLOCK, "")
    removed = true
  }
  if (out.includes("<dcp-message-id")) {
    out = out.replace(DCP_MESSAGE_ID_TAG, "")
    removed = true
  }
  for (;;) {
    const trimmed = out.trimEnd()
    if (!trimmed.endsWith("@") && !trimmed.endsWith("]")) break
    const lineStart = trimmed.lastIndexOf("\n") + 1
    if (!DCP_COMPACT_REF_LINE.test(trimmed.slice(lineStart))) break
    out = trimmed.slice(0, lineStart)
    removed = true
  }
  if (version < 3 || !removed) return out
  // Removing a block leaves the blank line dcp put in front of it, and which
  // blocks a message carries changes from turn to turn, so the gap it leaves
  // behind has to be levelled too: one copy of the same message would
  // otherwise end in "\n\n" and the other in "\n\n\n\n". Bounded and linear,
  // unlike the leading `\s*` the patterns deliberately avoid. A message
  // carrying no dcp block at all is returned untouched, so a conversation that
  // never met dcp hashes the same under versions 2 and 3 and keeps its resume
  // record across the upgrade.
  return out.replace(/\n{3,}/g, "\n\n").trim()
}

/** Feed an attachment's bytes, or whatever stands for them, into a hash. */
function hashData(hash: ReturnType<typeof createHash>, data: unknown): void {
  if (typeof data === "string" || data instanceof Uint8Array) hash.update(data)
  else if (data instanceof URL) hash.update(data.href)
  else hash.update(stableJson(data))
}

/**
 * Feed one message's content into a hash. Only the parts that carry the
 * conversation are included: text, a tool call's name and input, a tool
 * result's name and output, and an attachment's media type and bytes. An image
 * is only counted here from version 4 on; what it is goes beside the digest.
 *
 * Ids are deliberately left out. opencode's fork re-keys every message and
 * part it copies, so a digest over ids would never match anything. Reasoning
 * is left out for the same class of reason: it is model-internal, it is not
 * what makes two conversations the same conversation, and a turn whose
 * reasoning differed also differs in the reply text that follows it. dcp's
 * message references are left out from version 2 on and its context-limit
 * reminder from version 3 on, for the reason `DIGEST_VERSION` gives.
 */
function hashPart(
  hash: ReturnType<typeof createHash>,
  part: unknown,
  version: number,
): void {
  const p = part as Record<string, unknown> | null
  const type = typeof p?.type === "string" ? p.type : "unknown"
  const content = (text: string) => (version >= 2 ? withoutDcpRefs(text, version) : text)
  switch (type) {
    case "text":
      hash.update("text\u0000")
      hash.update(content(String(p?.text ?? "")))
      break
    case "tool-call":
      hash.update("call\u0000")
      hash.update(String(p?.toolName ?? ""))
      hash.update("\u0000")
      hash.update(stableJson(p?.input))
      break
    case "tool-result":
      hash.update("result\u0000")
      hash.update(String(p?.toolName ?? ""))
      hash.update("\u0000")
      // dcp appends its reference to a tool's output, which reaches the
      // provider inside the result's `{ type, value }`.
      hash.update(
        stableJson(p?.output, version >= 2 ? (text) => withoutDcpRefs(text, version) : undefined),
      )
      break
    case "file":
    case "image": {
      // The bytes, not just the media type: two conversations that differ only
      // in an attached image must not fingerprint alike, or the fork would
      // answer from the parent's image (found at review, 2026-10-02).
      hash.update(type)
      hash.update("\u0000")
      hash.update(String(p?.mediaType ?? ""))
      hash.update("\u0000")
      hashData(hash, p?.data ?? p?.image)
      break
    }
    default:
      // Reasoning and anything a future AI SDK adds: counted as present, not
      // as content, so an unknown part can neither forge nor break a match.
      hash.update("other\u0000")
      hash.update(type)
      break
  }
  hash.update("\u001e")
}

/**
 * Key-order-independent JSON, so two equal inputs always hash the same.
 * `text`, when given, rewrites every string in it first.
 */
function stableJson(value: unknown, text?: (value: string) => string): string {
  const seen = new WeakSet<object>()
  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return text ? text(node) : node
    if (node === null || typeof node !== "object") return node
    if (seen.has(node as object)) return "[circular]"
    seen.add(node as object)
    if (Array.isArray(node)) return node.map(walk)
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(node as Record<string, unknown>).sort()) {
      out[key] = walk((node as Record<string, unknown>)[key])
    }
    return out
  }
  try {
    return JSON.stringify(walk(value)) ?? "null"
  } catch {
    return "[unserializable]"
  }
}

/**
 * A tool result with its images taken out, so it reads the same before a cut
 * (opencode 2 has moved the images to the message `carriesToolImages`
 * describes) and after it (a note among the content). Any other part, and a
 * result with no image, comes back as it is.
 */
function withoutResultImages(part: unknown): { part: unknown; images: string } {
  const p = part as { type?: unknown; output?: { type?: unknown; value?: unknown } } | null
  const value = p?.type === "tool-result" && p.output?.type === "content" ? p.output.value : undefined
  if (!Array.isArray(value) || !value.some(isImageSlot)) return { part, images: "" }
  const rest = value.filter((item) => !isImageSlot(item))
  const output =
    rest.length > 0
      ? { ...p?.output, value: rest }
      : { type: "text", value: TOOL_MEDIA_FOLLOWS_TEXT }
  return { part: { ...p, output }, images: value.filter(isImageSlot).map(imageSlot).join("") }
}

function messageDigest(
  msg: { role: string; content: unknown },
  version: number,
): { digest: string; images: string } {
  const hash = createHash("sha256")
  let images = ""
  hash.update(msg.role)
  hash.update("\u0000")
  if (typeof msg.content === "string") {
    hash.update("text\u0000")
    hash.update(version >= 2 ? withoutDcpRefs(msg.content, version) : msg.content)
    hash.update("\u001e")
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (version >= 4 && isImageSlot(part)) {
        images += imageSlot(part)
        hash.update("image\u0000\u001e")
        continue
      }
      const result = version >= 4 ? withoutResultImages(part) : { part, images: "" }
      images += result.images
      hashPart(hash, result.part, version)
    }
  }
  return { digest: hash.digest("hex").slice(0, 32), images }
}

/**
 * What an assistant message contributes to a chain built with
 * `assistantContent: false`: that a turn happened there, and nothing about
 * what was in it.
 */
const ASSISTANT_TURN_DIGEST = "assistant-turn"

export interface ConversationDigestOptions {
  /**
   * Whether an assistant message's content goes into its digest. Default true.
   *
   * `false` builds the SHAPE of a conversation instead: every user and tool
   * message by content, every assistant message by position alone. It exists
   * for one measured reason (h #g215). opencode hands a provider the stored
   * reasoning of an assistant message as a `reasoning` part when that message
   * was produced by the model this request is for, and FLATTENS it into an
   * ordinary leading `text` part otherwise, so the same stored reply reaches
   * the plugin in two different shapes depending on which model is being
   * asked. Measured on opencode 1.18.35: one thread, three turns, every
   * assistant message swapping between `reasoning + text` and `text + text`
   * as the request moved between `claude-haiku-4-5` and `claude-sonnet-4-5`.
   * A flattened reasoning part is indistinguishable from reply text by type,
   * so no content rule can see through it, and a strict chain can therefore
   * never match across a model change.
   *
   * It is deliberately NOT the default. The strict chain is what
   * `forkSessions` and `resumeAfterRestart` compare, and it is what catches a
   * conversation whose replies were regenerated under an unchanged prompt.
   * Only the model-or-effort sibling lookup takes the weaker one, because
   * without it that feature cannot exist at all.
   */
  assistantContent?: boolean
  /**
   * Which `DIGEST_VERSION` to build, default the current one. Only a lookup
   * against a record an older version wrote passes it, so that record is
   * still compared the way it was built (h #g258).
   */
  version?: number
}

/**
 * The shape chain (`assistantContent: false`) of a strict one, with no second
 * hashing pass: user and tool messages are digested the same way in both.
 */
export function shapeOfChain(entries: readonly ForkMessageDigest[]): ForkMessageDigest[] {
  return entries.map((entry) =>
    entry.role === "assistant" ? { role: entry.role, digest: ASSISTANT_TURN_DIGEST } : entry,
  )
}

/** The conversation messages of a prompt, reduced to a digest chain. */
export function conversationDigests(
  prompt: Prompt,
  opts?: ConversationDigestOptions,
): ForkMessageDigest[] {
  return indexedConversationDigests(prompt, opts).map(({ index: _, ...entry }) => entry)
}

/**
 * The same chain with the prompt index of the message each entry came from:
 * not every message is an entry, so a chain position is not a prompt position.
 */
export function indexedConversationDigests(
  prompt: Prompt,
  opts?: ConversationDigestOptions,
): Array<ForkMessageDigest & { index: number }> {
  const version = opts?.version ?? DIGEST_VERSION
  const byPosition = (role: string) => opts?.assistantContent === false && role === "assistant"
  const out: Array<ForkMessageDigest & { index: number }> = []
  const messages = prompt as Array<{ role: string; content: unknown }>
  for (let index = 0; index < messages.length; index++) {
    const msg = messages[index]
    if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "tool") continue
    const last = out[out.length - 1]
    if (version >= 4 && last && carriesToolImages(msg)) {
      if (!byPosition(last.role)) {
        last.images = (last.images ?? "") + messageDigest(msg, version).images
      }
      continue
    }
    if (byPosition(msg.role)) {
      out.push({ index, role: "assistant", digest: ASSISTANT_TURN_DIGEST })
      continue
    }
    const { digest, images } = messageDigest(msg, version)
    let held = images
    // One message carries the images of a whole run of tool results, while
    // each note goes into its own result, so a run's images sit on its last.
    if (msg.role === "tool" && last?.role === "tool" && last.images) {
      held = last.images + images
      delete last.images
    }
    out.push({ index, role: msg.role, digest, ...(held ? { images: held } : {}) })
  }
  return out
}

/**
 * The first `length` entries of a chain as one value: what a checkpoint and a
 * resume record keep instead of the entries. Compared with `sameChain`.
 */
export interface ChainDigest {
  /** How many entries it stands for. */
  length: number
  digest: string
  /** Every entry's `images`, in order. Absent without any. */
  images?: string
}

export function digestOfChain(
  entries: readonly ForkMessageDigest[],
  length = entries.length,
): ChainDigest {
  let text = ""
  let images = ""
  for (let i = 0; i < length; i++) {
    const entry = entries[i]
    text += `${entry.role}\u0000${entry.digest}\u0001`
    if (entry.images) images += entry.images
  }
  return {
    length,
    digest: createHash("sha256").update(text).digest("hex"),
    ...(images ? { images } : {}),
  }
}

export function sameChain(a: ChainDigest, b: ChainDigest): boolean {
  return a.length === b.length && a.digest === b.digest && sameImages(a.images, b.images)
}

/**
 * Remember what conversation this session key was last asked to continue.
 *
 * Only called when `forkSessions` is on, so a default install pays nothing for
 * a feature it is not using: no hashing, no map, no cap sweep.
 */
export function recordForkFingerprint(
  sessionKey: string,
  prompt: Prompt,
  cliPath: string,
): void {
  const entries = conversationDigests(prompt)
  if (entries.length === 0) return
  // Re-inserting moves the key to the back, so the cap sheds the conversation
  // that has been quiet longest (same rule as `capClaudeSessions`).
  fingerprints.delete(sessionKey)
  fingerprints.set(sessionKey, { entries, cliPath, seq: ++fingerprintSeq })
  while (fingerprints.size > MAX_FORK_FINGERPRINTS) {
    const oldest = fingerprints.keys().next()
    if (oldest.done) break
    fingerprints.delete(oldest.value)
  }
}

/** Drop what was remembered for a key whose Claude session is gone. */
export function forgetForkFingerprint(sessionKey: string): void {
  fingerprints.delete(sessionKey)
}

/** Test seam. */
export function _resetForkFingerprints(): void {
  fingerprints.clear()
  fingerprintSeq = 0
}

/**
 * The part of a session key that every sibling of one opencode conversation
 * shares: the key with its session-affinity segment blanked out.
 *
 * A fork may only resume a transcript recorded under the same cwd (the CLI
 * stores transcripts per encoded working directory, so an id from elsewhere
 * is simply not found), the same model, the same request scope and the same
 * context blob (provider, opencode agent, prompt cache TTL) plus the same
 * effort tail. All of those are already in the key, so comparing keys with
 * the affinity removed enforces every one of them at once.
 *
 * Returns `null` for a key that has no affinity segment to blank, which is
 * what a compaction key (`<cwd>::<model>::compaction::<affinity>`) looks like.
 * That is the gate keeping compaction out of this on both sides: it can never
 * be a fork parent and it can never be forked.
 */
export function forkSiblingSignature(sessionKey: string): string | null {
  const parts = sessionKey.split("::")
  if (parts.length < 5) return null
  if (parts[2] === "compaction") return null
  const blanked = [...parts]
  blanked[3] = "*"
  return blanked.join("::")
}

/**
 * A key's `context=` segment with every element past the provider and the
 * opencode agent taken out: the prompt cache TTL, `maxTurns=` and
 * `maxBudgetUsd=`, the blob's spawn settings. Any other segment, and a blob
 * this plugin did not write, comes back unchanged and so only matches itself.
 *
 * The one definition of "spawn setting" both `spawnIdentity` (which retires a
 * stale spawn in one process, h #g270) and `modelSiblingSignature` (which
 * finds it on disk after a restart, h #g275) read, so the two cannot drift.
 */
export function withoutSpawnSettings(segment: string): string {
  if (!segment.startsWith("context=")) return segment
  try {
    const context: unknown = JSON.parse(segment.slice("context=".length))
    if (Array.isArray(context)) return `context=${JSON.stringify(context.slice(0, 2))}`
  } catch {
    // Not a blob this plugin wrote, so it stays whole and only matches itself.
  }
  return segment
}

/**
 * The part of a session key shared by every variant of ONE opencode
 * conversation that differs only in which model, reasoning effort, spawn
 * setting or ACCOUNT answers it: the key with its model segment blanked, its
 * `effort=` tail dropped, its context blob cut to provider and agent
 * (`withoutSpawnSettings`), and (with `accountProviders` given) the provider
 * element of that blob blanked too.
 *
 * The opposite selection to `forkSiblingSignature`, and for the opposite
 * reason. A fork is a DIFFERENT opencode session continuing the same content,
 * so the affinity is what varies and the model must not. This is the SAME
 * opencode session continuing its own conversation after the operator moved
 * it to another model or another effort level, so request scope, session
 * affinity, provider and opencode agent all have to match (the cwd need not,
 * below) and the model and
 * effort are exactly what may differ. Both are spawn-time choices (`--model`,
 * `CLAUDE_CODE_EFFORT_LEVEL`) and the CLI applies either to a transcript it
 * resumes, measured on 2.1.288.
 *
 * The prompt cache TTL, `maxTurns` and `maxBudgetUsd` may differ for the same
 * reason (h #g275): each is an env var or a flag on the spawn, and
 * `spawnIdentity` already treats a key that differs only in them as the same
 * conversation inside one process (h #g270). After an opencode restart that
 * process is gone and the resume record is all that is left, so this has to
 * read them the same way or the first such change after a restart replays.
 * The agent stays: plan and build in one chat are two conversations on purpose.
 *
 * The ACCOUNT is the third thing that may differ, and for the same reason
 * (h #g226). An account is a `CLAUDE_CONFIG_DIR` behind its own opencode
 * provider, and the provider id is the first element of the context blob, so
 * picking a model under the other account's provider in the SAME opencode
 * session landed the conversation on a key nothing had answered and replayed
 * the whole thread as text, exactly as a model change did before (h #g215).
 * Unlike the model and the effort, the account is not a spawn flag the CLI
 * applies to a transcript it resumes: the transcript lives in the other
 * account's config dir, so the caller has to carry the file across
 * (`carryTranscriptToAccount`) before the `--resume` means anything. That is
 * the caller's job; this only says the two keys are the same conversation.
 *
 * `accountProviders` is `accountProviderMap(accounts)`, and it is EMPTY on a
 * single-account install, where this function is byte-identical to what it was.
 * Blanking is keyed on that map rather than on the shape of a provider id, so a
 * provider the operator named themselves is never mistaken for an account.
 *
 * The WORKING DIRECTORY is the fourth (h #g317). opencode 2 moves a session to
 * another directory (`session_move`, a worktree a lane created), the session's
 * own directory is the spawn's cwd and the key's first segment, so the next
 * turn landed on a key nothing had answered and replayed the thread, where a
 * guard hook could refuse it by size. Measured on 2.1.322, a cwd is no reason
 * for a new Claude conversation either: `--resume` from another directory
 * continues it, the model reports the new directory, and only the part of the
 * prompt after the environment block is written to the cache again. Like an
 * account it moves a FILE (the transcript lives under the old directory's
 * encoded name), so the caller carries it before resuming. The affinity is
 * what makes this one conversation, so the shared `default` affinity keeps its
 * directory: two `opencode run`s in two folders are not one conversation.
 *
 * The effort tail is dropped by name rather than by position, and nothing is
 * truncated, so a context blob that somehow contained `::` still compares
 * whole. `null` for a compaction key and for anything too short to be a real
 * session key, which keeps compaction out of this on both sides.
 */
export function modelSiblingSignature(
  sessionKey: string,
  accountProviders?: ReadonlyMap<string, string>,
): string | null {
  const parts = sessionKey.split("::")
  if (parts.length < 5) return null
  if (parts[2] === "compaction") return null
  const withoutEffort = parts[parts.length - 1].startsWith("effort=")
    ? parts.slice(0, -1)
    : parts
  if (withoutEffort.length < 5) return null
  const blanked = [...withoutEffort]
  if (blanked[3] !== "default") blanked[0] = "*"
  blanked[1] = "*"
  blanked[blanked.length - 1] = withoutSpawnSettings(blanked[blanked.length - 1])
  const signature = blanked.join("::")
  return accountProviders && accountProviders.size > 0
    ? blankAccountProvider(signature, accountProviders)
    : signature
}

/** The working directory a session key was built for: its first segment. */
export function sessionKeyCwd(sessionKey: string): string | undefined {
  const end = sessionKey.indexOf("::")
  return end > 0 ? sessionKey.slice(0, end) : undefined
}

/** Move what was remembered for one key onto another, for a key that is
 *  taking over its Claude conversation (`transferClaudeSession`). */
export function moveForkFingerprint(fromKey: string, toKey: string): void {
  const record = fingerprints.get(fromKey)
  if (!record) return
  fingerprints.delete(fromKey)
  fingerprints.delete(toKey)
  fingerprints.set(toKey, { ...record, seq: ++fingerprintSeq })
}

/**
 * Split a prompt into the history a fork would inherit and the trailing
 * segment this turn is about to send.
 *
 * The trailing segment is everything after the last assistant message, which
 * is exactly the span `getClaudeUserMessage` turns into the current message.
 * `forkable` is false when that span carries a tool result: those are the
 * middle of a tool round trip, where the parent's CLI process is parked inside
 * a proxy call and its transcript ends on an unanswered `tool_use`. Resuming
 * into that is not something this has measured, so it falls back to the replay.
 */
export function splitForkHistory(
  prompt: Prompt,
  opts?: ConversationDigestOptions,
): {
  history: ForkMessageDigest[]
  forkable: boolean
} {
  const messages = prompt as Array<{ role: string; content: unknown }>
  let lastAssistant = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistant = i
      break
    }
  }
  if (lastAssistant < 0) return { history: [], forkable: false }

  for (let i = lastAssistant + 1; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.role === "tool") return { history: [], forkable: false }
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content as Array<{ type?: string }>) {
      if (part?.type === "tool-result") return { history: [], forkable: false }
    }
  }

  return {
    history: conversationDigests(messages.slice(0, lastAssistant + 1) as Prompt, opts),
    forkable: true,
  }
}

export interface ForkParent {
  /** The session key whose Claude conversation this turn should fork. */
  parentKey: string
  /** The Claude session id to pass to `--resume`. */
  claudeSessionId: string
  /** How many messages of the recorded chain matched, for the log line. */
  matched: number
}

/**
 * Find the recorded conversation this turn's prompt is a fork of, or `null`.
 *
 * A candidate qualifies only when all of this holds:
 *
 *  - it is a sibling key (same cwd, model, scope, context blob and effort),
 *  - it was served by the same binary, because `--resume` cannot cross
 *    accounts,
 *  - the plugin still knows its Claude session id,
 *  - it is not busy: a live process, a proxied call in the air or an
 *    unanswered plan-mode question all mean the transcript this would resume
 *    is still being written,
 *  - its whole recorded chain is a prefix of this prompt's history, and
 *  - everything in this prompt's history past that prefix is assistant or
 *    tool content, which is the parent's own last reply. The parent's chain is
 *    what the plugin last SENT, so the reply the CLI produced for it is in the
 *    Claude transcript already and is the only thing allowed to be extra.
 *
 * A chain that is longer than this prompt's history means the parent has been
 * prompted since the fork was taken, and a chain that diverges means the fork
 * was cut mid-conversation. Both fall through to the replay, which is correct:
 * the point of this is a conversation the model sees identically either way.
 */
export function findForkParent(opts: {
  sessionKey: string
  prompt: Prompt
  cliPath: string
  /** `getClaudeSessionId`, injected so this module stays free of the manager. */
  lookupClaudeSessionId: (key: string) => string | undefined
  /** True while a key's transcript may still be written to. */
  isBusy: (key: string) => boolean
}): ForkParent | null {
  const signature = forkSiblingSignature(opts.sessionKey)
  if (!signature) return null

  const { history, forkable } = splitForkHistory(opts.prompt)
  if (!forkable || history.length === 0) return null

  let best: ForkParent | null = null
  let bestLength = 0
  let bestSeq = -1

  for (const [key, fingerprint] of fingerprints) {
    if (key === opts.sessionKey) continue
    if (fingerprint.cliPath !== opts.cliPath) continue
    if (forkSiblingSignature(key) !== signature) continue
    const recorded = fingerprint.entries
    if (recorded.length === 0 || recorded.length > history.length) continue
    if (!isPrefix(recorded, history)) continue
    if (!tailIsReplyOnly(history, recorded.length)) continue
    const claudeSessionId = opts.lookupClaudeSessionId(key)
    if (!claudeSessionId) continue
    if (opts.isBusy(key)) continue
    if (
      recorded.length > bestLength ||
      (recorded.length === bestLength && fingerprint.seq > bestSeq)
    ) {
      best = { parentKey: key, claudeSessionId, matched: recorded.length }
      bestLength = recorded.length
      bestSeq = fingerprint.seq
    }
  }

  if (best) {
    log.info("found a fork parent for this conversation", {
      sessionKey: opts.sessionKey,
      parentKey: best.parentKey,
      matchedMessages: best.matched,
      historyMessages: history.length,
    })
  }
  return best
}

/**
 * True when `prompt` continues exactly the conversation `recorded` describes:
 * the same messages in the same order, then nothing but Claude's own reply,
 * and no tool round trip open in the trailing segment. The same test
 * `findForkParent` applies to a sibling, used for one key's own past.
 */
export function continuesRecordedConversation(
  recorded: ChainDigest,
  prompt: Prompt,
  opts?: ConversationDigestOptions,
): boolean {
  const { history, forkable } = splitForkHistory(prompt, opts)
  if (!forkable || recorded.length === 0 || recorded.length > history.length) return false
  return (
    sameChain(recorded, digestOfChain(history, recorded.length)) &&
    tailIsReplyOnly(history, recorded.length)
  )
}

function isPrefix(
  recorded: ForkMessageDigest[],
  history: ForkMessageDigest[],
): boolean {
  for (let i = 0; i < recorded.length; i++) {
    if (!sameMessage(recorded[i], history[i])) return false
  }
  return true
}

function tailIsReplyOnly(history: ForkMessageDigest[], from: number): boolean {
  for (let i = from; i < history.length; i++) {
    if (history[i].role === "user") return false
  }
  return true
}
