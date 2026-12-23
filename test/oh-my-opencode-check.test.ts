/**
 * oh-my-opencode's `task` tool in place of opencode's own (h #g361): found in
 * opencode 1's live tool list, one WARN per process when something the operator
 * turned on is ignored, the doctor section, and a real `doStream` that reads it.
 *
 * Its own file because `setOpencodeClient` is process-wide.
 *
 * Usage: npx tsx --test test/oh-my-opencode-check.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, test } from "node:test"

import { createRedactionContext, sanitizeLogData } from "../src/diagnostic-bundle.js"
import { formatOhMyOpencodeTask } from "../src/doctor.js"
import { createClaudeCode } from "../src/index.js"
import { configureLogger, _resetLoggerForTests } from "../src/logger.js"
import {
  _resetOhMyOpencodeTask,
  noteOhMyOpencodeTask,
  runsOhMyOpencodeTask,
  snapshotOhMyOpencodeTask,
} from "../src/oh-my-opencode-check.js"
import { setOpencodeClient } from "../src/runtime-status.js"
import { killAllActiveProcesses } from "../src/session-manager.js"
import { promptMatchesClaim } from "../src/subagent-dispatch.js"

const task = (...fields: string[]) => ({
  id: "task",
  description: "",
  parameters: { type: "object", properties: Object.fromEntries(fields.map((field) => [field, {}])) },
})
/** opencode 1.19.5's own `task`, with background subagents allowed. */
const OWN = task("description", "prompt", "subagent_type", "task_id", "command", "background")
/** The fields of oh-my-opencode 5.1.164's `task`. */
const OMO = task(
  "load_skills",
  "description",
  "prompt",
  "run_in_background",
  "category",
  "subagent_type",
  "task_id",
  "command",
)
/** opencode 1.19.5 lists its built-in tools first, plugin tools after them. */
const WITH_OMO = [OWN, { id: "read", description: "", parameters: {} }, OMO]

function warnings(fn: () => void): string[] {
  const lines: string[] = []
  const original = console.error
  console.error = (line: unknown) => {
    lines.push(String(line))
  }
  try {
    _resetLoggerForTests()
    configureLogger({ mode: "debug", level: "debug" })
    fn()
  } finally {
    console.error = original
    _resetLoggerForTests()
  }
  return lines.filter((line) => line.includes("oh-my-opencode"))
}

beforeEach(() => _resetOhMyOpencodeTask())

test("only the task opencode runs, the last one listed, decides", () => {
  assert.equal(runsOhMyOpencodeTask(WITH_OMO), true)
  assert.equal(runsOhMyOpencodeTask([OMO, OWN]), false, "a later task of another plugin runs instead")
})

test("nobody without oh-my-opencode's task is told about it", () => {
  assert.equal(runsOhMyOpencodeTask([]), false)
  assert.equal(runsOhMyOpencodeTask([OWN]), false)
  // Another plugin's `task` that shares some of the field names.
  assert.equal(runsOhMyOpencodeTask([OWN, task("prompt", "run_in_background")]), false)
  assert.equal(runsOhMyOpencodeTask([OWN, task("prompt", "category", "load_skills")]), false)
  // Its fields on a tool of another name, and tools with no usable schema.
  assert.equal(runsOhMyOpencodeTask([OWN, { ...OMO, id: "delegate" }]), false)
  assert.equal(runsOhMyOpencodeTask([{ id: "task" }]), false)
  assert.equal(runsOhMyOpencodeTask([{ id: "task", parameters: { properties: null } }]), false)
  assert.equal(runsOhMyOpencodeTask([{ id: "task", parameters: { properties: "category" } }]), false)
})

test("one WARN per process, and only when something the operator turned on is ignored", () => {
  const base = { tools: WITH_OMO, hostApi: "v1" } as const
  const quiet = warnings(() => noteOhMyOpencodeTask({ ...base, background: false, dispatchForm: false }))
  assert.deepEqual(quiet, [], "nothing to act on")
  assert.deepEqual(snapshotOhMyOpencodeTask(), { background: false, dispatchForm: false }, "the doctor still says it")

  const lines = warnings(() => {
    noteOhMyOpencodeTask({ ...base, background: false, dispatchForm: true })
    noteOhMyOpencodeTask({ ...base, background: true, dispatchForm: true })
  })
  assert.equal(lines.length, 1)
  assert.match(lines[0]!, /disabled_tools: \["task"\]/)
  assert.deepEqual(snapshotOhMyOpencodeTask(), { background: true, dispatchForm: true })
})

test("opencode 2 and an unread list say nothing, and turning its task off clears the finding", () => {
  const on = { background: true, dispatchForm: true }
  assert.deepEqual(warnings(() => noteOhMyOpencodeTask({ ...on, tools: WITH_OMO, hostApi: "v2" })), [])
  assert.equal(snapshotOhMyOpencodeTask(), undefined)

  warnings(() => noteOhMyOpencodeTask({ ...on, tools: WITH_OMO, hostApi: "v1" }))
  noteOhMyOpencodeTask({ ...on, tools: undefined, hostApi: "v1" })
  assert.deepEqual(snapshotOhMyOpencodeTask(), on, "a list that did not arrive changes nothing")
  noteOhMyOpencodeTask({ ...on, tools: [OWN], hostApi: "v1" })
  assert.equal(snapshotOhMyOpencodeTask(), undefined)
})

test("the warning is still true: its marker line hides the subagent from the dispatch form's answer", () => {
  // `createInternalAgentTextPart` in oh-my-opencode 5.1.164. When this starts
  // matching, the doctor section and the WARN have to stop saying otherwise.
  const prompt = "Read the config and report back."
  assert.equal(promptMatchesClaim(prompt, `${prompt}\n<!-- OMO_INTERNAL_INITIATOR -->`), false)
})

test("the doctor section says what is on here, what is ignored and how to change it", () => {
  const on = formatOhMyOpencodeTask({ background: true, dispatchForm: true }).join("\n")
  assert.match(on, /`background: true` on a dispatch \| offered to Claude \| ignored/)
  assert.match(on, /`subagentDispatch: "ask"` \| not applied/)
  assert.match(on, /"disabled_tools": \["task"\]/)
  const off = formatOhMyOpencodeTask({ background: false, dispatchForm: false }).join("\n")
  assert.match(off, /off in this opencode/)
  assert.match(off, /form off/)
})

test("a bundle keeps the WARN's two facts", () => {
  const data = { background: true, dispatchForm: false }
  assert.deepEqual(sanitizeLogData(data, createRedactionContext()), data)
})

test(
  "a turn that serves task reads it off opencode's tool list",
  { timeout: 60_000, skip: process.platform === "win32" ? "the fake CLI is POSIX-only" : false },
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "opencode-omo-check-"))
    const cliPath = join(cwd, "fake-claude.cjs")
    writeFileSync(
      cliPath,
      `#!${process.execPath}
if (process.argv.includes("--version")) {
  process.stdout.write("2.1.356\\n")
  process.exit(0)
}
const emit = (line) => process.stdout.write(JSON.stringify(line) + "\\n")
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "user") return
  emit({ type: "system", subtype: "init", session_id: "S1" })
  emit({ type: "assistant", session_id: "S1", message: {
    role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } })
  emit({ type: "result", subtype: "success", session_id: "S1", is_error: false, num_turns: 1,
    result: "done", usage: { input_tokens: 1, output_tokens: 1 } })
})
`,
      { mode: 0o755 },
    )
    let tools: unknown[] = WITH_OMO
    setOpencodeClient({ tool: { list: async () => ({ data: tools }) } } as any)
    const turn = async (session: string) => {
      const response = await createClaudeCode({
        cwd,
        cliPath,
        bridgeOpencodeMcp: false,
        proxyOpencodeMcpTools: false,
        proxyTools: ["Task"],
        subagentDispatch: "ask",
        resumeAfterRestart: false,
      } as any)
        .languageModel("claude-test-omo")
        .doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers: { "x-session-affinity": session },
          tools: [{ type: "function", name: "task", inputSchema: { type: "object", properties: {} } }],
          abortSignal: AbortSignal.timeout(30_000),
        } as any)
      for await (const _part of response.stream) {
        // Read to the end.
      }
    }
    try {
      await turn("ses_with")
      assert.deepEqual(snapshotOhMyOpencodeTask(), { background: true, dispatchForm: true })
      tools = [OWN]
      await turn("ses_without")
      assert.equal(snapshotOhMyOpencodeTask(), undefined)
    } finally {
      killAllActiveProcesses()
      rmSync(cwd, { recursive: true, force: true })
    }
  },
)
