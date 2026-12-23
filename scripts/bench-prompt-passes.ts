/**
 * What this plugin spends on a long conversation, per step and per turn.
 *
 * opencode hands a provider the WHOLE prompt on every step, so any pass over it
 * costs more as the session grows, and it runs on opencode's own thread. This
 * times every full-prompt pass the plugin makes, grouped by when it runs:
 *
 *   step    a step that only answers a parked proxied tool call
 *   message a new user message on a live `claude`
 *   replay  the first message of a fresh `claude` (the bounded text replay)
 *   result  the end of a served turn (digest chains, the resume store)
 *
 * The prompt is synthetic: no `claude`, no network, no real session, and the
 * stores go to a scratch directory that is removed at the end. Sizes are
 * stored opencode messages; about two prompt messages come out of each.
 *
 *   npx tsx scripts/bench-prompt-passes.ts
 *   npx tsx scripts/bench-prompt-passes.ts --sizes 1500,5000 --kb 6.8 --rounds 7
 *   npx tsx scripts/bench-prompt-passes.ts --records 256
 *
 * `--records` fills the resume store with that many other conversations first,
 * because every write reads, merges and rewrites the whole file.
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "bench-prompt-passes-"))
process.env.XDG_STATE_HOME = scratch
process.env.OPENCODE_CLAUDE_CODE_LOG_FILE = "0"
process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }))

const { filterSideQuestionHistory, getClaudeUserMessage, getTrailingUserMessages } = await import(
  "../src/message-builder.js"
)
const { classifyConversationChange, recordServedConversation } = await import("../src/conversation-gap.js")
const { recordResumePoint, resumeStorePath } = await import("../src/session-resume-store.js")
const { extractPendingProxyResultForCall, promptAnswersPendingCall } = await import("../src/proxy-results.js")
const { hasNewUserContent } = await import("../src/call-options.js")
const { lastToolResultFailed, newestPromptChars, startsTurn, turnToolCalls } = await import("../src/turn-history.js")

function flag(name: string, fallback: string): string {
  const index = process.argv.indexOf(name)
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1]! : fallback
}

const SIZES = flag("--sizes", "1500,5000,8400").split(",").map(Number)
const KB_PER_MESSAGE = Number(flag("--kb", "6.8"))
const ROUNDS = Number(flag("--rounds", "7"))
const RECORDS = Number(flag("--records", "0"))

type Prompt = Parameters<typeof filterSideQuestionHistory>[0]

const here = path.dirname(fileURLToPath(import.meta.url))
const corpus = ["docs/agents-history.md", "src/claude-code-language-model.ts"]
  .map((file) => fs.readFileSync(path.join(here, "..", file), "utf8"))
  .join("\n")

// Deterministic, so two runs time the same prompt.
let seed = 7
const random = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
const slice = (length: number): string => {
  const at = Math.floor(random() * (corpus.length - length))
  return corpus.slice(at, at + length)
}

/** Turns of one user message, thirteen steps with a tool call, one answer. */
function buildPrompt(stored: number): { prompt: Prompt; lastCallId: string } {
  const messages: unknown[] = [{ role: "system", content: slice(20_000) }]
  let lastCallId = ""
  for (let i = 0; i < stored; i++) {
    const step = i % 15
    if (step === 0) {
      messages.push({ role: "user", content: [{ type: "text", text: slice(800) }] })
    } else if (step === 14) {
      messages.push({ role: "assistant", content: [{ type: "text", text: slice(1500) }] })
    } else {
      lastCallId = `call-${i}`
      const spread = random()
      const factor = spread < 0.6 ? 0.35 : spread < 0.92 ? 1.3 : 5
      const size = Math.min(50_000, Math.floor(KB_PER_MESSAGE * 1000 * factor))
      messages.push({
        role: "assistant",
        content: [
          { type: "text", text: slice(200) },
          { type: "tool-call", toolCallId: lastCallId, toolName: "bash", input: { command: slice(120) } },
        ],
      })
      messages.push({
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: lastCallId,
            toolName: "bash",
            output: { type: "text", value: slice(size) },
          },
        ],
      })
    }
  }
  return { prompt: messages as Prompt, lastCallId }
}

/** End the prompt on the newest tool result, or on a new user message. */
function endingOnResult(prompt: Prompt): Prompt {
  let end = prompt.length
  while (end > 0 && prompt[end - 1]!.role !== "tool") end--
  return prompt.slice(0, end) as Prompt
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!

function time(run: () => unknown): number {
  const samples: number[] = []
  for (let round = 0; round < ROUNDS; round++) {
    const start = performance.now()
    run()
    samples.push(performance.now() - start)
  }
  return median(samples)
}

if (RECORDS > 0) {
  const others = Array.from({ length: RECORDS }, (_, i) => i)
  const { prompt } = buildPrompt(380)
  for (const i of others) recordResumePoint(`other-${i}`, `session-${i}`, prompt, "claude")
}

for (const stored of SIZES) {
  const built = buildPrompt(stored)
  const step = endingOnResult(built.prompt)
  const next = [...built.prompt, { role: "user", content: [{ type: "text", text: "go on" }] }] as unknown as Prompt
  const call = { sessionKey: "bench", toolCallId: built.lastCallId, toolName: "bash", input: {} } as never
  const megabytes = JSON.stringify(built.prompt).length / 1e6
  const ids = new Set([built.lastCallId])
  recordServedConversation("bench", filterSideQuestionHistory(built.prompt))

  const passes: Array<[group: string, name: string, run: () => unknown]> = [
    ["step", "startsTurn, hasNewUserContent", () => [startsTurn(step as never, ids), hasNewUserContent(step)]],
    ["step", "user and assistant count", () => step.filter((m) => m.role === "user" || m.role === "assistant").length],
    ["step", "promptAnswersPendingCall", () => promptAnswersPendingCall(step, [call])],
    ["step", "getClaudeUserMessage", () => getClaudeUserMessage(step, false, { cliToolCallIds: ids })],
    ["step", "extractPendingProxyResultForCall", () => extractPendingProxyResultForCall(step, call)],
    ["step", "getTrailingUserMessages", () => getTrailingUserMessages(step)],
    ["message", "newestPromptChars", () => newestPromptChars(next as never)],
    ["message", "getClaudeUserMessage", () => getClaudeUserMessage(next, false)],
    ["message", "classifyConversationChange", () => classifyConversationChange("bench", filterSideQuestionHistory(next))],
    ["replay", "getClaudeUserMessage with history", () => getClaudeUserMessage(next, true)],
    [
      "result",
      "recordResumePoint",
      // A new session id each time, so no round takes the unchanged exit.
      () => recordResumePoint("bench", `session-${Math.random()}`, step, "claude"),
    ],
    ["result", "recordServedConversation", () => recordServedConversation("bench-result", filterSideQuestionHistory(step))],
    ["result", "turnToolCalls, lastToolResultFailed", () => [turnToolCalls(step as never), lastToolResultFailed(step as never, 0)]],
  ]

  console.log(`\n${stored} stored messages, ${built.prompt.length} prompt messages, ${megabytes.toFixed(1)} MB`)
  const totals = new Map<string, number>()
  for (const [group, name, run] of passes) {
    const ms = time(run)
    totals.set(group, (totals.get(group) ?? 0) + ms)
    console.log(`  ${group.padEnd(8)}${name.padEnd(38)}${ms.toFixed(2).padStart(9)} ms`)
  }
  console.log(`  total   ${[...totals].map(([group, ms]) => `${group} ${ms.toFixed(1)} ms`).join(", ")}`)
}
console.log(`\nresume store: ${(fs.statSync(resumeStorePath()).size / 1e6).toFixed(1)} MB`)
