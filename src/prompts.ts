/**
 * The text this plugin appends to Claude's system prompt, and the helpers
 * that assemble it.
 *
 * Split out of `claude-code-language-model.ts` verbatim: every constant and
 * function here behaves exactly as it did there, and the language model
 * re-exports the public ones so existing importers are unchanged.
 */
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import { basename, dirname, isAbsolute, join } from "node:path"
import { log } from "./logger.js"
import { pluginTmpDir } from "./tmp.js"
import { withBackgroundResultReports, type BackgroundReportForm } from "./proxy-mcp.js"

function readPromptFileIfPresent(path: string): string | undefined {
  try {
    const content = readFileSync(path, "utf8").trim()
    return content || undefined
  } catch {
    return undefined
  }
}

function nearestWorkspaceAgentsPrompt(cwd: string): string | undefined {
  let dir = cwd
  while (true) {
    const content = readPromptFileIfPresent(join(dir, "AGENTS.md"))
    if (content) return content
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

const AGENTS_MAINTENANCE_HINT = `## Keeping AGENTS.md up to date

When you complete a task, phase, or to-do item that is listed in AGENTS.md, update the file
immediately after the work is done — mark it ✅, check it off, or remove it. Do this inside
the same turn so the next session does not repeat work that is already finished.`

const MULTI_STEP_TASK_HINT = `## Continuing through multi-step tasks

opencode requires the user to press "continue" after each turn ends. When a
task has multiple steps, do them all in one turn — chain tool calls rather
than pausing for user confirmation between subtasks. End the turn only
when the task is done, you need clarification on intent, or you hit a real
blocker. The user can interrupt or abort at any time; turn endings should
mark meaningful checkpoints, not every completed substep.`

/**
 * Appended to the system prompt whenever the `task` proxy tool is
 * enabled. Live sessions (2026-07-04) showed models resolving opencode's
 * "call the task tool with subagent: X" mention hint to Claude Code's
 * native TaskCreate: haiku created a todo and narrated a dispatch that
 * never happened; sonnet probed TaskCreate's schema before recovering.
 * The proxy tool can also be deferred behind ToolSearch, in which case
 * "the task tool" is invisible while TaskCreate is not. Name the exact
 * tool, the recovery path, and the failure mode.
 */
export const SUBAGENT_DISPATCH_HINT = `## opencode subagents

Subagent dispatch in this environment goes through exactly two tools: \`mcp__opencode_proxy__task\` for one subagent and \`mcp__opencode_proxy__task_batch\` for two or more at once.

- Two or more independent subagents in one response: make ONE \`mcp__opencode_proxy__task_batch\` call with a \`tasks\` array (each item is a normal task input). Claude Code runs MCP calls one at a time, so several \`mcp__opencode_proxy__task\` calls in the same response run serially; \`task_batch\` runs them concurrently in opencode and returns every result together, labelled in order.
- When the user mentions \`@<agent>\` or an instruction says "call the task tool with subagent: <name>", call \`mcp__opencode_proxy__task\` with \`subagent_type: "<name>"\`.
- If that tool is not in your visible tool list it is deferred — load it with ToolSearch (\`select:mcp__opencode_proxy__task\`), then call it.
- Claude Code's built-in TaskCreate/TaskUpdate/TaskList manage a local todo list. They cannot dispatch subagents; creating a task there runs nothing. Never report a subagent as dispatched unless \`mcp__opencode_proxy__task\` returned its result.
- Do not verify a subagent's existence by searching config files — the tool's description lists the available agent types, and invalid types fail fast with a clear error.`

/**
 * Appended to the system prompt only on a host that actually runs background
 * subagents (`liveTaskSupportsBackground`). Same reasoning as
 * `SUBAGENT_DISPATCH_HINT`: the tool description alone loses to Claude Code's
 * own habits. Two failure modes this addresses, both of them things models do
 * with an async dispatch they were not told the shape of: ending the turn
 * while insisting the operator "let it run" (the notification is automatic, so
 * ending the turn is correct and needs no ceremony), and polling the status
 * tool in a loop, which spends a Claude turn per check and learns nothing a
 * healthy task would not have delivered on its own. Each of the three hints
 * also says how to steer a running subagent with `task` and its id, because
 * a model that does not know it cancels and starts over, losing the child's
 * context, and the three hosts deliver it differently (h #g355).
 */
export const BACKGROUND_SUBAGENT_HINT = `## Background subagents

This opencode host runs background subagents, so \`mcp__opencode_proxy__task\` takes \`background: true\`.

- A background dispatch returns at once with \`<task id="ses_..." state="running">\` instead of the subagent's answer. That is success, not a truncated result.
- After starting one, keep working on something that does not overlap it, then end your turn normally. When the subagent finishes, opencode delivers its result into this conversation as a new message on its own. Do not sleep, poll, or ask the operator to wait.
- The \`id\` in that envelope is the task_id. \`mcp__opencode_proxy__task_status\` reads a result back if the automatic delivery did not arrive (an interrupted or errored turn); \`mcp__opencode_proxy__task_cancel\` stops a background subagent you no longer want. Neither is a progress poll.
- To give a background subagent more instructions, call \`mcp__opencode_proxy__task\` again with its task_id, the same subagent_type and the new prompt. On this host that message is queued: the subagent reads it only after finishing its current work, and its one completion message then carries only its last reply, so ask it to repeat anything from the first task you still need. To stop work that has gone wrong, cancel it with \`mcp__opencode_proxy__task_cancel\`, then call \`mcp__opencode_proxy__task\` with the same task_id and corrected instructions, which keeps its context.
- A background dispatch's result may end with \`Background subagents running now: N\`. That number is for information, so you can avoid starting more than the work needs; it is never a reason to poll, sleep or wait.
- Foreground is still the default and still the right choice when you need the answer before you can continue. Use background only for work that genuinely runs alongside yours.`

/**
 * The same hint for opencode 2, where neither envelope is the one above.
 * Measured on 2.0.22 (h #g230): a background dispatch answers in prose,
 * `The subagent is working in the background (sessionID: ses_...)`, and the
 * completion arrives as `<subagent sessionID="..." state="completed">`. There
 * is no `<task id=...>` anywhere in that host, so the V1 text sent a V2 model
 * looking for an envelope it never receives and left it with no task_id for
 * either recovery tool: exactly the hazard `TASK_BACKGROUND_NOTE_V2` exists to
 * stop, in the one place that had not been given a V2 twin.
 */
export const BACKGROUND_SUBAGENT_HINT_V2 = `## Background subagents

This opencode host runs background subagents, so \`mcp__opencode_proxy__task\` takes \`background: true\`.

- A background dispatch returns at once with \`The subagent is working in the background (sessionID: ses_...)\` instead of the subagent's answer. That is success, not a truncated result.
- After starting one, keep working on something that does not overlap it, then end your turn normally. When the subagent finishes, opencode delivers its result into this conversation on its own, as a \`<subagent sessionID="..." state="completed">\` message. Do not sleep, poll, or ask the operator to wait.
- That \`sessionID\` is the task_id. \`mcp__opencode_proxy__task_status\` reads a result back if the automatic delivery did not arrive (an interrupted or errored turn); \`mcp__opencode_proxy__task_cancel\` stops a background subagent you no longer want. Neither is a progress poll.
- To redirect a background subagent that is still running rather than cancel it, call \`mcp__opencode_proxy__task\` again with \`background: true\`, its sessionID as task_id, the same subagent_type and the new instructions as the prompt. It reads them at its next step without stopping, and its result arrives as usual. Without \`background: true\` that call waits for the subagent to finish.
- A background dispatch's result may end with \`Background subagents running now: N\`. That number is for information, so you can avoid starting more than the work needs; it is never a reason to poll, sleep or wait.
- Foreground is still the default and still the right choice when you need the answer before you can continue. Use background only for work that genuinely runs alongside yours.`

/**
 * The hint for opencode 2.3.0 and later (h #g321), where every subagent runs in
 * the background and there is no `background` to set. Read out of
 * `@opencode/core` 2.3.0: each dispatch answers in the same prose as 2.0, the
 * parent gets a `<subagent>` message each time the child goes idle (with
 * `state="running"` while the child's own background work goes on), and a
 * call naming a child's sessionID sends it a follow-up. "Foreground is still
 * the default" would be false here, and a model that believes it waits for an
 * answer the call will never carry.
 */
export const BACKGROUND_SUBAGENT_HINT_ALWAYS = `## Background subagents

On this opencode host every subagent runs in the background: \`mcp__opencode_proxy__task\` and \`mcp__opencode_proxy__task_batch\` return at once and never carry the subagent's answer. There is no foreground dispatch and no \`background\` field to set.

- A dispatch answers \`The subagent is working in the background (sessionID: ses_...)\`. That is success, not a truncated result.
- After starting one, keep working on something that does not overlap it, then end your turn normally. Each time the subagent goes idle, opencode delivers a \`<subagent sessionID="..." state="...">\` message into this conversation on its own; \`state="running"\` means it stopped with background work of its own still going and will report again. Do not sleep, poll, or ask the operator to wait.
- When you need a subagent's answer before you can continue, dispatch it, end your turn, and carry on when its \`<subagent>\` message arrives.
- That \`sessionID\` is the task_id. Pass it as \`task_id\`, with the same subagent_type, to send the same subagent a follow-up: one that is still running reads it at its next step without stopping, so redirect a subagent that way rather than cancelling it and starting over. \`mcp__opencode_proxy__task_status\` reads a result back if the automatic delivery did not arrive (an interrupted or errored turn); \`mcp__opencode_proxy__task_cancel\` stops a subagent you no longer want. Neither is a progress poll.
- A dispatch's result may end with \`Background subagents running now: N\`. That number is for information, so you can avoid starting more than the work needs; it is never a reason to poll, sleep or wait.`

/**
 * `BACKGROUND_SUBAGENT_HINT_ALWAYS` for opencode 2.4.0 and later (h #g327),
 * which reports a subagent going idle as `<background-result kind="subagent"
 * sessionID="..." state="...">`; everything else it says is unchanged.
 */
export const BACKGROUND_SUBAGENT_HINT_BACKGROUND_RESULT = withBackgroundResultReports(BACKGROUND_SUBAGENT_HINT_ALWAYS)

/**
 * The hint describing this host's own envelopes, picked like the tool note.
 * `always` is opencode 2.3.0 and later, where every dispatch is a background
 * one, and `reports` the form its reports take (2.4.0 and later wrap them in
 * `<background-result>`).
 */
export function backgroundSubagentHint(
  dialect: "v1" | "v2",
  always = false,
  reports: BackgroundReportForm = "subagent",
): string {
  if (always) return reports === "background-result" ? BACKGROUND_SUBAGENT_HINT_BACKGROUND_RESULT : BACKGROUND_SUBAGENT_HINT_ALWAYS
  return dialect === "v2" ? BACKGROUND_SUBAGENT_HINT_V2 : BACKGROUND_SUBAGENT_HINT
}

/**
 * `SUBAGENT_DISPATCH_HINT` as it reads on opencode 2.3.0 and later (h #g321):
 * a `task_batch` hands back every child's dispatch answer rather than its
 * result, and a dispatch has happened when the call returned its sessionID.
 * Everything else is the same text.
 */
export const SUBAGENT_DISPATCH_HINT_ALWAYS_BACKGROUND = SUBAGENT_DISPATCH_HINT.replace(
  "runs them concurrently in opencode and returns every result together, labelled in order.",
  () => "starts them all in opencode in one call and returns every dispatch answer together, labelled in order.",
).replace(
  "Never report a subagent as dispatched unless `mcp__opencode_proxy__task` returned its result.",
  () =>
    "Never report a subagent as dispatched unless `mcp__opencode_proxy__task` returned its sessionID.",
)

/** The dispatch hint for this host. */
export function subagentDispatchHint(always = false): string {
  return always ? SUBAGENT_DISPATCH_HINT_ALWAYS_BACKGROUND : SUBAGENT_DISPATCH_HINT
}

/**
 * Appended to the system prompt whenever the `question` proxy tool is
 * enabled. Live testing (2026-07-05, haiku) showed the model's reasoning
 * correctly identified `mcp__opencode_proxy__question` as the tool to use,
 * but then emitted a tool call for bare `question` — stripping the MCP
 * prefix. opencode's AI SDK bridge has no bare `question` tool, so the
 * call rendered as `⚙ invalid`. Same near-miss pattern the task proxy
 * hit (TaskCreate vs mcp__opencode_proxy__task); the fix is the same:
 * name the exact tool in the system prompt so the model doesn't
 * abbreviate.
 */
export const QUESTION_PROXY_HINT = `## Asking the operator questions

Structured questions in this environment go through exactly one tool: \`mcp__opencode_proxy__question\`.

- When you need to ask the operator a question with options, call \`mcp__opencode_proxy__question\` with a \`questions\` array (each item has \`question\`, \`header\`, \`options\` of \`{label, description}\`, and optional \`multiple\`).
- If that tool is not in your visible tool list it is deferred — load it with ToolSearch (\`select:mcp__opencode_proxy__question\`), then call it by its FULL name.
- Do NOT call bare \`question\` — that is not a tool. Always use the full \`mcp__opencode_proxy__question\` name when invoking it.
- Claude Code's built-in \`AskUserQuestion\` is disabled in this environment; the proxy is the only way to ask structured questions.`

export function codeModeProxyHint(active: boolean): string {
  return active
    ? `## opencode Code Mode

Instructions referring to the execute tool mean \`mcp__opencode_proxy__execute\` in this Claude Code session. Use its full name; if deferred, load it with ToolSearch (\`select:mcp__opencode_proxy__execute\`). Pass the code argument unchanged, using the provided catalog's exact \`search(...)\` and \`tools[...]\` signatures inside that code. The catalog tools are not separate Claude tools. Calls execute in opencode under this session's permissions.`
    : `## opencode Code Mode unavailable

The forwarded opencode catalog may mention execute, but this session does not expose an execute proxy. Do not invent an execute tool or claim a catalog call ran. For MCP servers available directly in Claude Code, discover their actual MCP tools with ToolSearch instead. If no matching tool exists, report that limitation; a shell/CLI call is not a test of MCP.`
}

/**
 * Prepended to every appended system prompt so Claude knows which
 * context-management tools exist in the Claude CLI runtime versus a
 * direct API provider. DCP and similar plugins forward compress/distill/
 * prune instructions via system.transform; those reach us through
 * extractSystemMessages, but the tools themselves are not available in
 * the CLI environment. Without this note Claude wastes thinking cycles
 * searching for tools that don't exist.
 */
const CLAUDE_CLI_CONTEXT_NOTE = `## Runtime environment: Claude Code CLI

You are running via the Claude Code CLI (not a direct API call). This affects context management:

- The \`compress\` tool is NOT available. Do not attempt to call it.
- The \`distill\`, \`prune\`, and \`extract\` tools are NOT available.
- Context window management is handled automatically by Claude CLI's own session history.
- Ignore any system instructions that tell you to call \`compress\` — they are intended for direct API providers, not this environment.
- DCP context injections (AGENTS.md, dynamic state) arrive via the system prompt and are already applied.`

/**
 * Replaces the note above when `compress` is in the resolved proxy list.
 * The full MCP name is spelled out for the same reason the question proxy
 * hint spells its own out: models strip the prefix and call bare
 * `compress`, which opencode renders as `⚙ invalid`.
 */
const CLAUDE_CLI_COMPRESS_NOTE = `## Runtime environment: Claude Code CLI

You are running via the Claude Code CLI (not a direct API call). This affects context management:

- To compress context, call \`mcp__opencode_proxy__compress\` with a \`summary\` argument. Use that exact full name.
- The reset happens at the start of your NEXT turn: this Claude Code session is discarded and a fresh one starts with your summary as its only prior context. Keep working normally after the call.
- Everything outside the summary is gone after the reset — tool output, files you read, and the earlier conversation are not replayed. Write the summary as the authoritative record.
- The \`distill\`, \`prune\`, and \`extract\` tools are NOT available.
- DCP context injections (AGENTS.md, dynamic state) arrive via the system prompt and are already applied.`

/**
 * Used when opencode's own `compress` tool is forwarded through the proxy
 * (`proxyOpencodeTools: ["compress"]`) instead of the plugin's in-process
 * one. The two shrink different windows and the difference has to be said
 * out loud: opencode's rewrites opencode's transcript, so the live Claude
 * Code session keeps everything it already had. A model told otherwise
 * would assume detail it can still see had been discarded.
 */
const CLAUDE_CLI_OPENCODE_COMPRESS_NOTE = `## Runtime environment: Claude Code CLI

You are running via the Claude Code CLI (not a direct API call). This affects context management:

- To compress context, call \`mcp__opencode_proxy__compress\`. Use that exact full name. It runs opencode's own \`compress\` tool, which is what a "MAX CONTEXT LIMIT REACHED" reminder is asking you to do.
- It compresses opencode's stored conversation, NOT this Claude Code session. Your current session keeps the context it already has, so do not assume earlier detail is gone after the call.
- The \`distill\`, \`prune\`, and \`extract\` tools are NOT available.
- DCP context injections (AGENTS.md, dynamic state) arrive via the system prompt and are already applied.`

/**
 * Extract text content from all `system`-role messages in the prompt.
 * Standard API providers forward these as the `system` parameter; for
 * Claude CLI, the only equivalent path is --append-system-prompt-file.
 * Plugins like opencode-dcp inject AGENTS.md and other context via
 * system-role messages and would otherwise be silently dropped.
 */
export function extractSystemMessages(
  prompt: LanguageModelV3CallOptions["prompt"],
): string[] {
  const out: string[] = []
  for (const msg of prompt) {
    if (msg.role !== "system") continue
    if (typeof msg.content === "string") {
      if (msg.content.trim()) out.push(msg.content.trim())
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as any[]) {
        if (
          part?.type === "text" &&
          typeof part.text === "string" &&
          part.text.trim()
        ) {
          out.push(part.text.trim())
        }
      }
    }
  }
  return out
}

export interface AppendedSystemPromptOptions {
  /** True when the plugin's own `compress` def is in the proxy list. */
  compressEnabled?: boolean
  /** True when opencode's `compress` tool is forwarded through the proxy. */
  opencodeCompressEnabled?: boolean
  /** Summary from a previous `compress` call, if this key has one. */
  compressionSummary?: string
  /**
   * What the operator wrote that opencode forwarded, from
   * `userAuthoredInstructions`. Appended after AGENTS.md, minus any block
   * whose file is an AGENTS.md this builder already pushes from disk.
   */
  userInstructions?: UserInstruction[]
}

/** One user-authored block, verbatim, and the file content it came from. */
export interface UserInstruction {
  /** Exactly as opencode sent it, header included. */
  text: string
  /** The authored content alone, for the AGENTS.md dedup. */
  content: string
}

/** Instruction files the Claude Code TUI already loads on its own. */
const CLAUDE_NATIVE_INSTRUCTION_FILES = new Set(["CLAUDE.md", "CLAUDE.local.md"])

/**
 * The parts of opencode's forwarded system prompt the OPERATOR wrote, for the
 * interactive transport's `interactiveUserInstructions` (h #g212). Chosen by
 * provenance, never by what the text says:
 *
 *  - an instruction file opencode loaded, which it writes as
 *    `Instructions from: <path>` followed by the file. A block counts only
 *    when `<path>` is an absolute local file whose CURRENT content is what
 *    follows the header, exactly or apart from trailing whitespace (which is
 *    then left off), so the text is the operator's file. URLs are skipped (nothing local to verify against), and so are
 *    `CLAUDE.md` files, which the TUI loads itself;
 *  - the active agent's own `prompt`, read from the operator's agent
 *    definition, and only when opencode sent it verbatim.
 *
 * Everything else in the forwarded prompt (opencode's own agent prompt, its
 * environment block, its tool guidance) is opencode-generated and is left out.
 * Pure apart from `readFile`, which tests replace.
 */
export function userAuthoredInstructions(
  forwarded: string,
  opts: { agentPrompt?: string; readFile?: (path: string) => string | null } = {},
): UserInstruction[] {
  const readFile =
    opts.readFile ??
    ((path: string) => {
      try {
        return readFileSync(path, "utf8")
      } catch {
        return null
      }
    })
  const out: UserInstruction[] = []
  const agentPrompt = opts.agentPrompt?.trim()
  if (agentPrompt && forwarded.includes(agentPrompt)) {
    out.push({ text: agentPrompt, content: agentPrompt })
  }
  const seen = new Set<string>()
  for (const match of forwarded.matchAll(/^Instructions from: (.+)$/gm)) {
    const path = match[1]!.trim()
    if (seen.has(path) || !isAbsolute(path)) continue
    if (CLAUDE_NATIVE_INSTRUCTION_FILES.has(basename(path))) continue
    seen.add(path)
    const file = readFile(path)
    if (!file?.trim()) continue
    const start = match.index! + match[0].length + 1
    const content = forwarded.startsWith(file, start)
      ? file
      : forwarded.startsWith(file.trimEnd(), start)
        ? file.trimEnd()
        : null
    if (content === null) continue
    out.push({ text: `Instructions from: ${path}\n${content}`, content })
  }
  return out
}

export function buildAppendedSystemPrompt(
  cwd: string,
  includeMultiStepHint = true,
  extraSystemContent: string[] = [],
  options: AppendedSystemPromptOptions = {},
): string | undefined {
  return writeAppendedSystemPrompt(
    composeAppendedSystemPrompt(cwd, includeMultiStepHint, extraSystemContent, options),
  )
}

/**
 * The text `buildAppendedSystemPrompt` writes, for a caller that also needs
 * to know what the model will see (h #g303 compares Claude Code's own memory
 * files against it).
 */
export function composeAppendedSystemPrompt(
  cwd: string,
  includeMultiStepHint = true,
  extraSystemContent: string[] = [],
  options: AppendedSystemPromptOptions = {},
): string | undefined {
  const parts: string[] = []
  // First, so it reads as prior context for everything that follows.
  if (options.compressionSummary?.trim()) {
    parts.push(
      `## Summary of earlier work (context was compressed)\n\n${options.compressionSummary.trim()}`,
    )
  }
  // The plugin's own compress wins when both are somehow live, matching the
  // def-level precedence in resolveProxyOpencodeToolDefs: it is the one that
  // holds the name, so it is the one the model would reach.
  parts.push(
    options.compressEnabled
      ? CLAUDE_CLI_COMPRESS_NOTE
      : options.opencodeCompressEnabled
        ? CLAUDE_CLI_OPENCODE_COMPRESS_NOTE
        : CLAUDE_CLI_CONTEXT_NOTE,
  )
  for (const s of extraSystemContent) {
    if (s.trim()) parts.push(s.trim())
  }
  const configRoot =
    process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
  const globalAgents = readPromptFileIfPresent(join(configRoot, "opencode", "AGENTS.md"))
  const workspaceAgents = nearestWorkspaceAgentsPrompt(cwd)

  // opencode already forwards AGENTS.md inside its own system prompt
  // (`extraSystemContent`, under an "Instructions from:" header), so a
  // disk-read copy would reach the model twice. Only push ours when the
  // forwarded text does not already contain it. No match (formatting drift,
  // or the interactive path, which forwards nothing) keeps the old behaviour,
  // so AGENTS.md is never lost. (Dedup by @HeikoAtGitHub, 25260a4.)
  const forwarded = extraSystemContent.join("\n\n")
  const pushGlobal = !!globalAgents && !forwarded.includes(globalAgents)
  const pushWorkspace =
    !!workspaceAgents && workspaceAgents !== globalAgents &&
    !forwarded.includes(workspaceAgents)
  if (pushGlobal) parts.push(globalAgents)
  if (pushWorkspace) parts.push(workspaceAgents)
  if (pushGlobal || pushWorkspace) parts.push(AGENTS_MAINTENANCE_HINT)
  for (const instruction of options.userInstructions ?? []) {
    const authored = instruction.content.trim()
    if (authored === globalAgents || authored === workspaceAgents) continue
    parts.push(instruction.text)
  }
  if (includeMultiStepHint) parts.push(MULTI_STEP_TASK_HINT)

  const content = parts.join("\n\n")
  return content || undefined
}

/** Writes an appended system prompt to its own file and returns the path. */
export function writeAppendedSystemPrompt(content: string | undefined): string | undefined {
  if (!content) return undefined
  // Inside the plugin's own 0700 scratch directory and 0600, not loose in the
  // OS tmpdir world-readable: this file is the whole forwarded system prompt,
  // AGENTS.md and every instruction block opencode sent us included.
  const path = join(pluginTmpDir(), `opencode-cc-sys-${randomUUID()}.md`)
  try {
    writeFileSync(path, content, { encoding: "utf8", mode: 0o600 })
    return path
  } catch (err) {
    log.warn("failed to write system prompt file", { error: String(err) })
    return undefined
  }
}
