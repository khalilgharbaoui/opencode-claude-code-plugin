import { lstat, open, readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

import { claudeCommandFor, shellQuote } from "./account-failover.js"
import { encodeCwd } from "./claude-session-bun.js"
import { PROMPT_SNAPSHOT_FLAG } from "./cli-version.js"
import { withoutTrailingDcpMessageRefs } from "./dcp-message-refs.js"

/**
 * `/claude-code-terminal`: moving a conversation between a terminal `claude`
 * and opencode, in both directions (h #g356).
 *
 *  - no argument lists this folder's conversations that were started in a
 *    terminal or an editor, newest first,
 *  - an id binds the current, still empty opencode session to one of them: its
 *    next message spawns `--resume <id> --fork-session`, so opencode works on a
 *    copy and the terminal's own transcript stays byte-identical,
 *  - `handoff` prints the command that continues this conversation in a
 *    terminal.
 *
 * Answered by the plugin with no model call, like `/claude-code-doctor`.
 *
 * The binding has no store of its own. The operator's command and the plugin's
 * note about it are both in the opencode conversation, so every later turn
 * reads the binding back from its own prompt (`boundTerminalConversation` in
 * `src/message-builder.ts`), which survives a restart and a rebuilt plugin
 * without anything to write, migrate or clean up.
 *
 * What tells a terminal conversation from one this plugin ran, measured on
 * Claude Code 2.1.356: every row carries `entrypoint`, `cli` from the terminal
 * UI and `sdk-cli` from any `claude -p`, the plugin's headless spawns included.
 * The plugin's interactive transport also writes `cli`, and so does the head of
 * a fork made of a terminal conversation, which is why the ids the plugin knows
 * are passed in and left out, and why the newest row is read too.
 *
 * Nothing read out of a transcript may leave this module except in the text the
 * operator asked for: no log line here or in a caller carries any of it.
 */

/**
 * No space, for the doctor's reason: opencode takes everything after the first
 * one as the argument.
 */
export const TERMINAL_COMMAND = "claude-code-terminal"

export const TERMINAL_COMMAND_DESCRIPTION =
  "List this folder's terminal Claude Code conversations. Add an id to continue one in this new session, or `handoff` to continue this conversation in a terminal"

/** Leading marker of every text this command writes, so a replay strips it. */
export const TERMINAL_MARKER = "▌ **terminal conversation:**"


export const HANDOFF_ARGUMENT = "handoff"

/** Conversations listed at most. */
export const TERMINAL_LIST_LIMIT = 10
/** Transcripts opened at most for one listing, newest first. */
export const MAX_TRANSCRIPTS_READ = 200
/** The first read of a transcript, and the longer one when that was not enough. */
const HEAD_BYTES = 16 * 1024
const LONG_HEAD_BYTES = 256 * 1024
const TAIL_BYTES = 64 * 1024
const FIRST_LINE_CHARS = 80

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const ID_PREFIX = /^[0-9a-f][0-9a-f-]{3,35}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g

/** The command's one argument, or null when this is not the command. */
export function parseTerminalCommandContent(content: unknown): { argument: string } | null {
  let text: string
  if (typeof content === "string") {
    text = content
  } else if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return null
      parts.push(part.text)
    }
    text = parts.join("\n")
  } else {
    return null
  }
  const typed = withoutTrailingDcpMessageRefs(text.replace(SYSTEM_REMINDER_BLOCK, "").trim()).trim()
  const match = new RegExp(`^/${TERMINAL_COMMAND}(?:\\s+([\\s\\S]*))?$`).exec(typed)
  return match ? { argument: (match[1] ?? "").trim().toLowerCase() } : null
}

/** Only the newest user message, so an old command is never answered again. */
export function parseTerminalCommand(
  prompt: readonly { role: string; content: unknown }[],
): { argument: string } | null {
  const latest = prompt.at(-1)
  return latest?.role === "user" ? parseTerminalCommandContent(latest.content) : null
}

/** One account whose transcripts this conversation may see. */
export interface TerminalAccount {
  account: string
  configDir: string
}

export interface TerminalConversation {
  claudeSessionId: string
  account: string
  configDir: string
  file: string
  size: number
  /** When the transcript was last written. */
  updatedAt: number
  /** The operator's first message, one clipped line. */
  firstLine: string
}

interface TranscriptFile extends Omit<TerminalConversation, "firstLine"> {}

/**
 * Every transcript of this folder under the given accounts, newest first. A
 * conversation carried between accounts is one conversation: the longest copy
 * is the live one, as `carryTranscriptToAccount` decides it. Plain files only.
 */
async function transcriptFiles(
  cwd: string,
  accounts: readonly TerminalAccount[],
): Promise<TranscriptFile[]> {
  const byId = new Map<string, TranscriptFile>()
  for (const { account, configDir } of accounts) {
    const dir = join(configDir, "projects", encodeCwd(cwd))
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue
      const claudeSessionId = name.slice(0, -".jsonl".length)
      if (!UUID.test(claudeSessionId)) continue
      const file = join(dir, name)
      try {
        const stat = await lstat(file)
        if (!stat.isFile()) continue
        const known = byId.get(claudeSessionId)
        if (known && known.size >= stat.size) continue
        byId.set(claudeSessionId, {
          claudeSessionId,
          account,
          configDir,
          file,
          size: stat.size,
          updatedAt: stat.mtimeMs,
        })
      } catch {
        // Gone between the listing and the stat.
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

async function readSlice(file: string, position: number, length: number): Promise<Buffer> {
  const handle = await open(file, "r")
  try {
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, position)
    return buffer.subarray(0, bytesRead)
  } finally {
    await handle.close()
  }
}

function* rows(text: string): Generator<Record<string, unknown>> {
  for (const line of text.split("\n")) {
    if (!line.startsWith("{")) continue
    try {
      const row: unknown = JSON.parse(line)
      if (isRecord(row)) yield row
    } catch {
      // The slice cut this row, or it is being written right now.
    }
  }
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n")
}

/** One line of the operator's own text, safe inside a markdown table cell. */
export function clipFirstLine(text: string): string {
  const line =
    text
      .split(/\r?\n/)
      // eslint-disable-next-line no-control-regex
      .map((part) => part.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim())
      .find(Boolean) ?? ""
  const points = [...line]
  const clipped = points.length > FIRST_LINE_CHARS ? `${points.slice(0, FIRST_LINE_CHARS - 1).join("")}…` : line
  return clipped.replace(/\\/g, "\\\\").replace(/[`|<>*_[\]]/g, "\\$&")
}

interface TranscriptHead {
  entrypoint?: string
  firstLine?: string
}

/**
 * Who started a conversation and with what. A row the terminal wrote for one
 * of its own commands (`/model`, a `!command`) is not the operator's first
 * message, unless nothing else is there.
 */
function headFrom(text: string): TranscriptHead {
  const head: TranscriptHead = {}
  let command: string | undefined
  for (const row of rows(text)) {
    if (head.entrypoint === undefined && typeof row.entrypoint === "string") head.entrypoint = row.entrypoint
    if (row.type !== "user" || row.isMeta === true || row.isSidechain === true) continue
    const content = messageText(isRecord(row.message) ? row.message.content : undefined)
    const name = /<command-name>\s*([^<\s]+)/.exec(content)
    if (name) {
      command ??= name[1]
      continue
    }
    if (/^\s*<(?:local-command|bash-)/.test(content)) continue
    const line = clipFirstLine(content)
    if (!line) continue
    head.firstLine = line
    return head
  }
  if (command) head.firstLine = clipFirstLine(command)
  return head
}

async function readHead(file: TranscriptFile, stopAtSdk: boolean): Promise<TranscriptHead> {
  let head: TranscriptHead = {}
  for (const bytes of [HEAD_BYTES, LONG_HEAD_BYTES]) {
    head = headFrom((await readSlice(file.file, 0, Math.min(bytes, file.size))).toString("utf8"))
    if (head.entrypoint !== undefined && head.firstLine !== undefined) return head
    if (stopAtSdk && isProgramEntrypoint(head.entrypoint)) return head
    if (file.size <= bytes) return head
  }
  return head
}

/** `sdk-cli`, `sdk-ts`, `sdk-py`: a program ran it, not a person at a prompt. */
function isProgramEntrypoint(entrypoint: string | undefined): boolean {
  return entrypoint?.startsWith("sdk-") === true
}

async function lastEntrypoint(file: TranscriptFile): Promise<string | undefined> {
  const from = Math.max(0, file.size - TAIL_BYTES)
  let last: string | undefined
  for (const row of rows((await readSlice(file.file, from, file.size - from)).toString("utf8"))) {
    if (typeof row.entrypoint === "string") last = row.entrypoint
  }
  return last
}

/**
 * This folder's conversations that a person started, and last used, outside
 * this plugin. A directory listing, then the head of each candidate and one
 * short read of its end, never a whole file: some are tens of megabytes.
 */
export async function listTerminalConversations(opts: {
  cwd: string
  accounts: readonly TerminalAccount[]
  /** Claude sessions this plugin runs or ran, which are opencode's own. */
  known: ReadonlySet<string>
}): Promise<TerminalConversation[]> {
  const listed: TerminalConversation[] = []
  let opened = 0
  for (const file of await transcriptFiles(opts.cwd, opts.accounts)) {
    if (opts.known.has(file.claudeSessionId)) continue
    if (listed.length >= TERMINAL_LIST_LIMIT || opened >= MAX_TRANSCRIPTS_READ) break
    opened++
    try {
      const head = await readHead(file, true)
      if (!head.entrypoint || isProgramEntrypoint(head.entrypoint) || !head.firstLine) continue
      if (isProgramEntrypoint(await lastEntrypoint(file))) continue
      listed.push({ ...file, firstLine: head.firstLine })
    } catch {
      // Unreadable is not listed.
    }
  }
  return listed
}

export type FindTerminalConversation =
  | { kind: "found"; conversation: TerminalConversation }
  | { kind: "not-an-id" }
  | { kind: "not-found" }
  | { kind: "ambiguous"; matches: number }
  | { kind: "opencode-has-it" }
  | { kind: "empty" }

/**
 * The one conversation an id, or its first characters, names. Anything a
 * person could not have meant by it is refused rather than guessed. A
 * conversation from `claude -p` is found here though it is never listed: an id
 * typed by hand is a choice.
 */
export async function findTerminalConversation(opts: {
  id: string
  cwd: string
  accounts: readonly TerminalAccount[]
  known: ReadonlySet<string>
}): Promise<FindTerminalConversation> {
  if (!ID_PREFIX.test(opts.id)) return { kind: "not-an-id" }
  const matches = (await transcriptFiles(opts.cwd, opts.accounts)).filter((file) =>
    file.claudeSessionId.startsWith(opts.id),
  )
  if (matches.length === 0) return { kind: "not-found" }
  if (matches.length > 1) return { kind: "ambiguous", matches: matches.length }
  const [file] = matches
  if (opts.known.has(file.claudeSessionId)) return { kind: "opencode-has-it" }
  try {
    const { firstLine } = await readHead(file, false)
    return firstLine ? { kind: "found", conversation: { ...file, firstLine } } : { kind: "empty" }
  } catch {
    return { kind: "not-found" }
  }
}

/**
 * What a conversation had cost when its `claude` last exited, off its newest
 * `cost-state` row. A fork's first total carries it (measured on 2.1.356:
 * $0.00403 before, $0.00798 after a first turn of $0.00395), so without it the
 * terminal's spend would count as this opencode conversation's. Read from the
 * end, a chunk at a time; undefined when there is none.
 */
export async function recordedCostUsd(file: string): Promise<number | undefined> {
  const needle = Buffer.from('"type":"cost-state"')
  const chunk = 1024 * 1024
  try {
    const { size } = await lstat(file)
    for (let end = size; end > 0; end -= chunk) {
      // Overlaps the chunk after it, so a row on the seam is still whole.
      const from = Math.max(0, end - chunk)
      const slice = await readSlice(file, from, Math.min(size, end + TAIL_BYTES) - from)
      const at = slice.lastIndexOf(needle)
      if (at < 0) continue
      const start = slice.lastIndexOf(0x0a, at) + 1
      const stop = slice.indexOf(0x0a, at)
      const [row] = rows(slice.subarray(start, stop < 0 ? undefined : stop).toString("utf8"))
      // Cut by the lower edge of this slice: the next one has it whole.
      if (!row) continue
      const total = row.totalCostUSD
      return typeof total === "number" && Number.isFinite(total) && total > 0 ? total : undefined
    }
  } catch {
    // No baseline is the honest answer.
  }
  return undefined
}

// ---------------------------------------------------------------------------
// What a bound session's later turns need to know
// ---------------------------------------------------------------------------

const REMEMBERED = 256

function remember(set: Set<string>, value: string): void {
  set.delete(value)
  set.add(value)
  while (set.size > REMEMBERED) set.delete(set.values().next().value as string)
}

/**
 * opencode sessions bound to a terminal conversation. Every turn's prompt says
 * so too, until opencode compacts it away while the Claude session lives on.
 */
const boundSessions = new Set<string>()
/** Terminal conversations a fork started from, for the fork's cost baseline. */
const forkedConversations = new Set<string>()

export function noteTerminalBinding(opencodeSessionID: string): void {
  remember(boundSessions, opencodeSessionID)
}

export function hasTerminalBinding(opencodeSessionID: string): boolean {
  return boundSessions.has(opencodeSessionID)
}

export function noteTerminalFork(claudeSessionId: string): void {
  remember(forkedConversations, claudeSessionId)
}

export function isTerminalForkSource(claudeSessionId: string | undefined): boolean {
  return claudeSessionId !== undefined && forkedConversations.has(claudeSessionId)
}

export function _resetTerminalSessionsForTests(): void {
  boundSessions.clear()
  forkedConversations.clear()
}
// ---------------------------------------------------------------------------
// The texts
// ---------------------------------------------------------------------------

export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 1) return "just now"
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`
}

function shortPath(path: string, home = homedir()): string {
  return path === home || path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)
    ? `~${path.slice(home.length)}`
    : path
}

const NEW_SESSION_HINT = `This session already has a conversation, so start a new one (\`/new\`) and send it there.`

export function formatTerminalList(opts: {
  cwd: string
  conversations: readonly TerminalConversation[]
  showAccount: boolean
  hasConversation: boolean
  now: number
}): string {
  const { conversations, showAccount } = opts
  const handoff = opts.hasConversation
    ? [``, `To continue THIS conversation in a terminal, send \`/${TERMINAL_COMMAND} ${HANDOFF_ARGUMENT}\`.`]
    : []
  const where = `\`${shortPath(opts.cwd)}\``
  if (conversations.length === 0) {
    return [
      `${TERMINAL_MARKER} no Claude Code conversation was started in a terminal in ${where}. Only this exact folder is searched. One from \`claude -p\` is not listed, but \`/${TERMINAL_COMMAND} <id>\` still takes its id.`,
      ...handoff,
    ].join("\n")
  }
  return [
    `${TERMINAL_MARKER} Claude Code conversations started in a terminal in ${where}, newest first.`,
    ``,
    `| id | last used |${showAccount ? " account |" : ""} first message |`,
    `| --- | --- |${showAccount ? " --- |" : ""} --- |`,
    ...conversations.map(
      (c) =>
        `| \`${c.claudeSessionId.slice(0, 8)}\` | ${formatAge(opts.now - c.updatedAt)} |${showAccount ? ` ${c.account} |` : ""} ${c.firstLine} |`,
    ),
    ``,
    `To continue one here, send \`/${TERMINAL_COMMAND} <id>\`. opencode works on a copy, and the one in the terminal is left as it is.${opts.hasConversation ? ` ${NEW_SESSION_HINT}` : ""}`,
    ...handoff,
  ].join("\n")
}

/** What `boundConversationId` reads back, so the two must change together. */
export function formatTerminalBound(conversation: TerminalConversation, showAccount: boolean, now: number): string {
  return [
    `${TERMINAL_MARKER} continuing \`${conversation.claudeSessionId}\` in this session.`,
    ``,
    `It began with "${conversation.firstLine}" and was last used ${formatAge(now - conversation.updatedAt)}${showAccount ? `, on the ${conversation.account} account` : ""}.`,
    ``,
    `Your next message goes to a copy of it, with this session's model, agent and tools. Claude knows the earlier messages; opencode does not show them. The one in the terminal is left as it is and will not see what happens here.`,
  ].join("\n")
}

const BOUND = /^▌ \*\*terminal conversation:\*\* continuing `([0-9a-f-]{36})` in this session\./

/** The conversation a binding note names, from one assistant message. */
export function boundConversationId(content: unknown): string | null {
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content.map((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text : ""))
        : []
  for (const text of texts) {
    const id = BOUND.exec(text.trimStart())?.[1]
    if (id && UUID.test(id)) return id
  }
  return null
}

function refusal(found: Exclude<FindTerminalConversation, { kind: "found" }>, id: string): string {
  const list = `Send \`/${TERMINAL_COMMAND}\` to list them.`
  switch (found.kind) {
    case "not-an-id":
      return `that is not a conversation id. ${list}`
    case "not-found":
      return `no conversation \`${id}\` in this folder, on an account this session may read. ${list}`
    case "ambiguous":
      return `\`${id}\` matches ${found.matches} conversations. Send more of the id.`
    case "opencode-has-it":
      return `\`${id}\` already belongs to an opencode session. Open that session to continue it.`
    case "empty":
      return `\`${id}\` holds no message yet, so there is nothing to continue.`
  }
}

/** Said ahead of a reply that had to start without the bound conversation. */
export function formatTerminalLost(claudeSessionId: string): string {
  return `${TERMINAL_MARKER} \`${claudeSessionId}\` could not be continued, so this reply starts without it: it is no longer in this folder on an account this session may read.\n\n`
}

export interface TerminalHandoff {
  claudeSessionId: string
  cwd: string
  /** Absolute config dir its transcript is under. */
  configDir: string
  /** The installed CLI knows `PROMPT_SNAPSHOT_FLAG`. */
  promptSnapshotFlag: boolean
}

/**
 * The command that continues a conversation in a terminal. `CLAUDE_CONFIG_DIR`
 * only for a configured account: set even to the default directory, Claude
 * Code reports itself logged out (h #g196). The snapshot flag, because the
 * conversation would otherwise go on under opencode's instructions, which name
 * tools a terminal does not have; the next opencode turn gets them back.
 */
export function handoffCommand(
  handoff: TerminalHandoff,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  const configDir = resolve(handoff.configDir) === resolve(join(home, ".claude")) ? undefined : handoff.configDir
  const claude = `claude --resume ${handoff.claudeSessionId}${handoff.promptSnapshotFlag ? ` ${PROMPT_SNAPSHOT_FLAG} off` : ""}`
  const separator = platform === "win32" ? "; " : " && "
  return `cd ${shellQuote(handoff.cwd, home, platform)}${separator}${claudeCommandFor(claude, configDir, home, platform)}`
}

export function formatTerminalHandoff(
  handoff: TerminalHandoff,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  return [
    `${TERMINAL_MARKER} to continue this conversation in a terminal, run${platform === "win32" ? " in PowerShell" : ""}:`,
    ``,
    "```" + (platform === "win32" ? "powershell" : "sh"),
    handoffCommand(handoff, home, platform),
    "```",
    ``,
    `It is the same conversation. Exit it there before you send the next message here, and Claude knows what you did in the terminal. To keep the two apart, add \`--fork-session\`.`,
  ].join("\n")
}

export type HandoffLookup =
  | { kind: "ready"; handoff: TerminalHandoff }
  | { kind: "busy" }
  | { kind: "none" }

/** The whole command. Never throws; every refusal is a sentence. */
export async function answerTerminalCommand(opts: {
  argument: string
  cwd: string
  /** Accounts this conversation may read, the provider's own first. */
  accounts: readonly TerminalAccount[]
  known: ReadonlySet<string>
  /** opencode named the session, so a later turn can be told apart. */
  hasSession: boolean
  hasConversation: boolean
  handoff: () => Promise<HandoffLookup>
  now?: number
}): Promise<{ text: string; bound?: string }> {
  const now = opts.now ?? Date.now()
  const showAccount = opts.accounts.length > 1
  if (opts.argument === HANDOFF_ARGUMENT) {
    const found = await opts.handoff()
    if (found.kind === "ready") return { text: formatTerminalHandoff(found.handoff) }
    return {
      text: `${TERMINAL_MARKER} ${
        found.kind === "busy"
          ? "Claude is still working on this conversation. Send this again when it is done."
          : "Claude has not answered in this session yet, so there is nothing to continue in a terminal."
      }`,
    }
  }
  if (!opts.argument) {
    const conversations = await listTerminalConversations(opts)
    return {
      text: formatTerminalList({
        cwd: opts.cwd,
        conversations,
        showAccount,
        hasConversation: opts.hasConversation,
        now,
      }),
    }
  }
  if (opts.hasConversation) return { text: `${TERMINAL_MARKER} not continued here. ${NEW_SESSION_HINT}` }
  if (!opts.hasSession) {
    return { text: `${TERMINAL_MARKER} opencode did not say which session this is, so nothing was continued.` }
  }
  const found = await findTerminalConversation({ ...opts, id: opts.argument })
  if (found.kind !== "found") {
    // The argument is the operator's own text, quoted back only as an id.
    return { text: `${TERMINAL_MARKER} ${refusal(found, opts.argument)}` }
  }
  return {
    text: formatTerminalBound(found.conversation, showAccount, now),
    bound: found.conversation.claudeSessionId,
  }
}
