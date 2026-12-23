/**
 * Fire-and-collect for opencode's native background subagents.
 *
 * opencode already has the hard half of this and nobody had measured it. Its
 * `task` tool takes `background: true` and, when the host allows it, returns
 * at once with `<task id="ses_..." state="running">`; when the child finishes,
 * opencode prompts the PARENT session with a synthetic
 * `<task ... state="completed"><task_result>...</task_result></task>` message,
 * which in this plugin arrives as an ordinary new turn. So the dispatch and
 * the delivery already exist and this module deliberately does not rebuild
 * them: inventing a second dispatch path would mean a subagent that opencode
 * does not own, with none of its permissions, rendering or lifecycle.
 *
 * What opencode has no answer for is the other two thirds of the
 * start / collect / cancel triple the operator actually asked for:
 *
 *  - Collect. Delivery is push-only (`TaskTool.injectBackgroundResult`). There
 *    is no route that reads a background job's result back, so a notification
 *    that never lands (the operator interrupted the session, the turn errored,
 *    the conversation was compacted across it) loses the work silently.
 *  - Cancel. `POST /experimental/session/:id/background` only *promotes*
 *    already-running synchronous subagents. Nothing in opencode's tool surface
 *    stops a background child, so a runaway subagent could only be stopped by
 *    the operator, in another pane.
 *
 * Steering a running child is NOT a third tool, because opencode already has
 * it (h #g355): a `task` naming the child's id reaches it on every host,
 * measured on 1.19.4 (queued after its current run) and 2.5.1 (joins the run
 * at its next step), and read out of 2.2.7. What the plugin adds is what the
 * model is told, a parent check on opencode 1.x (`refuseForeignFollowUp`),
 * whose `task` tool has none, and a cap count that does not count a follow-up
 * as a new subagent.
 *
 * Both are answered here against the child's own opencode session, whose id
 * IS the `task_id` opencode hands back, using the captured SDK client. They
 * are interceptors (`ProxyToolInterceptor`), never broker-backed calls: they
 * act on opencode state directly rather than being executed as opencode tool
 * calls, because opencode has no such tools to execute.
 *
 * Two guards that are not optional:
 *
 *  - A collect or cancel may only touch a session whose `parentID` is the
 *    opencode session doing the asking. Without it, any session id the model
 *    could name would read back another conversation's transcript.
 *  - A result is handed over once. The push notification and a collect are two
 *    delivery paths for one answer, so the ledger records the first and a
 *    second collect reports the state without re-pasting the output.
 */
import {
  abortSession,
  fetchSessionParentId,
  fetchSessionReplies,
  fetchSessionRunState,
  type SessionReply,
  type SessionRunState,
} from "./runtime-status.js"
import type { ProxyToolResult } from "./proxy-mcp.js"
import { log } from "./logger.js"

export const TASK_STATUS_TOOL_NAME = "task_status"
export const TASK_CANCEL_TOOL_NAME = "task_cancel"

/**
 * Per proxy session key, the background task ids whose output has already been
 * handed to this Claude conversation. Bounded like the compression store: a
 * long-lived opencode session can start many, and the ledger is a convenience,
 * never correctness, so dropping the oldest entry costs at worst one repeated
 * paste.
 */
const MAX_LEDGERS = 32
const MAX_COLLECTED_PER_SESSION = 64
/**
 * Task id to the ROUND that was handed over: how many assistant replies the
 * child's transcript held when it was collected. A child can run again after
 * it reported (a follow-up by its id; on opencode 2.3.0 and later also its own
 * background work finishing, h #g321), and that newer answer has not been
 * handed over, so collect-once is once per round rather than once per child.
 */
const collected = new Map<string, Map<string, number>>()
/**
 * The same bookkeeping for cancels, kept only so the doctor can say what this
 * process did. It is never read by either tool: a cancelled task is dropped
 * from `collected` so nothing can later claim it was delivered.
 */
const cancelled = new Map<string, Set<string>>()

function ledgerIn<T extends Set<string> | Map<string, number>>(
  ledgers: Map<string, T>,
  sessionKey: string,
  create: () => T,
): T {
  let ids = ledgers.get(sessionKey)
  if (!ids) {
    ids = create()
    ledgers.set(sessionKey, ids)
    // Insertion order: the oldest conversation's ledger goes first.
    while (ledgers.size > MAX_LEDGERS) {
      const oldest = ledgers.keys().next()
      if (oldest.done) break
      ledgers.delete(oldest.value)
    }
  }
  return ids
}

function mark(
  ledgers: Map<string, Set<string>>,
  sessionKey: string,
  taskId: string,
): void {
  const ids = ledgerIn(ledgers, sessionKey, () => new Set<string>())
  ids.add(taskId)
  while (ids.size > MAX_COLLECTED_PER_SESSION) {
    const oldest = ids.values().next()
    if (oldest.done) break
    ids.delete(oldest.value)
  }
}

function markCollected(sessionKey: string, taskId: string, round: number): void {
  const ids = ledgerIn(collected, sessionKey, () => new Map<string, number>())
  // Re-inserting moves it to the newest end, so the bound drops the oldest.
  ids.delete(taskId)
  ids.set(taskId, round)
  while (ids.size > MAX_COLLECTED_PER_SESSION) {
    const oldest = ids.keys().next()
    if (oldest.done) break
    ids.delete(oldest.value)
  }
}

/**
 * Whether this conversation was already handed that task's result: any round
 * when `round` is not given, else that round or a later one.
 */
export function hasCollectedBackgroundTask(
  sessionKey: string,
  taskId: string,
  round?: number,
): boolean {
  const seen = collected.get(sessionKey)?.get(taskId)
  if (seen === undefined) return false
  return round === undefined || seen >= round
}

/** How many assistant replies a child's transcript holds: its collect round. */
function replyRound(replies: SessionReply[]): number {
  return replies.filter((reply) => reply.role === "assistant").length
}

/**
 * Drop every ledger entry for one Claude conversation. Called from the same
 * places that release the rest of a conversation's state, so a deleted
 * opencode session or a host exit leaves nothing behind. The child sessions
 * themselves are opencode's to reap: this plugin never deletes them, because
 * a background subagent outliving a Claude process is opencode's design, not
 * a leak.
 */
export function clearBackgroundTasks(sessionKey: string): void {
  collected.delete(sessionKey)
  cancelled.delete(sessionKey)
}

/**
 * Hand one key's ledger to another, for a live child that changed its model or
 * effort in place (h #g278): the conversation and the task ids it was given
 * are the same, so a result already collected must stay collected.
 */
export function moveBackgroundTasks(fromKey: string, toKey: string): void {
  const handed = collected.get(fromKey)
  if (handed) {
    collected.delete(fromKey)
    collected.set(toKey, handed)
  }
  const stopped = cancelled.get(fromKey)
  if (stopped) {
    cancelled.delete(fromKey)
    cancelled.set(toKey, stopped)
  }
}

/** Test seam: forget every ledger and the recorded gate. */
export function _resetBackgroundTasks(): void {
  collected.clear()
  cancelled.clear()
  started.clear()
  lastGate = undefined
}

/**
 * Every background dispatch this process saw opencode accept, newest last,
 * keyed by task id. Process-wide and deliberately NOT released with a
 * conversation (`clearBackgroundTasks`): it answers "how many subagents are
 * working right now" for `/claude-code-doctor`, and a background child keeps
 * working after the conversation that started it moved to another key, lost
 * its process or was deleted, because opencode owns it. Bounded, because the
 * count is a gauge and never correctness: the oldest id is the one most likely
 * to have finished long ago.
 */
const MAX_STARTED = 128
const started = new Map<string, { sessionKey: string; at: number }>()

/**
 * The task ids a `task` or `task_batch` result reports as started in the
 * background. Only the two envelopes opencode actually writes for an accepted
 * background dispatch are read, so a foreground result, an error and anything
 * a subagent itself wrote never count: on 1.x `<task id="ses_..."
 * state="running">`, on 2.x the prose `The subagent is working in the
 * background (sessionID: ses_...)` (h #g176). A `task_batch` result is the
 * children's results joined, so it can report several.
 */
export function backgroundTaskIdsIn(text: string): string[] {
  const ids = new Set<string>()
  for (const match of text.matchAll(/<task id="([^"\s]+)" state="running">/g)) {
    ids.add(match[1]!)
  }
  for (const match of text.matchAll(/in the background \(sessionID: ([^)\s]+)\)/g)) {
    ids.add(match[1]!)
  }
  return [...ids]
}

/** A `task_batch` child's section header, as `formatTaskBatchResults` writes it. */
const BATCH_SECTION = /^## task \d+ of \d+: /m

/**
 * The background dispatches one `task` / `task_batch` result accepted. A
 * `task_batch` result is flagged `isError` as a whole when ANY child failed,
 * but every child keeps its own section and a failed one opens with `[error]`
 * or `[missing]`, so the children that did start are read from the other
 * sections. Reading nothing there lost every child a batch had started the
 * moment one sibling failed (found in PR #111's lane). A failed single `task`
 * has no sections and started nothing.
 */
function acceptedBackgroundTaskIds(result: ProxyToolResult): string[] {
  if (result.kind !== "text") return []
  if (result.isError !== true) return backgroundTaskIdsIn(result.text)
  const ids = new Set<string>()
  for (const section of result.text.split(BATCH_SECTION).slice(1)) {
    const body = section.slice(section.indexOf("\n") + 1)
    if (body.startsWith("[error] ") || body.startsWith("[missing] ")) continue
    for (const id of backgroundTaskIdsIn(body)) ids.add(id)
  }
  return [...ids]
}

/**
 * Remember the background dispatches one proxied `task` or `task_batch` result
 * reports. Called where opencode's result is handed back to the CLI, which is
 * the one place both majors and both transports pass through. Never throws.
 */
export function noteBackgroundDispatchResult(
  sessionKey: string,
  result: ProxyToolResult,
  now = Date.now(),
): void {
  for (const taskId of acceptedBackgroundTaskIds(result)) {
    // Re-inserting moves a re-dispatched id to the newest end.
    started.delete(taskId)
    started.set(taskId, { sessionKey, at: now })
    while (started.size > MAX_STARTED) {
      const oldest = started.keys().next()
      if (oldest.done) break
      started.delete(oldest.value)
    }
  }
}

/** How many of this process's background dispatches are still running. */
export interface BackgroundRunningCount {
  /** Still working, by the same test `task_status` applies. */
  running: number
  /** Every background dispatch this process saw opencode accept (bounded). */
  started: number
  /** Neither the run state nor the transcript answered, so not counted as running. */
  unreadable: number
}

/**
 * Count the background subagents still running, for `/claude-code-doctor`.
 *
 * Read-only and never consuming: it asks opencode the same two questions
 * `task_status` does (`fetchSessionRunState`, then the transcript only when
 * the run state cannot answer) and runs the same `isBackgroundTaskRunning`,
 * but never marks anything collected, so the collect-once invariant is
 * untouched. A task this process cancelled is not asked about at all. No
 * inference, no model, no CLI. Never throws: a lookup that fails is counted as
 * `unreadable` rather than guessed.
 */
export async function countRunningBackgroundTasks(): Promise<BackgroundRunningCount> {
  const entries = [...started.entries()]
  const cancelledIds = cancelledTaskIds()
  const states = await Promise.all(
    entries.map(([taskId]) => backgroundTaskState(taskId, cancelledIds)),
  )
  return {
    running: states.filter((state) => state === "running").length,
    started: entries.length,
    unreadable: states.filter((state) => state === "unreadable").length,
  }
}

type BackgroundTaskState = "running" | "stopped" | "unreadable"

function cancelledTaskIds(): Set<string> {
  const ids = new Set<string>()
  for (const set of cancelled.values()) for (const id of set) ids.add(id)
  return ids
}

/** One started task's state, by `task_status`'s own test. Never throws. */
async function backgroundTaskState(
  taskId: string,
  cancelledIds: Set<string>,
): Promise<BackgroundTaskState> {
  if (cancelledIds.has(taskId)) return "stopped"
  try {
    const runState = await fetchSessionRunState(taskId)
    if (runState !== "unknown") {
      return isBackgroundTaskRunning(runState, []) ? "running" : "stopped"
    }
    const replies = await fetchSessionReplies(taskId)
    if (replies === undefined) return "unreadable"
    return isBackgroundTaskRunning(runState, replies) ? "running" : "stopped"
  } catch {
    return "unreadable"
  }
}

/**
 * How long a background dispatch's result may wait for the running count
 * before it goes back to Claude without one. The dispatch itself already
 * happened; the count is a courtesy, and a slow opencode must never make a
 * background dispatch feel like a foreground one.
 */
export const BACKGROUND_COUNT_BUDGET_MS = 500
/** Lookups in flight at once, so a long ledger cannot flood opencode. */
const BACKGROUND_COUNT_CONCURRENCY = 4

/**
 * How many OTHER started background subagents are running, or undefined when
 * the lookups did not all finish inside `budgetMs`, one of them could not be
 * read, or anything threw. An unreadable child is a refusal rather than a
 * zero because a count that is too LOW is the harmful direction: it tells the
 * model there is room it does not have. The same read-only, non-consuming
 * question `countRunningBackgroundTasks` asks, with bounded concurrency and a
 * deadline. A worker stops picking up entries once the deadline passed;
 * lookups already in flight are read-only and simply finish unobserved.
 */
async function countOtherRunningWithin(
  exclude: ReadonlySet<string>,
  budgetMs: number,
): Promise<number | undefined> {
  const taskIds = [...started.keys()].filter((taskId) => !exclude.has(taskId))
  if (taskIds.length === 0) return 0
  const cancelledIds = cancelledTaskIds()
  let overBudget = false
  let unreadable = false
  let next = 0
  let running = 0
  const worker = async (): Promise<void> => {
    while (!overBudget && !unreadable && next < taskIds.length) {
      const taskId = taskIds[next++]!
      const state = await backgroundTaskState(taskId, cancelledIds)
      if (state === "running") running++
      if (state === "unreadable") unreadable = true
    }
  }
  const workers = Array.from(
    { length: Math.min(BACKGROUND_COUNT_CONCURRENCY, taskIds.length) },
    worker,
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<"over">((resolve) => {
    timer = setTimeout(() => resolve("over"), budgetMs)
    timer.unref?.()
  })
  try {
    const outcome = await Promise.race([Promise.all(workers).then(() => "done" as const), deadline])
    if (outcome === "over") {
      overBudget = true
      return undefined
    }
    return unreadable ? undefined : running
  } catch {
    overBudget = true
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * opencode's answer to a background `task` / `task_batch` dispatch, with one
 * line appended saying how many background subagents are running now, so the
 * model can see the load it is adding to. Anything that started no background
 * subagent (a foreground answer, a failed `task`, every other tool) is
 * returned untouched; a `task_batch` whose other children failed still gets
 * the line for the ones that started. So is a dispatch whose count did not arrive inside
 * the budget: the line is omitted rather than the dispatch delayed.
 *
 * The line goes AFTER opencode's text, so `backgroundTaskIdsIn` and both id
 * patterns still match the result Claude receives. The ids this result just
 * reported are not looked up: opencode has just said they are running, and a
 * child that has not been scheduled yet can still read `idle`, which would
 * make "including" untrue. They are added to the count of the others instead.
 * Call `noteBackgroundDispatchResult` first; this never records anything.
 */
export async function withBackgroundRunningCount(
  result: ProxyToolResult,
  budgetMs = BACKGROUND_COUNT_BUDGET_MS,
): Promise<ProxyToolResult> {
  if (result.kind !== "text") return result
  const dispatched = acceptedBackgroundTaskIds(result)
  if (dispatched.length === 0) return result
  const others = await countOtherRunningWithin(new Set(dispatched), budgetMs)
  if (others === undefined) {
    log.info("background running count omitted: a lookup was slow or unreadable", {
      budgetMs,
      dispatched: dispatched.length,
    })
    return result
  }
  return { ...result, text: result.text + formatBackgroundRunningLine(others, dispatched.length) }
}

/**
 * How long the `maxBackgroundSubagents` check may wait for the running count.
 * Longer than the courtesy line's budget, because here a slow count refuses a
 * dispatch rather than omitting a sentence, and the dispatch has not started.
 */
export const BACKGROUND_CAP_BUDGET_MS = 2000

/**
 * How many background children one `task` / `task_batch` input asks for. With
 * `everyDispatch` (opencode 2.3.0 and later, h #g321) every task is one,
 * whatever it says about `background`, because the host runs them all that way.
 */
export function requestedBackgroundChildren(
  toolName: string,
  input: Record<string, unknown>,
  everyDispatch = false,
): number {
  const isBackground = (value: unknown) => everyDispatch || value === true || value === "true"
  if (toolName === "task") return isBackground(input.background) ? 1 : 0
  if (toolName === "task_batch" && Array.isArray(input.tasks)) {
    return input.tasks.filter(
      (task) =>
        !!task &&
        typeof task === "object" &&
        isBackground((task as Record<string, unknown>).background),
    ).length
  }
  return 0
}

/**
 * `maxBackgroundSubagents` (h #g245): the refusal a background dispatch gets
 * when it would put more background subagents to work than the cap allows, or
 * null to let it through. Foreground dispatch is never asked about. The count
 * is the one `withBackgroundRunningCount` reads (h #g231, h #g232), process-wide
 * and read-only; a count that did not arrive in time, or a child that could
 * not be read, refuses rather than guesses, because a count that is too LOW is
 * the harmful direction. A `task_batch` is refused whole, foreground items
 * included, so a batch is never half-started. Never throws.
 */
export async function admitBackgroundDispatch(
  toolName: string,
  input: Record<string, unknown>,
  cap: number,
  budgetMs = BACKGROUND_CAP_BUDGET_MS,
  everyDispatch = false,
): Promise<ProxyToolResult | null> {
  const requested = requestedBackgroundChildren(toolName, input, everyDispatch)
  if (requested === 0) return null
  // A follow-up to a child this process started is not counted twice: left
  // out of the others, it is counted once among the requested, which is right
  // whether it is still running (no new subagent) or finished (it runs again).
  // Counted as running too, a follow-up to the only child under a cap of one
  // was refused although it starts nothing new (h #g355).
  const running = await countOtherRunningWithin(new Set(followUpTaskIds(toolName, input)), budgetMs)
  if (running !== undefined && running + requested <= cap) return null
  log.notice("background dispatch refused by maxBackgroundSubagents", {
    toolName,
    cap,
    requested,
    ...(running === undefined ? { countUnreadable: true } : { running }),
  })
  return {
    kind: "error",
    message: formatBackgroundCapRefusal({ toolName, cap, running, requested, budgetMs, everyDispatch }),
  }
}

export function formatBackgroundCapRefusal(opts: {
  toolName: string
  cap: number
  running: number | undefined
  requested: number
  budgetMs?: number
  /** opencode 2.3.0 and later: there is no foreground to fall back on. */
  everyDispatch?: boolean
}): string {
  const batch = opts.toolName === "task_batch"
  const what = batch
    ? `This task_batch was not started, none of its tasks: a batch is refused whole.`
    : `This background task was not started.`
  const why =
    opts.running === undefined
      ? `\`maxBackgroundSubagents\` allows ${opts.cap} background subagent${
          opts.cap === 1 ? "" : "s"
        } at once, and the running count could not be read within ${Math.round(
          (opts.budgetMs ?? BACKGROUND_CAP_BUDGET_MS) / 1000,
        )} s, so the cap could not be checked.`
      : `\`maxBackgroundSubagents\` allows ${opts.cap} background subagent${
          opts.cap === 1 ? "" : "s"
        } at once, ${opts.running} ${opts.running === 1 ? "is" : "are"} running now, and this ${
          batch ? "batch" : "dispatch"
        } would start ${opts.requested} more.`
  if (opts.everyDispatch) {
    return (
      `Background dispatch refused. ${why} ${what} ` +
      `Every subagent runs in the background on this opencode, so keep working and dispatch ` +
      `it later: a running subagent's result arrives as a new message when it goes idle. ` +
      `Do not sleep or poll for room.`
    )
  }
  return (
    `Background dispatch refused. ${why} ${what} ` +
    `Run this work in the foreground instead (omit \`background\`), which is never capped, ` +
    `or keep working and dispatch it later: a running subagent's result arrives as a new ` +
    `message when it finishes. Do not sleep or poll for room.`
  )
}

export function formatBackgroundRunningLine(others: number, dispatched: number): string {
  const total = others + dispatched
  const including = dispatched === 1 ? "this one" : `the ${dispatched} just started`
  return `\n\nBackground subagents running now: ${total} (including ${including}).`
}

/**
 * What the plugin last decided about background subagents on this host, for
 * `/claude-code-doctor`. Recorded rather than recomputed because the gate is
 * read off opencode's live tool registry while a turn plans its proxy tools,
 * and the doctor answers without a turn.
 */
export interface BackgroundSubagentGate {
  /** Whether background subagents run here and the two tools are registered. */
  supported: boolean
  /** Which opencode major that model serves. */
  hostApi: "v1" | "v2"
  /**
   * Every subagent runs in the background and none can be asked for in the
   * foreground: opencode 2.3.0 and later (h #g321). `background` is not
   * offered then, because there is nothing to choose.
   */
  everyDispatch?: boolean
  /** The opencode version the decision was read off, when it was known. */
  hostVersion?: string
  /** Whether opencode's live tool registry answered at all. */
  registryResolved: boolean
  /** `Date.now()` of the read. */
  at: number
}

let lastGate: BackgroundSubagentGate | undefined

export function recordBackgroundSubagentGate(
  gate: Omit<BackgroundSubagentGate, "at">,
  now = Date.now(),
): void {
  lastGate = { ...gate, at: now }
}

/** Read-only copy, or undefined when no turn has planned its tools yet. */
export function snapshotBackgroundSubagentGate(): BackgroundSubagentGate | undefined {
  return lastGate ? { ...lastGate } : undefined
}

/** One Claude conversation's background-task bookkeeping, for the doctor. */
export interface BackgroundTaskLedger {
  sessionKey: string
  collected: string[]
  cancelled: string[]
}

/**
 * Every conversation this process has collected or cancelled a background task
 * for. Read-only: it copies the sets and touches no ledger, the same contract
 * `snapshotActiveProcesses` and `snapshotPendingProxyCalls` hold. Task ids are
 * opencode session ids, which the model was already handed and which the
 * doctor already prints as session affinities, so nothing secret is added.
 */
export function snapshotBackgroundTasks(): BackgroundTaskLedger[] {
  const keys = new Set([...collected.keys(), ...cancelled.keys()])
  return [...keys].map((sessionKey) => ({
    sessionKey,
    collected: [...(collected.get(sessionKey)?.keys() ?? [])],
    cancelled: [...(cancelled.get(sessionKey) ?? [])],
  }))
}

function readTaskId(input: Record<string, unknown>): string | null {
  const raw = input.task_id ?? input.taskId ?? input.sessionID
  if (typeof raw !== "string") return null
  const id = raw.trim()
  return id.length > 0 ? id : null
}

/**
 * The subagent sessions a `task` or `task_batch` input sends a follow-up to:
 * every `task_id` it names, in order, without repeats. On opencode 2 the
 * plugin's `task_id` becomes `sessionID` only on the way out
 * (`src/host-tools.ts`), so the input here always has the plugin's spelling;
 * `readTaskId` reads the other two as well.
 */
export function followUpTaskIds(toolName: string, input: Record<string, unknown>): string[] {
  const items =
    toolName === "task"
      ? [input]
      : toolName === "task_batch" && Array.isArray(input.tasks)
        ? input.tasks.filter(
            (task): task is Record<string, unknown> => !!task && typeof task === "object",
          )
        : []
  const ids = new Set<string>()
  for (const item of items) {
    const id = readTaskId(item)
    if (id) ids.add(id)
  }
  return [...ids]
}

/**
 * The parent check a follow-up needs on opencode 1.x (h #g355), or null to
 * let the call through. opencode 1.19.4's `task` tool looks a `task_id` up
 * and prompts that session whatever its parent (read out of the binary: no
 * parent check, and an id it cannot find starts a fresh child instead), so a
 * follow-up to a running background child, which the notes now tell Claude
 * to send, could reach another conversation's session. opencode 2 refuses
 * that itself (`Session ... is not a child of the current session`, 2.2.7 and
 * 2.5.1), so this is registered on opencode 1.x only, and only on a host that
 * runs background subagents, where the collect/cancel pair already holds the
 * same rule. Fails closed exactly like `task_status` and `task_cancel`: with
 * no opencode session id nothing can be checked, so nothing is sent.
 */
export async function refuseForeignFollowUp(
  toolName: string,
  input: Record<string, unknown>,
  callerSessionId: string | undefined,
): Promise<string | null> {
  const ids = followUpTaskIds(toolName, input)
  if (ids.length === 0) return null
  const batch = toolName === "task_batch"
  const notSent = batch ? "none of this batch's tasks were started" : "nothing was sent"
  if (!callerSessionId || callerSessionId === "default") {
    return (
      `Cannot check that task_id ${ids[0]} belongs to this conversation (this` +
      ` turn has no opencode session id), so ${notSent}. Omit task_id to start` +
      " a fresh subagent."
    )
  }
  const parents = await Promise.all(ids.map((id) => fetchSessionParentId(id)))
  const foreign = ids.filter((_, index) => parents[index] !== callerSessionId)
  if (foreign.length === 0) return null
  log.notice("follow-up to a session that is not this conversation's subagent refused", {
    toolName,
    taskId: foreign[0]!,
    refused: foreign.length,
  })
  return (
    `task_id ${foreign[0]} is not a subagent of this conversation, so ${notSent}.` +
    " Pass the id a dispatch this conversation itself made, or omit task_id to" +
    " start a fresh subagent."
  )
}

const MISSING_TASK_ID =
  "task_id is required: pass the background subagent's own opencode session" +
  ' id, from the `<task id="...">` envelope on opencode 1.x or the' +
  " `sessionID` the background dispatch reported on opencode 2."

/**
 * Whether this conversation is allowed to touch that session. It fails
 * CLOSED: when the turn never learned its opencode id (`undefined`, or the
 * `"default"` affinity bucket, as in direct AI-SDK use), the parent cannot be
 * checked, and letting the call through would let the model inspect or abort
 * any session id it names. A background task only exists under a real
 * opencode session, so refusing there costs nothing.
 */
async function guardParent(
  taskId: string,
  callerSessionId: string | undefined,
): Promise<string | null> {
  if (!callerSessionId || callerSessionId === "default") {
    return (
      `Cannot check that task_id ${taskId} belongs to this conversation (this` +
      " turn has no opencode session id), so it is not inspected or cancelled."
    )
  }
  const parent = await fetchSessionParentId(taskId)
  if (parent === callerSessionId) return null
  return (
    `task_id ${taskId} is not a subagent of this conversation, so it cannot` +
    " be inspected or cancelled from here. Use the session id from a" +
    " background dispatch this conversation itself made."
  )
}

/**
 * Whether the child is still working.
 *
 * `fetchSessionRunState` is authoritative when it answers, but it cannot
 * answer on opencode 2: V2's all-sessions run-state map is `session.active`,
 * and the `SessionDomain` a plugin is handed there does not include it (read
 * off `@opencode/plugin@2.0.16`). So `unknown` falls back to the transcript,
 * where an assistant message without `time.completed` is one still streaming.
 * `idle` stays authoritative in the other direction: an interrupted turn
 * leaves an assistant message that never completed, and calling that "running"
 * would park the model on a task nothing will finish.
 */
export function isBackgroundTaskRunning(
  runState: SessionRunState,
  replies: SessionReply[],
): boolean {
  if (runState === "busy") return true
  if (runState === "idle") return false
  const reply = lastAssistantReply(replies)
  return reply !== undefined && !reply.completed && reply.error === undefined
}

/** One reply's text, or "" when the subagent produced none. */
function lastAssistantReply(replies: SessionReply[]): SessionReply | undefined {
  for (let index = replies.length - 1; index >= 0; index--) {
    const reply = replies[index]!
    if (reply.role === "assistant") return reply
  }
  return undefined
}

export interface BackgroundTaskToolOptions {
  sessionKey: string
  /** The opencode session this Claude conversation is serving. */
  callerSessionId: string | undefined
}

/**
 * Answer `task_status`. Non-blocking on purpose: opencode's own background
 * prose tells the model not to poll, and a blocking collect here would undo
 * the whole point of dispatching in the background. One call reports the state
 * now, and says what to do with it.
 */
export async function collectBackgroundTask(
  input: Record<string, unknown>,
  options: BackgroundTaskToolOptions,
): Promise<ProxyToolResult> {
  const taskId = readTaskId(input)
  if (!taskId) return { kind: "error", message: MISSING_TASK_ID }

  const refused = await guardParent(taskId, options.callerSessionId)
  if (refused) return { kind: "error", message: refused }

  const replies = await fetchSessionReplies(taskId)
  if (replies === undefined) {
    return {
      kind: "error",
      message:
        `Could not read background task ${taskId} from opencode. It may have` +
        " been deleted, or this opencode build does not expose the session" +
        " transcript. The completion notification is still the primary" +
        " delivery path: end your turn and wait for it.",
    }
  }

  const runState = await fetchSessionRunState(taskId)
  if (isBackgroundTaskRunning(runState, replies)) {
    return {
      kind: "text",
      text:
        `<task id="${taskId}" state="running">\nStill working. Do not call` +
        " this again in a loop: when it finishes opencode delivers the" +
        " result to this conversation on its own. End your turn, or work on" +
        " something that does not overlap it.\n</task>",
    }
  }

  const reply = lastAssistantReply(replies)
  if (!reply) {
    return {
      kind: "text",
      text:
        `<task id="${taskId}" state="unknown">\nopencode has no assistant` +
        " reply for this task yet and it is not running. It may still be" +
        " starting up.\n</task>",
    }
  }

  const round = replyRound(replies)
  if (reply.error) {
    markCollected(options.sessionKey, taskId, round)
    return {
      kind: "text",
      isError: true,
      text: `<task id="${taskId}" state="error">\n${reply.error}\n</task>`,
    }
  }

  if (hasCollectedBackgroundTask(options.sessionKey, taskId, round)) {
    return {
      kind: "text",
      text:
        `<task id="${taskId}" state="completed">\nAlready delivered to this` +
        " conversation earlier (by this tool or by opencode's completion" +
        " notification). Scroll back for the result rather than collecting" +
        " it again.\n</task>",
    }
  }

  markCollected(options.sessionKey, taskId, round)
  log.info("collected background subagent result", {
    sessionKey: options.sessionKey,
    taskId,
    textLength: reply.text.length,
  })
  return {
    kind: "text",
    text:
      `<task id="${taskId}" state="completed">\n<task_result>\n` +
      `${reply.text || "(the subagent produced no text)"}\n` +
      "</task_result>\n</task>",
  }
}

/** Answer `task_cancel`: stop the child session and say whether it stopped. */
export async function cancelBackgroundTask(
  input: Record<string, unknown>,
  options: BackgroundTaskToolOptions,
): Promise<ProxyToolResult> {
  const taskId = readTaskId(input)
  if (!taskId) return { kind: "error", message: MISSING_TASK_ID }

  const refused = await guardParent(taskId, options.callerSessionId)
  if (refused) return { kind: "error", message: refused }

  const running = isBackgroundTaskRunning(
    await fetchSessionRunState(taskId),
    (await fetchSessionReplies(taskId)) ?? [],
  )
  const aborted = await abortSession(taskId)
  if (!aborted) {
    return {
      kind: "error",
      message:
        `Could not cancel background task ${taskId}: opencode did not accept` +
        " the abort. It may have already finished, or this opencode build" +
        " does not expose session abort.",
    }
  }
  // A cancelled task will never deliver, so nothing must later claim it was
  // already delivered.
  collected.get(options.sessionKey)?.delete(taskId)
  mark(cancelled, options.sessionKey, taskId)
  log.info("cancelled background subagent", {
    sessionKey: options.sessionKey,
    taskId,
    wasRunning: running,
  })
  return {
    kind: "text",
    text:
      `<task id="${taskId}" state="cancelled">\n` +
      (running
        ? "Stopped. No completion notification will arrive for it."
        : "It was not running when the cancel was sent, so nothing was" +
          " interrupted. No completion notification will arrive for it.") +
      "\n</task>",
  }
}
