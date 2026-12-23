/**
 * The TUI half of the package: a `Subagents` section at the bottom of
 * opencode's session sidebar listing the current session's subagents, running
 * first, each with a spinner (or ✓ / ✗), its agent type, its task description,
 * a `bg` marker for background ones, a muted line saying what it really runs
 * as with its spend so far (`sonnet-5.5 · high · alpha · $0.42`), and
 * while it runs a progress line (`▰▰▰▱▱▱▱▱▱▱  45s/~2m10s · read`).
 * Clicking a row opens that subagent's session; opencode's own `up` key goes
 * back to the parent. Under a row that runs work of its own, a click on
 * `▾ +N more` lists all of it in place and `▴ show less` folds it (h #g333).
 *
 * Above it, under a `Main Progress` heading, the same line for the session on
 * screen while its turn runs and for a moment after it ends (h #g246). The
 * bar is a todo list's fraction when the session has one, else the turn's
 * elapsed over the total its agent and model's own recorded turns predict,
 * with the band that prediction carries (`src/turn-model.ts` over
 * `src/turn-history.ts`, h #g247, h #g251), else nothing; the rest is
 * elapsed, calls and the running tool. `src/progress-line.ts` decides all of
 * it.
 *
 * Below it, in the same slot, an `Accounts` section: one line per account
 * this install runs, from the first draw (h #g248): its current usage reading
 * (`appical · 5h 72% · resets 18:00`) from the store the server half writes
 * on every `rate_limit_event`, or its plan tier and `no reading yet` until
 * one arrives (`src/account-usage.ts`, laid out by `src/account-sidebar.ts`,
 * h #g244). It shares the slot rather than claiming a second one, so neither
 * major has a second registration to accept. An API-key account configured
 * in `apiCredits` shows what it has left of its API credit there, or what it
 * spent (`api · $72.36 of $100 left · resets 01-03`, from `src/api-credit.ts`'s
 * store, laid out by `src/api-credit-sidebar.ts`, h #g343, h #g358).
 *
 * Always on: there is no option. One module serves both majors (h #g234):
 *
 *   - opencode 1.x loads TUI plugins from `tui.json`'s `plugin` list, never
 *     from `opencode.json`'s, resolves a package to `exports["./tui"]`, and
 *     wants a default export `{ id, tui }` with no `server`.
 *   - opencode 2.x resolves the SAME `plugins` entry it already has
 *     (`<repo>/dist`) to `<dir>/tui`, and wants `{ id, setup }`. 1.x ignores a
 *     `setup` key and 2.x a `tui` key, so the default export carries both.
 *
 * Everything that decides WHAT to show lives in `src/subagent-sidebar.ts`
 * and `src/progress-line.ts` (pure, tested). Each major gets a thin adapter
 * that gathers those modules' inputs from its own TUI state and supplies its
 * own theme colours; the sections themselves are drawn by one renderer.
 * Nothing in here may throw into the host or log: on the TUI's own thread
 * stderr is the screen (h #g193), so every failure degrades to drawing less.
 */
import { RGBA } from "@opentui/core"
import { createElement, createTextNode, effect, insert, insertNode, setProp } from "@opentui/solid"
import { createMemo, createSignal, onCleanup } from "solid-js"
import {
  SIDEBAR_ROW_WIDTH,
  SPINNER_FRAMES,
  childrenFromJobs,
  clickTarget,
  collapsedSummary,
  completionsIn,
  createNestedExpansion,
  createShellMemory,
  deriveSubagentRows,
  layoutNestedLine,
  layoutRow,
  nestedLineClick,
  nestedLines,
  partChildID,
  shellsFromJobs,
  type ChildRunState,
  type ClickTarget,
  type ChildSessionInput,
  type CompletionInput,
  type JobInput,
  type LineClick,
  type NestedLine,
  type NestedSessionInput,
  type ObservedShell,
  type Segment,
  type ShellInput,
  type SidebarInput,
  type SubagentRow,
  type TaskPartInput,
} from "./subagent-sidebar.js"
import { createShellViewOpener } from "./sidebar-click.js"
import {
  createFillMemory,
  createStatusWatch,
  floorByChildren,
  layoutProgressLine,
  liveOutput,
  measureProgress,
  rowProgress,
  sessionProgress,
  turnMessages,
  type ProgressMeasure,
  type ProgressMessage,
  type ProgressSource,
  type ProgressToolCall,
  type ProgressView,
} from "./progress-line.js"
import { createSpawnRecordReader, type SpawnRecord } from "./spawn-record-store.js"
import { createTurnHistoryReader, promptChars, sessionTag, turnHistoryKey, type TurnHistory } from "./turn-history.js"
import { buildTurnModel, type TurnModel } from "./turn-model.js"
import { createTurnProgressReader, type TurnProgress } from "./turn-progress-store.js"
import {
  createAccountUsageReader,
  type AccountUsage,
  type KnownAccounts,
  type LoginExpiries,
} from "./account-usage.js"
import { accountUsageLines, type AccountUsageLine } from "./account-sidebar.js"
import { createApiCreditReader, type ApiCreditFigures } from "./api-credit.js"
import { createAccountFundsReader, type ExtraUsageReading } from "./account-funds.js"
import { TOAST_DURATION_MS, TOAST_TITLE, createNoticeToaster } from "./plugin-notice.js"

export const SUBAGENTS_TUI_PLUGIN_ID = "opencode-claude-code-plugin.subagents"

/** After opencode 1.x's own sidebar sections (files is 500). */
const SECTION_ORDER = 900
const SPINNER_INTERVAL_MS = 100
/** How often the spawn records and the finished rows' fade are rechecked. */
const REFRESH_INTERVAL_MS = 1500
/** The refresh while something runs: the progress lines' elapsed moves by the second. */
const PROGRESS_TICK_MS = 1000
/** The spinner counter wraps here, a multiple of the spinner's frame count, so it never skips at the wrap. */
const FRAME_WRAP = SPINNER_FRAMES.length * 600

/** The tool names a subagent dispatch has: `task` on 1.x, `subagent` on 2.x. */
const TASK_TOOLS = new Set(["task", "subagent"])
/** The tool names that run a shell command: `shell` on 2.x, `bash` as 1.x named it. */
const SHELL_TOOLS = new Set(["shell", "bash"])

type Color = RGBA

/** The colours the section paints with, whatever theme shape the host has. */
export interface SidebarColors {
  text: Color
  muted: Color
  spinner: Color
  done: Color
  /** An account's level under the warning threshold, `ok` included: the success colour at full strength (h #g248). */
  ok: Color
  error: Color
  /** The effort on a row's second line: the theme's warning colour. */
  effort: Color
  effortFaded: Color
  hover: Color
  /** A bar's filled cells: the theme's success colour. */
  barDone: Color
  /**
   * An estimate's cells covered at the estimate but not past the band's far
   * end: the success colour faded toward muted, like a finished row's ✓.
   */
  barLikely: Color
  /**
   * The track an estimate covers if the turn ends at the band's near end:
   * muted with a little of the success colour, brighter than the rest.
   */
  barBand: Color
  /** The track still to go: the muted colour pulled toward the background. */
  barTrack: Color
  /** `2/4`: the text colour, drawn bold; an estimate's `1m02s/~2m30s` takes it unbolded. */
  fraction: Color
  /** The tool running now: the theme's info colour. */
  tool: Color
  /** A subagent's spend so far: the theme's secondary colour. */
  cost: Color
  /** An account's plan tier, on a line with no reading yet: the secondary colour, like the spend. */
  tier: Color
  /**
   * When an account's window resets: the info colour, like the running tool,
   * so the time reads apart from the level beside it (h #g248).
   */
  reset: Color
}

/**
 * Which colour each segment role takes. A `Record` over the role union, so a
 * role added to `Segment` without a colour here fails the typecheck rather
 * than drawing muted by accident.
 */
const ROLE_COLOR: Record<Segment["role"], keyof SidebarColors> = {
  spinner: "spinner",
  done: "done",
  ok: "ok",
  error: "error",
  agent: "text",
  description: "text",
  muted: "muted",
  effort: "effort",
  "effort-faded": "effortFaded",
  "bar-done": "barDone",
  "bar-likely": "barLikely",
  "bar-band": "barBand",
  // Past every recorded turn: the warning colour, which the effort already takes.
  "bar-over": "effort",
  "bar-track": "barTrack",
  fraction: "fraction",
  estimate: "fraction",
  "estimate-over": "effort",
  tool: "tool",
  cost: "cost",
  tier: "tier",
  reset: "reset",
  // What a nested control line does: the accent the spinner takes, so it reads apart from the muted words.
  toggle: "spinner",
}

/** What one major has to supply; the renderer below does everything else. */
interface SidebarHost {
  colors(): SidebarColors
  /** The inputs for one parent session, minus the clock and the records. */
  gather(
    parentID: string,
  ): Pick<SidebarInput, "children" | "parts" | "completions" | "shells" | "nested" | "status" | "stoppedAt" | "cost">
  /** A session's own messages and todo list, what its progress line is measured from. */
  progress(sessionID: string): ProgressSource
  /** What a click on a row or a nested line opens (h #g328): a session, or a shell's output. */
  open(target: ClickTarget): void
}

function attempt<T>(fn: () => T, fallback: T): T {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/**
 * `a` moved `weight` of the way to `b`, so a finished glyph reads as muted.
 * Works in whatever scale the host's RGBA uses, because it only ever hands
 * the class back values it read from the same class.
 */
function mix(a: Color, b: Color, weight: number): Color {
  return attempt(
    () =>
      RGBA.fromValues(
        a.r + (b.r - a.r) * weight,
        a.g + (b.g - a.g) * weight,
        a.b + (b.b - a.b) * weight,
        a.a,
      ),
    a,
  )
}

function sameColor(a: Color, b: Color): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a
}

/**
 * The hover background on opencode 2's sidebar, which is drawn on
 * `background.raised.base`: one step up from it, the way opencode hovers a
 * list on a raised surface (its dialogs hover at `raised.high`, h #g329). The
 * panel colour itself drew no highlight at all, and so does the theme's own
 * `background.action.primary.hovered`, which is that same colour on the base
 * surface. Not `background.action.primary.focused`, the colour opencode's own
 * lists give the row under the pointer: on a theme migrated from opencode 1
 * it is the theme's primary colour, and opencode swaps a focused row's text
 * colour to match while these rows keep theirs.
 */
function panelHover(theme: V2Context["theme"]): Color {
  const panel = theme.background.raised.base
  const step = [theme.background.raised.high, theme.background.raised.max].find(
    (color) => color && !sameColor(color, panel),
  )
  return step ?? attempt(() => theme.increase?.(panel), undefined) ?? panel
}

function roleColor(colors: SidebarColors, role: Segment["role"]): Color {
  return colors[ROLE_COLOR[role] ?? "muted"]
}

const EMPTY_SOURCE: ProgressSource = { messages: [], todos: [] }

/**
 * What one sidebar shows for its session: the rows, each running row's line,
 * what runs under each row (h #g327), and the session's own line.
 */
interface SidebarView {
  /** The session the sidebar is drawn for; a click target is decided against it. */
  sessionID?: string
  rows: SubagentRow[]
  lines: Map<string, ProgressView>
  nested: Map<SubagentRow, NestedLine[]>
  progress?: ProgressView
}

const EMPTY_VIEW: SidebarView = { rows: [], lines: new Map(), nested: new Map() }

/**
 * The sections, their clocks and the store readers, for one host. Returns
 * the slot renderer and a disposer.
 */
function createSidebar(host: SidebarHost) {
  const [frame, setFrame] = createSignal(0)
  const [now, setNow] = createSignal(Date.now())
  const records = createSpawnRecordReader()
  let recordMap: Map<string, SpawnRecord> = attempt(() => records.read(), new Map())
  // How long turns of each agent and model took before (h #g247), what the
  // bar is drawn from when the session has no todo list. The server half
  // writes it at every served `result`.
  const history = createTurnHistoryReader()
  let historyMap: TurnHistory = attempt(() => history.read(), new Map())
  // The model over the whole store (src/turn-model.ts, h #g251), built once
  // per change to it because that is when its calibration is fitted, then
  // read once per line per tick.
  let turnModel: TurnModel | undefined = attempt(() => buildTurnModel(historyMap), undefined)
  // What each running turn has generated so far, which only the server half
  // sees: it writes the total as each API call ends (h #g251). Read on the
  // second hand like the others; the clock re-derives the lines.
  const liveProgress = createTurnProgressReader()
  let progressMap: Map<string, TurnProgress> = attempt(() => liveProgress.read(), new Map())
  const [recordVersion, setRecordVersion] = createSignal(0)
  // What the TUI itself remembers about each session's status (h #g246): when
  // it first saw a run and when it saw the stop, for the one line whose turn
  // no message dates and for the linger after a turn.
  const watch = createStatusWatch()
  // And the fill each bar has reached this turn, so an estimate's bar never
  // steps back while its total rises.
  const fills = createFillMemory()
  // The `Accounts` lines (h #g244): every account's last usage reading, from
  // the store the server half writes on each `rate_limit_event`, and the
  // accounts it registered there at startup (h #g248). Their own clock value,
  // so a tick that only rechecks the readings does not re-derive the subagent
  // rows, which walk the session's messages.
  const usageReader = createAccountUsageReader()
  const [usage, setUsage] = createSignal<AccountUsage>(attempt(() => usageReader.read(), new Map()))
  const [known, setKnown] = createSignal<KnownAccounts>(attempt(() => usageReader.known(), new Map()))
  const [logins, setLogins] = createSignal<LoginExpiries>(attempt(() => usageReader.logins(), new Map()))
  // What an API-key account has left of its monthly API credit (`apiCredits`,
  // h #g343), from the store the server half writes; one `stat` per tick.
  const creditReader = createApiCreditReader()
  const [credits, setCredits] = createSignal<ApiCreditFigures>(attempt(() => creditReader.read(), new Map()))
  // Each account's paid extra usage (`showExtraUsage`, h #g342), which the
  // server half reads from Claude's usage endpoint; the TUI reads only the
  // file. A missing file (the option off) costs one `stat` a tick.
  const fundsReader = createAccountFundsReader()
  const [extra, setExtra] = createSignal<ReadonlyMap<string, ExtraUsageReading>>(
    attempt(() => fundsReader.read().extra, new Map()),
  )
  const [usageNow, setUsageNow] = createSignal(Date.now())
  // Which rows' nested lists are unfolded (h #g333), per session drawn for,
  // and the signal a click bumps so the section redraws at once rather than
  // on the next tick.
  const expansion = createNestedExpansion()
  const [expansionVersion, setExpansionVersion] = createSignal(0)

  // One spinner clock and one refresh clock for every mounted section, each
  // running only while something needs it: nothing ticks while no subagent is
  // listed, and the spinner stops the moment the last one finishes.
  const sectionsRunning = new Set<symbol>()
  const sectionsShowing = new Set<symbol>()
  // Every mounted sidebar, whatever it shows: a usage reading arrives with no
  // event the TUI can see, so the one `stat` that finds it runs while a
  // sidebar is on screen, and nothing runs once none is.
  const sectionsMounted = new Set<symbol>()
  let spinner: ReturnType<typeof setInterval> | undefined
  let refresh: ReturnType<typeof setInterval> | undefined
  let refreshPeriod = 0
  const refreshTick = () => {
    if (sectionsShowing.size > 0) {
      const next = attempt(() => records.read(), recordMap)
      const nextHistory = attempt(() => history.read(), historyMap)
      if (next !== recordMap || nextHistory !== historyMap) {
        if (nextHistory !== historyMap) turnModel = attempt(() => buildTurnModel(nextHistory), turnModel)
        recordMap = next
        historyMap = nextHistory
        setRecordVersion((value) => value + 1)
      }
      progressMap = attempt(() => liveProgress.read(), progressMap)
      setNow(Date.now())
    }
    // The reader hands back the same map while the file is unchanged, and
    // the clock moves once a minute (a reset is shown to the minute), so
    // an idle tick re-lays nothing out.
    setUsage(attempt(() => usageReader.read(), usage()))
    setKnown(attempt(() => usageReader.known(), known()))
    setLogins(attempt(() => usageReader.logins(), logins()))
    setCredits(attempt(() => creditReader.read(), credits()))
    setExtra(attempt(() => fundsReader.read().extra, extra()))
    const minute = Math.floor(Date.now() / 60_000) * 60_000
    if (minute !== usageNow()) setUsageNow(minute)
  }
  const syncClocks = () => {
    if (sectionsRunning.size > 0 && !spinner) {
      spinner = setInterval(() => setFrame((value) => (value + 1) % FRAME_WRAP), SPINNER_INTERVAL_MS)
    } else if (sectionsRunning.size === 0 && spinner) {
      clearInterval(spinner)
      spinner = undefined
    }
    const wanted = sectionsShowing.size > 0 || sectionsMounted.size > 0
    // While something runs the refresh is also the progress lines' second
    // hand; otherwise it is the slower recheck of the records and the fades.
    const period = sectionsRunning.size > 0 ? PROGRESS_TICK_MS : REFRESH_INTERVAL_MS
    if (wanted && (!refresh || refreshPeriod !== period)) {
      if (refresh) clearInterval(refresh)
      refreshPeriod = period
      refresh = setInterval(refreshTick, period)
    } else if (!wanted && refresh) {
      clearInterval(refresh)
      refresh = undefined
      refreshPeriod = 0
    }
  }

  const progressOf = (sessionID: string): ProgressSource =>
    attempt(() => host.progress(sessionID), EMPTY_SOURCE)

  /**
   * A running line's estimate (h #g247, h #g250, h #g251): the session's
   * recorded agent and model name the key, the turn's prompt length and the
   * effort weight its record, the session's own earlier turns are its
   * session level, its tool calls and the output the server half saw it
   * generate condition it beside the elapsed, its running foreground
   * subagents floor it, and the fill and the band are held so nothing on the
   * bar steps back within the turn. No spawn record, or too little record
   * for the key and its agent's other models, is no estimate, and the line
   * then draws no bar.
   */
  const estimateFor = (
    sessionID: string,
    measure: ProgressMeasure,
    view: ProgressView,
    agentFallback?: string,
    children: readonly ProgressView[] = [],
  ): ProgressView => {
    if (view.state !== "running" || !turnModel) return view
    const record = recordMap.get(sessionID)
    if (!record?.model) return view
    const tag = sessionTag(sessionID)
    const estimate = turnModel.estimate(turnHistoryKey(record.agent ?? agentFallback, record.model), {
      elapsedMs: view.elapsedMs,
      chars: measure.chars,
      effort: record.effort,
      calls: measure.calls,
      out: liveOutput(tag ? progressMap.get(tag) : undefined, measure.startedAt),
      session: tag,
      now: Date.now(),
    })
    if (!estimate) return view
    const turn = measure.startedAt ?? 0
    return { ...view, estimate: fills.holdEstimate(sessionID, turn, floorByChildren(estimate, view.elapsedMs, children)) }
  }

  const deriveView = (sessionID: string): SidebarView => {
    recordVersion()
    expansionVersion()
    // The clock signal is what re-runs this every second; the time itself is
    // read fresh, because a change in the host's store re-runs it between
    // ticks too, when the signal can be a tick stale.
    now()
    const clock = Date.now()
    const gathered = host.gather(sessionID)
    const rows = deriveSubagentRows({
      ...gathered,
      record: (id) => recordMap.get(id),
      sessionID,
      now: clock,
    })
    // A row that finished, folded back to one row or left the list starts
    // folded if it ever has work under it again.
    attempt(() => expansion.prune(sessionID, rows), undefined)
    const lines = new Map<string, ProgressView>()
    const nested = new Map<SubagentRow, NestedLine[]>()
    for (const row of rows) {
      const expanded = row.sessionID ? expansion.expanded(sessionID, row.sessionID) : false
      const under = attempt(() => nestedLines(row, clock, { expanded }), [] as NestedLine[])
      if (under.length > 0) nested.set(row, under)
    }
    // The running foreground children's lines: the session's turn waits in
    // their `task` calls, so it cannot end before they do. A row that runs
    // only for the work under it has no turn of its own to measure: its
    // nested lines say what runs.
    const waitedOn: ProgressView[] = []
    for (const row of rows) {
      if (row.state !== "running" || !row.sessionID || row.waiting) continue
      const measure = measureProgress(progressOf(row.sessionID))
      const line = estimateFor(row.sessionID, measure, rowProgress(measure, { started: row.started, now: clock }), row.agent)
      lines.set(row.sessionID, line)
      if (!row.background) waitedOn.push(line)
    }
    const status = gathered.status(sessionID)
    const memory = watch.observe(sessionID, status, clock)
    const measure = measureProgress(progressOf(sessionID))
    const session = sessionProgress(measure, {
      status,
      busySince: memory.busySince,
      stoppedAt: gathered.stoppedAt(sessionID) ?? memory.stoppedAt,
      now: clock,
    })
    const progress = session ? estimateFor(sessionID, measure, session, undefined, waitedOn) : undefined
    return { sessionID, rows, lines, nested, progress }
  }

  const styled = (segment: Segment): OpentuiNode => {
    // The fraction is the one bold piece; `b` is a text chunk like `span`.
    const span = createElement(segment.role === "fraction" ? "b" : "span")
    insertNode(span, createTextNode(segment.text))
    effect(() => setProp(span, "style", { fg: roleColor(host.colors(), segment.role) }))
    return span
  }

  /** One progress line; only the spinner glyph follows the spinner clock, the bar moves with the second hand. */
  const buildProgressLine = (view: ProgressView, lead: "glyph" | "indent"): OpentuiNode => {
    const line = createElement("text")
    setProp(line, "wrapMode", "none")
    const layout = layoutProgressLine(view, lead, SIDEBAR_ROW_WIDTH)
    layout.lead.forEach((segment, index) => {
      if (index === 0 && lead === "glyph" && view.state === "running") {
        const span = createElement("span")
        insert(span, () => SPINNER_FRAMES[frame() % SPINNER_FRAMES.length])
        effect(() => setProp(span, "style", { fg: roleColor(host.colors(), segment.role) }))
        insertNode(line, span)
      } else {
        insertNode(line, styled(segment))
      }
    })
    for (const segment of layout.bar) insertNode(line, styled(segment))
    for (const segment of layout.tail) insertNode(line, styled(segment))
    return line
  }

  /** A glyph that follows the spinner clock while its row runs. */
  const spinnerSpan = (role: Segment["role"]): OpentuiNode => {
    const span = createElement("span")
    insert(span, () => SPINNER_FRAMES[frame() % SPINNER_FRAMES.length])
    effect(() => setProp(span, "style", { fg: roleColor(host.colors(), role) }))
    return span
  }

  /**
   * What a click does (h #g328, h #g333): open a session or a shell's output
   * through the host, or unfold or fold a row's nested list, which is this
   * sidebar's own state. The fold is applied once the click has been handled,
   * because it replaces the very line that was clicked.
   */
  const act = (click: LineClick, viewed: string | undefined) => {
    if (click.kind === "expand" || click.kind === "fold") {
      if (!viewed) return
      queueMicrotask(() =>
        attempt(() => {
          expansion.set(viewed, click.rowID, click.kind === "expand")
          setExpansionVersion((value) => value + 1)
        }, undefined),
      )
      return
    }
    host.open(click)
  }

  /**
   * Makes a box do its click when clicked, and light up under the pointer.
   * Nothing for no click, so a line that does nothing does not look as if it
   * would.
   */
  const clickable = (box: OpentuiNode, click: LineClick | undefined, viewed: string | undefined) => {
    if (!click) return
    setProp(box, "onMouseDown", () => attempt(() => act(click, viewed), undefined))
    setProp(box, "onMouseOver", () =>
      attempt(() => setProp(box, "backgroundColor", host.colors().hover), undefined),
    )
    setProp(box, "onMouseOut", () =>
      attempt(() => setProp(box, "backgroundColor", "transparent"), undefined),
    )
  }

  /**
   * One line under a row (h #g327), in a box of its own: a nested subagent
   * opens its session, a nested shell its output (h #g328), and a control
   * line unfolds, folds or opens the row it is under (h #g333).
   */
  const buildNestedLine = (line: NestedLine, row: SubagentRow, viewed: string | undefined): OpentuiNode => {
    const box = createElement("box")
    const text = createElement("text")
    setProp(text, "wrapMode", "none")
    layoutNestedLine(line, SIDEBAR_ROW_WIDTH).forEach((segment, index) => {
      // The glyph follows the lead.
      if (index === 1 && line.row?.state === "running") insertNode(text, spinnerSpan(segment.role))
      else insertNode(text, styled(segment))
    })
    insertNode(box, text)
    clickable(box, nestedLineClick(line, row, viewed), viewed)
    return box
  }

  const buildRow = (
    row: SubagentRow,
    viewed: string | undefined,
    progress: ProgressView | undefined,
    nested: NestedLine[] = [],
  ): OpentuiNode => {
    const box = createElement("box")
    const layout = layoutRow(row, SIDEBAR_ROW_WIDTH)
    const first = createElement("text")
    setProp(first, "wrapMode", "none")
    layout.first.forEach((segment, index) => {
      const span = createElement("span")
      if (index === 0 && row.state === "running") {
        insert(span, () => SPINNER_FRAMES[frame() % SPINNER_FRAMES.length])
      } else {
        insertNode(span, createTextNode(segment.text))
      }
      effect(() => setProp(span, "style", { fg: roleColor(host.colors(), segment.role) }))
      insertNode(first, span)
    })
    insertNode(box, first)
    if (layout.second.length > 0) {
      // One line of spans, like the first, so the effort and the spend can
      // take their own colours.
      const second = createElement("text")
      setProp(second, "wrapMode", "none")
      for (const segment of layout.second) insertNode(second, styled(segment))
      insertNode(box, second)
    }
    if (progress) insertNode(box, attempt(() => buildProgressLine(progress, "indent"), createElement("box")))
    clickable(box, clickTarget(row, viewed), viewed)
    if (nested.length === 0) return box
    // The nested lines sit beside the row's box, not in it, so a click on a
    // nested line opens what that line names and never the row's as well.
    const group = createElement("box")
    insertNode(group, box)
    for (const line of nested) insertNode(group, attempt(() => buildNestedLine(line, row, viewed), createElement("box")))
    return group
  }

  const buildHeading = (label: string): OpentuiNode => {
    const title = createElement("text")
    const bold = createElement("b")
    insertNode(bold, createTextNode(label))
    insertNode(title, bold)
    effect(() => setProp(title, "fg", host.colors().text))
    return title
  }

  const buildSection = (
    view: SidebarView,
    expanded: () => boolean,
    setExpanded: (next: (value: boolean) => boolean) => boolean,
  ): OpentuiNode => {
    const list = view.rows
    const section = createElement("box")
    // Heading, styled like opencode 1.x's own MCP and Todo sections: a bold
    // title, and with more than two rows a caret that folds the list away
    // behind a one-line summary.
    const header = createElement("box")
    setProp(header, "flexDirection", "row")
    setProp(header, "gap", 1)
    setProp(header, "onMouseDown", () => list.length > 2 && setExpanded((value) => !value))
    if (list.length > 2) {
      const caret = createElement("text")
      insert(caret, () => (expanded() ? "▼" : "▶"))
      effect(() => setProp(caret, "fg", host.colors().text))
      insertNode(header, caret)
    }
    const title = buildHeading("Subagents")
    const summary = createElement("span")
    insert(summary, () => (expanded() ? "" : ` (${collapsedSummary(list)})`))
    effect(() => setProp(summary, "style", { fg: host.colors().muted }))
    insertNode(title, summary)
    insertNode(header, title)
    insertNode(section, header)

    const body = createElement("box")
    insert(body, () =>
      expanded() || list.length <= 2
        ? list.map((row) =>
            buildRow(row, view.sessionID, row.sessionID ? view.lines.get(row.sessionID) : undefined, view.nested.get(row)),
          )
        : null,
    )
    insertNode(section, body)
    return section
  }

  /**
   * The `Main Progress` heading and the session's own line, rebuilt as the
   * line changes. `Main`, because right above `Subagents` a bare `Progress`
   * read as theirs (the maintainer, in their own pane, h #g246).
   */
  const buildProgress = (progress: () => ProgressView | undefined): OpentuiNode => {
    const section = createElement("box")
    insertNode(section, buildHeading("Main Progress"))
    const body = createElement("box")
    insert(body, () => {
      const view = progress()
      return view ? attempt(() => buildProgressLine(view, "glyph"), null) : null
    })
    insertNode(section, body)
    return section
  }

  const buildAccounts = (lines: AccountUsageLine[]): OpentuiNode => {
    const section = createElement("box")
    insertNode(section, buildHeading("Accounts"))
    for (const line of lines) {
      const text = createElement("text")
      setProp(text, "wrapMode", "none")
      for (const segment of line.segments) insertNode(text, styled(segment))
      insertNode(section, text)
    }
    return section
  }

  const render = (sessionID: () => string | undefined): OpentuiNode => {
    const root = createElement("box")
    const progressBox = createElement("box")
    const subagentsBox = createElement("box")
    const accountsBox = createElement("box")
    insertNode(root, progressBox)
    insertNode(root, subagentsBox)
    insertNode(root, accountsBox)
    const key = Symbol("subagents-section")
    sectionsMounted.add(key)
    const [expanded, setExpanded] = createSignal(true)
    const view = createMemo(() => {
      const parentID = sessionID()
      if (!parentID) return EMPTY_VIEW
      return attempt(() => deriveView(parentID), EMPTY_VIEW)
    })
    effect(() => {
      const { rows, progress } = view()
      const running = rows.some((row) => row.state === "running") || progress?.state === "running"
      if (running) sectionsRunning.add(key)
      else sectionsRunning.delete(key)
      if (rows.length > 0 || progress) sectionsShowing.add(key)
      else sectionsShowing.delete(key)
      syncClocks()
    })
    onCleanup(() => {
      sectionsRunning.delete(key)
      sectionsShowing.delete(key)
      sectionsMounted.delete(key)
      syncClocks()
    })
    // The heading is built once per run; only the line under it follows the clock.
    const hasProgress = createMemo(() => view().progress !== undefined)
    insert(progressBox, () =>
      hasProgress() ? attempt(() => buildProgress(() => view().progress), null) : null,
    )
    insert(subagentsBox, () => {
      const current = view()
      if (current.rows.length === 0) return null
      return attempt(() => buildSection(current, expanded, setExpanded), null)
    })
    const accountLines = createMemo(() => {
      recordVersion()
      const id = sessionID()
      const active = id ? recordMap.get(id) : undefined
      return attempt(
        () => accountUsageLines(usage(), usageNow(), SIDEBAR_ROW_WIDTH, known(), logins(), active, credits(), extra()),
        [] as AccountUsageLine[],
      )
    })
    insert(accountsBox, () => {
      const lines = accountLines()
      if (lines.length === 0) return null
      return attempt(() => buildAccounts(lines), null)
    })
    syncClocks()
    return root
  }

  const dispose = () => {
    sectionsRunning.clear()
    sectionsShowing.clear()
    sectionsMounted.clear()
    syncClocks()
  }
  return { render, dispose }
}

// ---------------------------------------------------------------------------
// opencode 1.x
// ---------------------------------------------------------------------------

// The structural slice of opencode 1.x's `TuiPluginApi` this module reads.
// Hand-written, like `src/opencode-types.ts`, so nothing is imported from
// `@opencode-ai/plugin`.
interface V1SessionInfo {
  id: string
  parentID?: string
  title?: string
  agent?: string
  time?: { created?: number; updated?: number }
  cost?: number
}
interface V1Message {
  id: string
  role: string
  time?: { created?: number }
  error?: unknown
}
interface V1Part {
  type: string
  tool?: string
  synthetic?: boolean
  text?: string
  state?: {
    status?: string
    input?: Record<string, unknown>
    metadata?: Record<string, unknown>
    title?: string
    time?: { start?: number; end?: number }
  }
}
interface V1Api {
  state: {
    session: {
      get(sessionID: string): V1SessionInfo | undefined
      messages(sessionID: string): ReadonlyArray<V1Message> | undefined
      status(sessionID: string): { type?: string } | undefined
      /** The session's todo list, as its own Todo section reads it. */
      todo?(sessionID: string): ReadonlyArray<{ status?: string }> | undefined
    }
    part(messageID: string): ReadonlyArray<V1Part> | undefined
  }
  theme: {
    current: {
      text: Color
      textMuted: Color
      accent: Color
      success: Color
      warning: Color
      error: Color
      backgroundElement: Color
      backgroundPanel?: Color
      info?: Color
      primary?: Color
      secondary?: Color
    }
  }
  route: { navigate(name: string, params?: Record<string, unknown>): void }
  event: { on(type: string, handler: (event: { properties?: any }) => void): () => void }
  client?: { session?: { children?: (input: { sessionID: string }) => Promise<{ data?: V1SessionInfo[] }> } }
  slots: { register(plugin: { order?: number; slots: Record<string, (ctx: unknown, props: any) => OpentuiNode> }): string }
  lifecycle?: { onDispose(fn: () => void): () => void }
}

export function registerV1(api: V1Api): void {
  // Child sessions seen per parent. 1.x has no session list in its TUI state,
  // so they come from its events, from a one-off `children` fetch the first
  // time a parent is shown (a TUI started after the dispatch still lists
  // them), and from finished parts' metadata.
  const childrenByParent = new Map<string, Map<string, ChildSessionInput>>()
  const fetched = new Set<string>()
  const stoppedAt = new Map<string, number>()
  const lastStatus = new Map<string, string>()
  const [version, setVersion] = createSignal(0)
  const bump = () => setVersion((value) => value + 1)

  const remember = (info: V1SessionInfo | undefined) => {
    if (!info?.id || !info.parentID) return false
    let children = childrenByParent.get(info.parentID)
    if (!children) {
      children = new Map()
      childrenByParent.set(info.parentID, children)
    }
    children.set(info.id, {
      id: info.id,
      title: info.title,
      agent: info.agent,
      created: info.time?.created,
      updated: info.time?.updated,
    })
    return true
  }

  const unsubscribe: Array<() => void> = []
  const listen = (type: string, handler: (properties: any) => void) => {
    const off = attempt(
      () => api.event.on(type, (event) => attempt(() => handler(event?.properties ?? {}), undefined)),
      undefined,
    )
    if (off) unsubscribe.push(off)
  }
  listen("session.created", (properties) => remember(properties.info) && bump())
  listen("session.updated", (properties) => remember(properties.info) && bump())
  listen("session.deleted", (properties) => {
    const info = properties.info as V1SessionInfo | undefined
    if (info?.parentID && childrenByParent.get(info.parentID)?.delete(info.id)) bump()
  })
  listen("session.status", (properties) => {
    const id = properties.sessionID as string | undefined
    const type = properties.status?.type as string | undefined
    if (!id || !type) return
    const previous = lastStatus.get(id)
    lastStatus.set(id, type)
    if (type === "idle" && previous && previous !== "idle") stoppedAt.set(id, Date.now())
    if (type !== "idle") stoppedAt.delete(id)
    // A session going busy with nothing listed has no clock to notice it.
    bump()
  })

  const fetchChildren = (parentID: string) => {
    if (fetched.has(parentID)) return
    fetched.add(parentID)
    const session = api.client?.session
    if (!session?.children) return
    void Promise.resolve()
      .then(() => session.children!.call(session, { sessionID: parentID }))
      .then((response) => {
        let changed = false
        for (const info of response?.data ?? []) changed = remember(info) || changed
        if (changed) bump()
      })
      .catch(() => undefined)
  }

  const host: SidebarHost = {
    colors() {
      const theme = api.theme.current
      const muted = theme.textMuted
      return {
        text: theme.text,
        muted,
        spinner: theme.accent,
        done: mix(theme.success, muted, 0.45),
        ok: theme.success ?? theme.accent,
        error: mix(theme.error, muted, 0.35),
        effort: theme.warning ?? muted,
        effortFaded: mix(theme.warning ?? muted, muted, 0.45),
        hover: theme.backgroundElement,
        barDone: theme.success ?? theme.accent,
        barLikely: mix(theme.success ?? theme.accent, muted, 0.45),
        barBand: mix(muted, theme.success ?? theme.accent, 0.3),
        barTrack: mix(muted, theme.backgroundPanel ?? theme.backgroundElement, 0.5),
        fraction: theme.text,
        tool: theme.info ?? theme.accent,
        cost: theme.secondary ?? theme.primary ?? muted,
        tier: theme.secondary ?? theme.primary ?? muted,
        reset: theme.info ?? theme.accent,
      }
    },
    gather(parentID) {
      version()
      fetchChildren(parentID)
      const parts: TaskPartInput[] = []
      const completions: CompletionInput[] = []
      for (const message of api.state.session.messages(parentID) ?? []) {
        const messageParts = api.state.part(message.id) ?? []
        if (message.role === "assistant") {
          for (const part of messageParts) {
            if (part.type !== "tool" || !TASK_TOOLS.has(part.tool ?? "")) continue
            const state = part.state ?? {}
            parts.push({
              status: state.status,
              input: state.input,
              metadata: state.metadata,
              title: state.title,
              start: state.time?.start,
              end: state.time?.end,
            })
          }
        } else if (message.role === "user") {
          // A background child's end is a synthetic user part in the parent.
          for (const part of messageParts) {
            if (part.type !== "text" || part.synthetic !== true || !part.text) continue
            completions.push(...completionsIn(part.text, message.time?.created))
          }
        }
      }
      const known = new Map(childrenByParent.get(parentID) ?? [])
      for (const part of parts) {
        const id = partChildID(part)
        if (!id || known.has(id)) continue
        const info = attempt(() => api.state.session.get(id), undefined)
        known.set(id, {
          id,
          title: info?.title,
          agent: info?.agent,
          created: info?.time?.created ?? part.start,
          updated: info?.time?.updated,
        })
      }
      return {
        children: [...known.values()],
        parts,
        completions,
        status: (id: string): ChildRunState => {
          const type = attempt(() => api.state.session.status(id)?.type, undefined)
          if (type === "busy" || type === "retry") return "busy"
          if (type === "idle") return "idle"
          return "unknown"
        },
        stoppedAt: (id: string) => stoppedAt.get(id),
        cost: (id: string) => attempt(() => api.state.session.get(id)?.cost, undefined),
      }
    },
    progress(sessionID) {
      const messages: ProgressMessage[] = []
      // The turn only: the parts of every earlier message are never read.
      const turn = turnMessages(api.state.session.messages(sessionID) ?? [], (message) => message.role === "user")
      for (const message of turn) {
        const tools: ProgressToolCall[] = []
        const texts: string[] = []
        for (const part of api.state.part(message.id) ?? []) {
          if (message.role === "assistant" && part.type === "tool") tools.push({ name: part.tool, status: part.state?.status })
          // Every text part, synthetic ones included: a background child's
          // end starts a turn too, and the server counts its envelope.
          if (message.role === "user" && part.type === "text" && typeof part.text === "string") texts.push(part.text)
        }
        messages.push({
          role: message.role,
          created: message.time?.created,
          error: message.error !== undefined && message.error !== null,
          tools,
          chars: message.role === "user" ? promptChars(texts) : undefined,
        })
      }
      const todos = attempt(() => api.state.session.todo?.(sessionID), undefined) ?? []
      return { messages, todos: todos.map((todo) => ({ status: todo.status })) }
    },
    open(target) {
      // opencode 1.x has no shell store, so a shell is never a row there.
      if (target.kind === "session") api.route.navigate("session", { sessionID: target.sessionID })
    },
  }

  const sidebar = createSidebar(host)
  api.slots.register({
    order: SECTION_ORDER,
    slots: {
      sidebar_content(_ctx: unknown, props: { session_id: string }) {
        return sidebar.render(() => props.session_id)
      },
    },
  })
  api.lifecycle?.onDispose(() => {
    for (const off of unsubscribe) attempt(off, undefined)
    sidebar.dispose()
  })
}

// ---------------------------------------------------------------------------
// opencode 2.x
// ---------------------------------------------------------------------------

// The structural slice of opencode 2.x's TUI `Context` this module reads,
// measured on 2.0.22 (h #g234). Its sessions carry `parentID`, its status is
// `"running" | "idle"`, an assistant message holds its tool calls inline as
// `content[]` items named `subagent` (with `metadata.sessionID` set while the
// call still runs, unlike 1.x), and a background child's end is a message of
// type `synthetic` whose text is `<subagent sessionID="..." state="...">`
// (`<background-result kind="subagent" ...>` from 2.4, h #g327). It hands a
// TUI plugin no todo list (h #g246), so a 2.x bar is the history's estimate or
// nothing (h #g247).
interface V2Session {
  id: string
  parentID?: string
  title?: string
  agent?: string
  time?: { created?: number; updated?: number }
  /** Where the session runs; its shells are in that location's store (2.2.6). */
  location?: { directory?: string }
}
/** One shell in a location's store (`ShellInfo`, 2.2.6). */
interface V2Shell {
  id: string
  status: string
  command: string
  exit?: number
  metadata?: Record<string, unknown>
  time?: { started?: number; completed?: number }
}
type V2Location = { directory: string }
interface V2Message {
  type?: string
  text?: string
  time?: { created?: number }
  error?: unknown
  content?: Array<{
    type?: string
    name?: string
    text?: string
    time?: { created?: number; completed?: number }
    state?: { status?: string; input?: Record<string, unknown>; metadata?: Record<string, unknown> }
  }>
}
type V2Shade = Record<string, Color>
interface V2Context {
  data: {
    session: {
      list(): V2Session[] | undefined
      status(sessionID: string): string
      /** A child's own spend; a root's is its family's sum, which is not read. */
      cost?(sessionID: string): number
      message: { list(sessionID: string): V2Message[] | undefined }
    }
    /**
     * Every location's shells (2.2.6, h #g307), each tagged with the session
     * that started it. Absent on an older 2.x, which then shows no shell rows.
     */
    shell?: {
      list(location?: V2Location): V2Shell[] | undefined
      sync?(location?: V2Location): Promise<void>
      /**
       * One session's shells across every location, in the order opencode's
       * Shell tab lists them (2.4.2, h #g328). On the store a plugin is
       * handed though the declaration does not name it.
       */
      listBySession?(sessionID: string): V2Shell[] | undefined
    }
    /**
     * The running background jobs owned by a session or any session below it
     * (2.4.0, h #g327), what opencode's own footer counts. `sync` is on the
     * store a plugin is handed though the declaration names only `list`.
     * Absent before 2.4, where a subagent's shells come from its own
     * location's shell store instead.
     */
    job?: {
      list(sessionID: string): JobInput[] | undefined
      sync?(sessionID: string): Promise<void>
    }
    /**
     * Every bus event, the plugin's own RPC events included (2.0.31,
     * h #g253): how the server half's warnings arrive (`src/plugin-notice.ts`).
     */
    listen?(handler: (event: { details?: { type?: unknown; data?: unknown } }) => void): () => void
  }
  theme: {
    text: {
      base: Color
      muted: Color
      feedback: { success: V2Shade; warning?: V2Shade; error: V2Shade; info?: V2Shade }
    }
    background: { base?: Color; raised: { base: Color; high?: Color; max?: Color } }
    hue: { accent: V2Shade; interactive?: V2Shade }
    /** A colour moved one step along its hue scale (2.4's resolved theme). */
    increase?(color: Color, amount?: number): Color
  }
  themeMode?: "dark" | "light"
  /**
   * opencode's keymap (2.4, h #g328): `dispatch` runs a command by id, what
   * opens the Shell tab and a shell's output; `commands` lists the reachable
   * ones.
   */
  keymap?: {
    dispatch?(id: string, input?: string): void
    commands?(): readonly { id?: string }[]
  }
  ui: {
    router: {
      navigate(destination: { type: "session"; sessionID: string }): void
      current?(): { type?: string; sessionID?: string } | undefined
    }
    slot(claim: { append: string; render: (input: { sessionID: string }) => OpentuiNode }): () => void
    toast?: {
      show(options: { title?: string; message: string; variant?: "info" | "success" | "warning" | "error"; duration?: number }): void
    }
  }
}

/** One store shell in the memory's terms; its owner is `metadata.sessionID`. */
function observedShell(shell: V2Shell): ObservedShell {
  const owner = shell.metadata?.sessionID
  return {
    id: shell.id,
    sessionID: typeof owner === "string" ? owner : undefined,
    command: shell.command,
    status: shell.status,
    exit: shell.exit,
    started: shell.time?.started,
    completed: shell.time?.completed,
  }
}

/** The commands a session runs in the foreground: none known. */
const NO_COMMANDS: ReadonlySet<string> = new Set()
/** A level with nothing read: a session whose messages are not needed. */
const EMPTY_LEVEL = { parts: [] as TaskPartInput[], completions: [] as CompletionInput[], foreground: NO_COMMANDS, read: false }

export function setupV2(context: V2Context): () => void {
  // Background shells (h #g307): which ran in the background, and how each
  // ended once the store let go of it. One memory for every sidebar.
  const shellMemory = createShellMemory()
  const syncedLocations = new Set<string>()
  /**
   * A session's background shells from its own location's store. `foreground`
   * is the commands of its shell calls still running, or `all` when the
   * session is busy and its messages cannot say which call is which: a shell
   * of an idle session is always a background one, because no call of its is
   * running (h #g327).
   */
  const readShells = (sessionID: string, directory: string | undefined, foreground: ReadonlySet<string> | "all") => {
    const store = context.data.shell
    if (!store) return undefined
    const location = directory ? { directory } : undefined
    const key = directory ?? ""
    if (!syncedLocations.has(key) && store.sync) {
      syncedLocations.add(key)
      // Outside the computation that reads the store, and never an unhandled rejection.
      void Promise.resolve()
        .then(() => store.sync?.(location))
        .catch(() => undefined)
    }
    const owned = (store.list(location) ?? []).map(observedShell).filter((shell) => shell.sessionID === sessionID)
    const held = foreground === "all" ? new Set(owned.map((shell) => shell.command.trim())) : foreground
    const now = Date.now()
    // Scoped to the session too, so one session's view never ends another's shell.
    shellMemory.observe(`${key}\u0000${sessionID}`, owned, held, now)
    return shellMemory.forSession(sessionID, now)
  }
  const noteShellExit = (data: unknown) => {
    const exited = data as { id?: unknown; status?: unknown; exit?: unknown } | undefined
    if (typeof exited?.id !== "string" || typeof exited.status !== "string") return
    shellMemory.exited(exited.id, exited.status, typeof exited.exit === "number" ? exited.exit : undefined, Date.now())
  }
  // opencode 2.4's background jobs (h #g327): every session's under the viewed
  // one, whatever its directory. opencode syncs the root of the session it
  // opens; a session viewed below it is synced here once.
  const syncedJobs = new Set<string>()
  const readJobs = (sessionID: string): JobInput[] | undefined => {
    const jobs = context.data.job
    if (!jobs?.list) return undefined
    if (!syncedJobs.has(sessionID) && jobs.sync) {
      syncedJobs.add(sessionID)
      void Promise.resolve()
        .then(() => jobs.sync?.(sessionID))
        .catch(() => undefined)
    }
    return (jobs.list(sessionID) ?? []).filter((job) => job && (job.status === undefined || job.status === "running"))
  }

  /** One session's own `subagent` parts, its children's reports, and its running shell calls. */
  const readLevel = (sessionID: string) => {
    const parts: TaskPartInput[] = []
    const completions: CompletionInput[] = []
    // The commands of the session's shell calls still running: a shell with
    // one of these is a foreground call, already on the progress line.
    const foreground = new Set<string>()
    const messages = context.data.session.message.list(sessionID) ?? []
    for (const message of messages) {
      if (message.type === "assistant") {
        for (const item of message.content ?? []) {
          if (item.type !== "tool") continue
          if (SHELL_TOOLS.has(item.name ?? "")) {
            const status = item.state?.status
            const command = item.state?.input?.command
            if ((status === "pending" || status === "running") && typeof command === "string") {
              foreground.add(command.trim())
            }
            continue
          }
          if (!TASK_TOOLS.has(item.name ?? "")) continue
          parts.push({
            status: item.state?.status,
            input: item.state?.input,
            metadata: item.state?.metadata,
            start: item.time?.created,
            end: item.time?.completed,
          })
        }
      } else if (message.type === "synthetic" && message.text) {
        completions.push(...completionsIn(message.text, message.time?.created))
      }
    }
    return { parts, completions, foreground, read: messages.length > 0 }
  }

  // A click on a running shell (h #g328): opencode's own output view, reached
  // through the Shell tab of the session that started it (src/sidebar-click.ts).
  const sessionDirectory = (sessionID: string) =>
    (context.data.session.list() ?? []).find((session) => session.id === sessionID)?.location?.directory
  const openShellView = createShellViewOpener({
    currentSession() {
      const route = context.ui.router.current?.()
      if (!route) return undefined
      return route.type === "session" ? route.sessionID : ""
    },
    navigate(sessionID) {
      context.ui.router.navigate({ type: "session", sessionID })
    },
    reachable(id) {
      const keymap = context.keymap
      if (typeof keymap?.commands !== "function") return true
      return (keymap.commands() ?? []).some((command) => command?.id === id)
    },
    dispatch(id, input) {
      context.keymap?.dispatch?.(id, input)
    },
    shells(sessionID) {
      const store = context.data.shell
      if (!store) return []
      const byOwner = store.listBySession?.(sessionID)
      if (byOwner) return byOwner.map(observedShell)
      const directory = sessionDirectory(sessionID)
      return (store.list(directory ? { directory } : undefined) ?? []).map(observedShell)
    },
    now: () => Date.now(),
    later(run, ms) {
      setTimeout(run, ms)
    },
  })

  const host: SidebarHost = {
    colors() {
      const theme = context.theme
      const muted = theme.text.muted
      // The accent and interactive hues at the shade that reads on this mode's background.
      const shade = context.themeMode === "light" ? "500" : "200"
      const accent = theme.hue.accent[shade] ?? theme.text.base
      return {
        text: theme.text.base,
        muted,
        spinner: accent,
        done: mix(theme.text.feedback.success.muted ?? theme.text.feedback.success.base, muted, 0.45),
        ok: theme.text.feedback.success.base ?? accent,
        error: mix(theme.text.feedback.error.muted ?? theme.text.feedback.error.base, muted, 0.35),
        effort: theme.text.feedback.warning?.base ?? muted,
        effortFaded: mix(theme.text.feedback.warning?.base ?? muted, muted, 0.45),
        hover: panelHover(theme),
        barDone: theme.text.feedback.success.base ?? accent,
        barLikely: mix(theme.text.feedback.success.base ?? accent, muted, 0.45),
        barBand: mix(muted, theme.text.feedback.success.base ?? accent, 0.3),
        barTrack: mix(muted, theme.background.base ?? theme.background.raised.base, 0.5),
        fraction: theme.text.base,
        tool: theme.text.feedback.info?.base ?? accent,
        cost: theme.hue.interactive?.[shade] ?? accent,
        tier: theme.hue.interactive?.[shade] ?? accent,
        reset: theme.text.feedback.info?.base ?? accent,
      }
    },
    gather(parentID) {
      const sessions = context.data.session.list() ?? []
      // Every session's children and directory, once per gather: the tree
      // under the viewed session is walked from these (h #g327).
      const childrenOf = new Map<string, ChildSessionInput[]>()
      const directoryOf = new Map<string, string | undefined>()
      const addChild = (parent: string, child: ChildSessionInput) => {
        const list = childrenOf.get(parent) ?? []
        if (list.some((known) => known.id === child.id)) return
        list.push(child)
        childrenOf.set(parent, list)
      }
      for (const session of sessions) {
        directoryOf.set(session.id, session.location?.directory)
        if (!session.parentID) continue
        addChild(session.parentID, {
          id: session.id,
          title: session.title,
          agent: session.agent,
          created: session.time?.created,
          updated: session.time?.updated,
        })
      }
      const status = (id: string): ChildRunState => {
        const value = attempt(() => context.data.session.status(id), undefined)
        if (value === "running") return "busy"
        if (value === "idle") return "idle"
        return "unknown"
      }
      const jobs = attempt(() => readJobs(parentID), undefined)
      if (jobs) {
        // A subagent of a subagent the TUI has not loaded a session for yet.
        for (const { parentID: owner, child } of childrenFromJobs(jobs)) addChild(owner, child)
        // The background shells of every session under this one; this
        // session's own are read off its location's store below, as before.
        attempt(
          () => shellMemory.observe(`job\u0000${parentID}`, shellsFromJobs(jobs, parentID), NO_COMMANDS, Date.now()),
          undefined,
        )
      }
      const top = readLevel(parentID)
      const nested = (id: string): NestedSessionInput => {
        const children = childrenOf.get(id) ?? []
        // A subagent's own messages are read only when they can say
        // something: which of its subagents is which, or, before 2.4, which
        // of its shells is a call still running.
        const level = children.length > 0 || !jobs ? readLevel(id) : EMPTY_LEVEL
        let shells: ShellInput[] | undefined
        if (jobs) shells = shellMemory.forSession(id, Date.now())
        else {
          const hold = status(id) === "busy" && !level.read
          shells = attempt(() => readShells(id, directoryOf.get(id), hold ? "all" : level.foreground), undefined)
        }
        return { children, parts: level.parts, completions: level.completions, shells }
      }
      return {
        children: childrenOf.get(parentID) ?? [],
        parts: top.parts,
        completions: top.completions,
        shells: attempt(() => readShells(parentID, directoryOf.get(parentID), top.foreground), undefined),
        nested: (id: string) => attempt(() => nested(id), undefined),
        status,
        stoppedAt: () => undefined,
        cost: (id: string) => attempt(() => context.data.session.cost?.(id), undefined),
      }
    },
    progress(sessionID) {
      const messages: ProgressMessage[] = []
      // The turn only, as on 1.x; a synthetic message starts one like a user's.
      const turn = turnMessages(
        context.data.session.message.list(sessionID) ?? [],
        (message) => message.type === "user" || message.type === "synthetic",
      )
      for (const message of turn) {
        const tools: ProgressToolCall[] = []
        const texts: string[] = []
        for (const item of message.content ?? []) {
          if (message.type === "assistant" && item.type === "tool") tools.push({ name: item.name, status: item.state?.status })
          if (message.type === "user" && item.type === "text" && typeof item.text === "string") texts.push(item.text)
        }
        if (message.type === "synthetic" && message.text) texts.push(message.text)
        const starts = message.type === "user" || message.type === "synthetic"
        messages.push({
          // A synthetic message (a background child's end) prompts the parent
          // like a user message does: it starts a turn.
          role: message.type === "synthetic" ? "user" : (message.type ?? ""),
          created: message.time?.created,
          error: message.error !== undefined && message.error !== null,
          tools,
          chars: starts ? promptChars(texts) : undefined,
        })
      }
      return { messages, todos: [] }
    },
    open(target) {
      if (target.kind === "session") {
        context.ui.router.navigate({ type: "session", sessionID: target.sessionID })
        return
      }
      // Never awaited and never rejects: a step opencode refuses leaves the
      // session or its Shell tab on screen.
      void openShellView(target)
    },
  }

  const sidebar = createSidebar(host)
  const release = attempt(
    () =>
      context.ui.slot({
        append: "sidebar.content",
        render: (input) => sidebar.render(() => input.sessionID),
      }),
    undefined,
  )
  // The server half's warnings, and its answer to `/connect`, which opencode 2
  // gives no other way to the screen (`src/plugin-notice.ts`). Once each, however many of the plugin's
  // locations emitted them.
  const toastNotice = createNoticeToaster((notice) =>
    context.ui.toast?.show({
      title: TOAST_TITLE,
      message: notice.message,
      variant: notice.level === "error" ? "error" : notice.level === "success" ? "success" : "warning",
      duration: TOAST_DURATION_MS,
    }),
  )
  const stopNotices = attempt(
    () =>
      context.data.listen?.((event) => {
        const type = event?.details?.type
        const data = event?.details?.data
        // How a background shell ended: the store drops it right after (h #g307).
        if (type === "shell.exited") attempt(() => noteShellExit(data), undefined)
        void toastNotice(type, data)
      }),
    undefined,
  )
  return () => {
    if (release) attempt(release, undefined)
    if (stopNotices) attempt(stopNotices, undefined)
    sidebar.dispose()
  }
}

const tui = async (api: V1Api): Promise<void> => {
  attempt(() => registerV1(api), undefined)
}

const setup = (context: V2Context): (() => void) | void =>
  attempt(() => setupV2(context), undefined)

export default { id: SUBAGENTS_TUI_PLUGIN_ID, tui, setup }
