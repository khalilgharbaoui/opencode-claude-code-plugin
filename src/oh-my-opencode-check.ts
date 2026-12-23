/**
 * Whether oh-my-opencode's `task` tool stands in for opencode's own
 * (h #g361), and what the plugin offers that does nothing because of it.
 *
 * oh-my-opencode (npm `oh-my-opencode`, also published as `oh-my-openagent`)
 * registers a tool named `task`. opencode 1 lists its built-in tools first and
 * plugin tools after them, and gives the model the LAST tool of a name, so
 * every subagent Claude dispatches runs through oh-my-opencode's. Read in its
 * 5.1.164 and in opencode 1.19.5:
 *
 *   - Its `task` starts a subagent in the background on `run_in_background`
 *     and never reads `background`. The plugin's background gate reads the
 *     FIRST `task` in the list, opencode's own, so Claude is still offered
 *     `background` where opencode allows it, and the subagent runs in the
 *     foreground.
 *   - It adds a marker line after the subagent's prompt, so the dispatch
 *     form's answer never finds its subagent (`promptMatchesClaim`).
 *   - Its `category`, `load_skills` and `run_in_background` are not in the
 *     plugin's fixed `task` schema, so Claude is not offered them.
 *
 * On opencode 2 it loads and registers no tool, so there is nothing to find.
 *
 * Detected from the tool list a turn already reads, not from the config's
 * plugin entries: an entry misses a local path and stays in the config after
 * the operator turns this one tool off (`disabled_tools`), which is the fix.
 *
 * Pure apart from one remembered reading and the WARN, never throws.
 */
import { log } from "./logger.js"

/** The input fields that together name oh-my-opencode's `task` and no other known one. */
const TASK_FIELDS = ["category", "load_skills", "run_in_background"] as const

export interface OhMyOpencodeTask {
  /** opencode allows background subagents here, so Claude is offered `background`. */
  background: boolean
  /** `subagentDispatch: "ask"` is set. */
  dispatchForm: boolean
}

/** One `client.tool.list()` entry, as far as this reads it. */
interface ListedTool {
  id: string
  parameters?: Record<string, unknown>
}

/** Whether the `task` opencode 1 will run, the last one listed, is oh-my-opencode's. */
export function runsOhMyOpencodeTask(tools: readonly ListedTool[]): boolean {
  const properties = tools.filter((tool) => tool.id === "task").at(-1)?.parameters?.properties
  if (typeof properties !== "object" || properties === null) return false
  return TASK_FIELDS.every((field) => Object.hasOwn(properties, field))
}

let lastTask: OhMyOpencodeTask | undefined
let warned = false

/**
 * Read one turn's tool list and remember the answer for the doctor. WARN once
 * per process, and only when something the operator turned on is ignored:
 * without background subagents and the dispatch form there is nothing to act
 * on, and the doctor still says it. A list that did not arrive says nothing,
 * so the last answer stands.
 */
export function noteOhMyOpencodeTask(
  input: OhMyOpencodeTask & { tools: readonly ListedTool[] | undefined; hostApi: "v1" | "v2" },
): void {
  if (input.hostApi === "v2" || !input.tools) return
  if (!runsOhMyOpencodeTask(input.tools)) {
    lastTask = undefined
    return
  }
  const { background, dispatchForm } = input
  lastTask = { background, dispatchForm }
  if (warned || (!background && !dispatchForm)) return
  warned = true
  log.warn(
    'oh-my-opencode\'s task tool replaces opencode\'s and ignores background and the dispatch form\'s choices; set disabled_tools: ["task"] in its config to use opencode\'s own (/claude-code-doctor has the detail)',
    { background, dispatchForm },
  )
}

/** What the last turn's tool list said, for the doctor. */
export function snapshotOhMyOpencodeTask(): OhMyOpencodeTask | undefined {
  return lastTask ? { ...lastTask } : undefined
}

/** Test-only. */
export function _resetOhMyOpencodeTask(): void {
  lastTask = undefined
  warned = false
}
