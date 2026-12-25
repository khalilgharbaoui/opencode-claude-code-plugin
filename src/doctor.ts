import { getDefaultSubagentCliCaps, type AgentCliCaps } from "./agent-models.js"
import { formatUsd, snapshotBudgets, type BudgetSessionSnapshot } from "./budget-ledger.js"
import { snapshotKeepalive, type KeepaliveSnapshot } from "./cache-keepalive.js"
import {
  formatMinor,
  isExtraUsageReadingStale,
  snapshotFunds,
  type ExtraUsageReadState,
  type FundsStore,
} from "./account-funds.js"
import { extraUsageWatchIntervalMs } from "./extra-usage-fetch.js"
import {
  countRunningBackgroundTasks,
  snapshotBackgroundSubagentGate,
  snapshotBackgroundTasks,
  type BackgroundRunningCount,
  type BackgroundSubagentGate,
  type BackgroundTaskLedger,
} from "./background-tasks.js"
import {
  detectCliVersion,
  INTERACTIVE_MEASURED_CLI,
  isUnmeasuredInteractiveCli,
} from "./cli-version.js"
import {
  buildLogBundleSection,
  createRedactionContext,
  redactForPaste,
  wantsDiagnosticBundle,
  type RedactionContext,
} from "./diagnostic-bundle.js"
import {
  formatResetsAtLocal,
  modelCliFloor,
  snapshotHookFailures,
  snapshotMcpServerErrors,
  snapshotUnconnectedConnectors,
  snapshotPluginLoadFailures,
  type HookFailure,
  type McpServerError,
  type PluginLoadFailure,
  type UnconnectedConnector,
} from "./cli-events.js"
import {
  describeReadPatternRefusal,
  snapshotReadRuleMapping,
  type ReadRuleMapping,
} from "./read-rules.js"
import { describeLogFile, log } from "./logger.js"
import { snapshotCliModelCatalog, type CliModelCatalogSnapshot } from "./cli-model-catalog.js"
import { snapshotUserModelLimits, type UserModelLimit } from "./user-model-limits.js"
import { snapshotApiCredits, type ApiCreditSnapshot } from "./api-credit-ledger.js"
import { formatCreditUsd, formatGrantUsd } from "./api-credit-sidebar.js"
import { creditPeriod, currentFigure, type ApiCreditFigure } from "./api-credit.js"
import {
  DAY_MS,
  isLoginExpiryDue,
  isLoginNoted,
  isReadingCurrent,
  snapshotAccountUsage,
  snapshotLoginExpiries,
  usagePercent,
  type AccountUsage,
  type LoginExpiries,
} from "./account-usage.js"
import { fetchPlanUsage, wantsPlanUsage, type PlanUsage } from "./plan-usage.js"
import {
  snapshotPendingProxyCalls,
  type PendingProxyCallSnapshot,
} from "./proxy-broker.js"
import {
  NO_PERMISSION_PRESET,
  type PermissionPresetSummary,
} from "./permission-presets.js"
import {
  describeSessionKey,
  snapshotActiveProcesses,
  type ActiveProcessSnapshot,
} from "./session-manager.js"
import { createTurnHistoryReader } from "./turn-history.js"
import {
  buildTurnModel,
  CALIBRATION_PRIOR_RESIDUALS,
  MIN_TURN_SAMPLES,
  type TurnEstimateAssessment,
} from "./turn-model.js"
import {
  describeBuildStatus,
  staleBuildWatch,
  type StaleBuildStatus,
} from "./stale-build.js"
import {
  claudeSettingsInputsFor,
  collectStartupDiagnostics,
  detectOpencodeVersion,
  lastDiagnosticsProviders,
  lastKnownOpencodeVersion,
  type CwdSource,
} from "./startup-diagnostics.js"
import { checkClaudeSettings, type ClaudeSettingsFinding } from "./claude-settings-check.js"
import { snapshotOhMyOpencodeTask, type OhMyOpencodeTask } from "./oh-my-opencode-check.js"
import { snapshotWebfetchRoute, type WebfetchOffReason, type WebfetchRoute } from "./webfetch-route.js"

/**
 * `/claude-code-doctor`: what the plugin thinks is happening, in the chat,
 * right now.
 *
 * The startup block already answers most of this, but it is logged once per
 * process to a file that is off by default, so in practice nobody sees it. The
 * command is answered by the plugin itself with no CLI inference, following
 * the `/btw` branch in `claude-code-language-model.ts`: the report is emitted
 * as assistant text at zero tokens, and the whole exchange is stripped from
 * any transcript rebuilt for the CLI.
 *
 * "No CLI inference" is the invariant, not "no CLI process": the version row
 * has always come from `detectCliVersion`, which spawns. `/claude-code-doctor
 * usage` adds one more such spawn, `claude -p /cost`, which the CLI answers
 * locally at `num_turns: 0` and `$0` (see `plan-usage.ts`). Nothing here ever
 * sends a prompt to a model.
 *
 * The name is `claude-code-doctor`, not `claude-code doctor`: opencode
 * commands are invoked as `/<key>` with everything after the first space taken
 * as `$ARGUMENTS`, so a space in the name would make the second word an
 * argument rather than part of the command.
 *
 * Nothing secret goes in it. Not the proxy bearer token, not the value of
 * `ANTHROPIC_API_KEY`, not the system prompt, not a pending call's arguments.
 *
 * `/claude-code-doctor bundle` extends that rule to the log: the same report,
 * plus the recent NOTICE/WARN/ERROR lines run through the allowlist in
 * `diagnostic-bundle.ts`, so a contributor filing an issue has one thing to
 * paste instead of a `plugin.log` that has no redaction guarantee at all. It
 * starts no process, unlike `usage`.
 */

export const DOCTOR_COMMAND = "claude-code-doctor"

export const DOCTOR_COMMAND_DESCRIPTION =
  "Report what the Claude Code plugin sees: versions, cwd, live processes, pending proxy calls. Add `usage` for plan windows, or `bundle` for a redacted log you can paste into an issue"

/** Leading marker of the report block, so `message-builder` can strip it. */
export const DOCTOR_MARKER = "▌ **claude-code doctor**"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * The same `<system-reminder>` strip `/btw` needs: opencode appends its own
 * reminder blocks as extra text parts on the user message, and without this a
 * bare `/claude-code-doctor` would never look bare.
 */
const SYSTEM_REMINDER_BLOCK = /<system-reminder>[\s\S]*?<\/system-reminder>/g

export function parseDoctorCommandContent(content: unknown): { rest: string } | null {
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
  const match = new RegExp(`^/${DOCTOR_COMMAND}(?:\\s+([\\s\\S]*))?$`).exec(
    text.replace(SYSTEM_REMINDER_BLOCK, "").trim(),
  )
  return match ? { rest: (match[1] ?? "").trim() } : null
}

/** Only the newest user message, so a historical report is never re-run. */
export function parseDoctorCommand(
  prompt: readonly { role: string; content: unknown }[],
): { rest: string } | null {
  const latest = prompt.at(-1)
  return latest?.role === "user" ? parseDoctorCommandContent(latest.content) : null
}

export type ProxyAuthCheck =
  | { status: "ok"; code: number }
  | { status: "unsafe"; code: number }
  | { status: "unreachable"; error: string }
  | { status: "skipped" }

export interface DoctorProxyRow {
  url: string
  auth: ProxyAuthCheck
}

export interface DoctorReport {
  plugin: string
  /**
   * Whether the build this opencode process is running is still the one on
   * disk (src/stale-build.ts). Read unthrottled and marking no session: the
   * doctor observes, it never spends the note a conversation is owed.
   */
  build: StaleBuildStatus
  opencode: string
  claudeCli: { path: string; version: string }
  cwd: { resolved: string; source: CwdSource }
  providers: string[]
  accounts: string[]
  /** The resolved `accountGroups` guard, `<account>=<group>` per entry. */
  accountGroups: string[]
  proxyTools: string[]
  mcpServers: string[]
  /** One row per provider; `none` where no preset is configured. */
  permissionPresets: PermissionPresetSummary[]
  /** What was requested (`auto` / `headless` / `interactive` / `invalid`). */
  transport: string
  /** The transport the conversation running this command is on. */
  transportInUse: "headless" | "interactive"
  /**
   * The newest Claude Code the interactive transport was measured on, and
   * whether the installed one is newer. Shown only when the PTY is requested
   * or running, because nothing else reads the TUI.
   */
  interactiveMeasured?: { measured: string; unmeasured: boolean }
  planModeQuestion: boolean
  subagentDispatch: "ask" | "off"
  subagentDispatchCrossGroup: boolean
  turnStats: boolean
  /**
   * The `enableTodoTools` option, and whether opencode's environment already
   * sets `CLAUDE_CODE_ENABLE_TODO_TOOLS` (which then decides). Never its
   * value. Optional so a report built without it prints no row.
   */
  todoTools?: { option: boolean; envSet: boolean }
  anthropicApiKeyInEnv: boolean
  processes: ActiveProcessSnapshot[]
  pendingCalls: PendingProxyCallSnapshot[]
  proxyServers: DoctorProxyRow[]
  /**
   * opencode's own `read` rules as the last spawn mapped them onto Claude's
   * native Read, or undefined when no spawn has run in this process yet.
   */
  readRules: ReadRuleMapping | undefined
  /** `--mcp-config` entries Claude Code skipped this process. */
  mcpServerErrors: McpServerError[]
  /**
   * claude.ai connectors reported `needs-auth` that the account never
   * connected, which the plugin does not warn about (h #g272). Optional so a
   * report built by hand renders without it.
   */
  unconnectedConnectors?: UnconnectedConnector[]
  /** Claude plugins (the skill bridge's included) that did not load this process. */
  pluginLoadFailures: PluginLoadFailure[]
  /** Hooks the user configured that failed on a spawn this process made. */
  hookFailures: HookFailure[]
  /**
   * Claude Code settings that do nothing on a proxied tool: a hook matcher
   * naming the Claude tool, and `sandbox.enabled` beside a proxied bash
   * (h #g354). Read fresh per report. Optional so a hand-built report needs none.
   */
  claudeSettings?: ClaudeSettingsFinding[]
  /**
   * Set when the last turn's tool list had oh-my-opencode's `task` in place of
   * opencode's (h #g361). Optional so a hand-built report needs none.
   */
  ohMyOpencode?: OhMyOpencodeTask
  /**
   * Who opens web pages, set when the last spawn found an opencode without a
   * `webfetch` tool (h #g366). Optional so a hand-built report needs none.
   */
  webfetchRoute?: WebfetchRoute
  /** The CLI's own plan-usage report, only when `usage` was asked for. */
  planUsage: PlanUsage
  /**
   * Every account's last usage reading, from the store (h #g244). Optional so a
   * hand-built report in a test needs no entry; the live report always has one.
   */
  accountUsage?: AccountUsage
  /**
   * When each account's stored claude.ai login ends, as the last result on it
   * said (h #g301). Optional like `accountUsage`.
   */
  loginExpiry?: LoginExpiries
  /**
   * Each claude.ai account's paid extra usage as the usage endpoint last
   * reported it, and the accounts the operator chose to keep on it until a
   * window resets (h #g342), with when each account was last read and may be
   * read next (h #g344). Optional like `accountUsage`.
   */
  funds?: FundsStore
  /** The extra-usage watch's interval in this process, or null when `showExtraUsage` is off (h #g344). */
  extraUsageIntervalMs?: number | null
  /**
   * How the sidebar's progress estimate has done on this install's own turns
   * (src/turn-model.ts, h #g251). Optional like `accountUsage`, and absent
   * when the store could not be read.
   */
  turnEstimate?: TurnEstimateAssessment
  /**
   * The model catalog as the installed Claude Code describes it (h #g279), or
   * undefined when no provider has been registered in this process. Optional
   * so a report built by hand renders without it.
   */
  modelCatalog?: CliModelCatalogSnapshot
  /**
   * The `limit` fields the operator set on registered models, which beat the
   * built-in catalog and the CLI's window (issue #206, h #g336). Optional, and
   * the section is left out when it is empty.
   */
  userModelLimits?: ReadonlyMap<string, UserModelLimit>
  /**
   * `apiCredits` (h #g343, h #g358): each configured account's figure, the
   * period and calls it counts, or why its line is not shown. Optional, and the section is left out when
   * nothing is configured.
   */
  apiCredits?: ApiCreditSnapshot
  /** Background subagents: the gate as last read, and what this process did. */
  backgroundSubagents: {
    gate: BackgroundSubagentGate | undefined
    ledgers: BackgroundTaskLedger[]
    /** How many this process started are still running; absent when not counted. */
    running?: BackgroundRunningCount
    /** `maxBackgroundSubagents`, or undefined for no cap. */
    cap?: number
  }
  /** `maxBudgetUsd` and the per-agent CLI caps (h #g245). */
  budgets: DoctorBudgets
  /**
   * The prompt-cache keepalive (h #g330): this provider's resolved cap (0 is
   * off) and what this process has done. Optional so a report built by hand
   * renders without it.
   */
  cacheKeepalive?: { cap: number; interactive: boolean; snapshot: KeepaliveSnapshot }
}

export interface DoctorBudgets {
  /** This provider's `maxBudgetUsd`, undefined when off. */
  maxBudgetUsd?: number
  warnAt: number[]
  /** `defaultSubagentMaxTurns` / `defaultSubagentMaxBudgetUsd`. */
  subagentDefaults: AgentCliCaps
  /** Conversations with recorded spend this process, largest first. */
  sessions: BudgetSessionSnapshot[]
}

function formatAge(ms: number | undefined): string {
  if (ms === undefined) return "unknown"
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 60) return `${minutes}m`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function list(values: string[]): string {
  return values.length ? values.join(", ") : "none"
}

function describeAuth(auth: ProxyAuthCheck): string {
  switch (auth.status) {
    case "ok":
      return `${auth.code}, good`
    case "unsafe":
      return `${auth.code}, UNSAFE: an unauthenticated caller was accepted. Restart every opencode window; a window opened before 0.13.2 keeps serving an open port.`
    case "unreachable":
      return `could not be checked (${auth.error})`
    case "skipped":
      return "not checked"
  }
}

/**
 * The preset cell: `provider: preset` per provider, so an operator running two
 * accounts can see which one is restricted. An unrecognised name is called out
 * rather than shown as if it took effect, because a typo'd `permissionPreset`
 * runs at full permissions and that is the whole point of reporting it.
 */
function describePermissionPresets(rows: PermissionPresetSummary[]): string {
  if (rows.length === 0) return NO_PERMISSION_PRESET
  return rows
    .map((row) => {
      const suffix =
        row.preset === NO_PERMISSION_PRESET || row.applied
          ? ""
          : " (unknown, nothing applied)"
      return `${row.provider}: ${row.preset}${suffix}`
    })
    .join(", ")
}

/**
 * Markdown, in one text part, led by `DOCTOR_MARKER`. Pure so a test can pin
 * the whole report against a fixed object; everything live is gathered in
 * `gatherDoctorReport`.
 */
/**
 * One table cell of text the plugin did not write. A hook's stderr is often
 * several lines, and a newline or a `|` would break the row it sits in.
 */
function tableCell(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\|/g, "\\|")
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines: string[] = []
  lines.push(DOCTOR_MARKER)
  lines.push("")
  lines.push("| Field | Value |")
  lines.push("|---|---|")
  lines.push(`| plugin | ${report.plugin} |`)
  // Right under the version, because it is the sentence that says whether the
  // version above is the code answering you.
  lines.push(`| plugin build | ${describeBuildStatus(report.build)} |`)
  lines.push(`| opencode | ${report.opencode} |`)
  lines.push(`| claude CLI | \`${report.claudeCli.path}\` (${report.claudeCli.version}) |`)
  lines.push(`| cwd | \`${report.cwd.resolved}\` (${report.cwd.source}) |`)
  lines.push(`| providers | ${list(report.providers)} |`)
  lines.push(`| accounts | ${list(report.accounts)} |`)
  lines.push(
    `| accountGroups | ${
      report.accountGroups.length > 0
        ? list(report.accountGroups)
        : "none (every account is one group)"
    } |`,
  )
  lines.push(`| proxyTools | ${list(report.proxyTools)} |`)
  lines.push(`| MCP servers (on disk) | ${list(report.mcpServers)} |`)
  lines.push(`| permissionPreset | ${describePermissionPresets(report.permissionPresets)} |`)
  lines.push(
    `| transport | ${report.transport}${
      report.transport === "auto" ? " (headless until claude refuses `--print`)" : ""
    }; this conversation: ${report.transportInUse} |`,
  )
  if (report.interactiveMeasured) {
    lines.push(
      `| interactive transport measured on | Claude Code ${report.interactiveMeasured.measured}${
        report.interactiveMeasured.unmeasured
          ? ` (this CLI, ${report.claudeCli.version}, is newer and unmeasured: if a turn hangs, send \`/claude-code-doctor bundle\`)`
          : ""
      } |`,
    )
  }
  lines.push(`| planModeQuestion | ${report.planModeQuestion} |`)
  lines.push(
    `| subagentDispatch | ${report.subagentDispatch}${
      report.subagentDispatch === "ask" && report.subagentDispatchCrossGroup
        ? " (cross-group accounts allowed)"
        : ""
    } |`,
  )
  lines.push(`| turnStats | ${report.turnStats} |`)
  if (report.todoTools) {
    lines.push(
      `| enableTodoTools | ${report.todoTools.option}${
        report.todoTools.envSet
          ? " (CLAUDE_CODE_ENABLE_TODO_TOOLS is set in opencode's environment and decides)"
          : ""
      } |`,
    )
  }
  lines.push(`| ANTHROPIC_API_KEY in env | ${report.anthropicApiKeyInEnv ? "yes" : "no"} |`)

  // Only when a preset actually replaced something, the way "Last stderr"
  // below appears only when there is stderr to show.
  const overriding = report.permissionPresets.filter((row) => row.overrides.length > 0)
  if (overriding.length > 0) {
    lines.push("")
    lines.push("**Permission preset overrides**")
    for (const row of overriding) {
      lines.push("")
      lines.push(`\`${row.provider}\` (${row.preset}) replaced:`)
      lines.push("")
      for (const override of row.overrides) lines.push(`- ${override}`)
    }
  }

  lines.push("")
  lines.push("**Live `claude` processes**")
  lines.push("")
  if (report.processes.length === 0) {
    lines.push("None. The next message in a Claude Code session spawns one.")
  } else {
    lines.push("| session | model | transport | pid | in flight | age | effort |")
    lines.push("|---|---|---|---|---|---|---|")
    for (const proc of report.processes) {
      lines.push(
        `| ${proc.session}${proc.compaction ? " (compaction)" : ""} | ${proc.model} | ${proc.transport} | ${
          proc.pid ?? "unknown"
        } | ${proc.inFlight ? "yes" : "no"} | ${formatAge(proc.ageMs)} | ${proc.effort ?? "inherited"} |`,
      )
    }
  }

  lines.push("")
  lines.push("**Pending proxy calls**")
  lines.push("")
  if (report.pendingCalls.length === 0) {
    lines.push("None.")
  } else {
    lines.push("| tool | call id | age | deadline |")
    lines.push("|---|---|---|---|")
    for (const call of report.pendingCalls) {
      // A deadline of 0 is "none": task calls wait for the subagent by default.
      const deadline = call.deadlineMs > 0 ? formatAge(call.deadlineMs) : "none"
      lines.push(
        `| ${call.toolName} | \`${call.toolCallId}\` | ${formatAge(call.ageMs)} | ${deadline} |`,
      )
    }
  }

  lines.push("")
  lines.push("**Proxy servers**")
  lines.push("")
  if (report.proxyServers.length === 0) {
    lines.push("None running.")
  } else {
    lines.push("| url | unauthenticated `initialize` |")
    lines.push("|---|---|")
    for (const server of report.proxyServers) {
      lines.push(`| ${server.url} | ${describeAuth(server.auth)} |`)
    }
  }

  // Only when there is something wrong to show. A skipped entry is absent from
  // `mcp_servers` entirely, so nothing else in this report would hint at it.
  if (report.mcpServerErrors.length > 0) {
    lines.push("")
    lines.push("**MCP config entries Claude Code skipped**")
    lines.push("")
    lines.push("| server | category | Claude Code said |")
    lines.push("|---|---|---|")
    for (const error of report.mcpServerErrors) {
      lines.push(`| ${error.name} | \`${error.type}\` | ${tableCell(error.message) || "no detail"} |`)
    }
    lines.push("")
    lines.push("A skipped server is missing from the model's tools with no other sign of it.")
  }

  // The connectors kept out of the WARNs, so they are still findable.
  const unconnected = report.unconnectedConnectors ?? []
  if (unconnected.length > 0) {
    lines.push("")
    lines.push("**claude.ai connectors this account never connected**")
    lines.push("")
    lines.push("| connector | status |")
    lines.push("|---|---|")
    for (const connector of unconnected) {
      lines.push(`| ${tableCell(connector.name)} | \`${connector.status}\` |`)
    }
    lines.push("")
    lines.push(
      "They come with the claude.ai organisation, not from your config, and load no tools. Connect one at claude.ai to give the model its tools; until then the plugin does not warn about it.",
    )
  }

  // The same rule for plugins: a demoted one is absent from the CLI's
  // `plugins[]`, and the skill bridge is one of them.
  if (report.pluginLoadFailures.length > 0) {
    lines.push("")
    lines.push("**Plugins Claude Code did not load**")
    lines.push("")
    lines.push("| plugin | kind | category | Claude Code said |")
    lines.push("|---|---|---|---|")
    for (const failure of report.pluginLoadFailures) {
      lines.push(
        `| ${failure.plugin} | ${failure.kind} | \`${failure.type}\` | ${tableCell(failure.message) || "no detail"} |`,
      )
    }
  }

  // Same rule again, and the reason is the same shape: a hook that fails
  // leaves no trace in the turn at all. The CLI runs it, discards it and
  // answers normally, so the only sign is the WARN, which reaches stderr and
  // a log file that is off by default.
  if (report.hookFailures.length > 0) {
    lines.push("")
    lines.push("**Hooks Claude Code ran that failed**")
    lines.push("")
    lines.push("| hook | event | exit | outcome | its stderr |")
    lines.push("|---|---|---|---|---|")
    for (const failure of report.hookFailures) {
      lines.push(
        `| ${failure.hookName} | ${failure.hookEvent} | ${failure.exitCode ?? "n/a"} | ` +
          `${failure.outcome ?? "unknown"} | ${tableCell(failure.stderr) || "nothing"} |`,
      )
    }
    lines.push("")
    lines.push(
      "These are your own Claude Code hooks, not opencode's. A failed hook's " +
        "contribution to the session is missing and the turn succeeds anyway. Only the " +
        "hook's stderr is shown: its stdout is spliced into the model's context and has " +
        "no business in a bug report.",
    )
  }

  const settingsFindings = report.claudeSettings ?? []
  if (settingsFindings.length > 0) {
    lines.push("")
    lines.push("**Claude Code settings the proxy bypasses**")
    lines.push("")
    lines.push(...formatClaudeSettingsFindings(settingsFindings))
  }

  if (report.ohMyOpencode) {
    lines.push("")
    lines.push("**oh-my-opencode's `task` tool**")
    lines.push("")
    lines.push(...formatOhMyOpencodeTask(report.ohMyOpencode))
  }
  if (report.webfetchRoute) {
    lines.push("")
    lines.push("**Web pages without opencode's `webfetch`**")
    lines.push("")
    lines.push(...formatWebfetchRoute(report.webfetchRoute))
  }

  lines.push("")
  lines.push("**opencode read rules on Claude's own Read**")
  lines.push("")
  lines.push(...formatReadRules(report.readRules))

  if (report.modelCatalog) {
    lines.push("")
    lines.push("**Model catalog from the Claude CLI**")
    lines.push("")
    lines.push(...formatModelCatalog(report.modelCatalog))
  }

  if (report.userModelLimits && report.userModelLimits.size > 0) {
    lines.push("")
    lines.push("**Model limits you set**")
    lines.push("")
    lines.push(...formatUserModelLimits(report.userModelLimits))
  }

  if (report.accountUsage) {
    lines.push("")
    lines.push("**Account usage**")
    lines.push("")
    lines.push(...formatAccountUsage(report.accountUsage))
  }

  if (report.loginExpiry) {
    lines.push("")
    lines.push("**Account logins**")
    lines.push("")
    lines.push(...formatLoginExpiries(report.loginExpiry))
  }

  if (report.apiCredits?.configured) {
    lines.push("")
    lines.push("**API credit**")
    lines.push("")
    lines.push(...formatApiCredits(report.apiCredits))
  }

  if (
    report.funds &&
    (report.funds.extra.size > 0 || report.funds.consents.size > 0 || report.funds.reads.size > 0)
  ) {
    lines.push("")
    lines.push("**Extra usage**")
    lines.push("")
    lines.push(...formatFunds(report.funds, Date.now(), report.extraUsageIntervalMs ?? null))
  }

  if (report.turnEstimate) {
    lines.push("")
    lines.push("**Progress estimate**")
    lines.push("")
    lines.push(...formatTurnEstimate(report.turnEstimate))
  }

  lines.push("")
  lines.push("**Background subagents**")
  lines.push("")
  lines.push(...formatBackgroundSubagents(report.backgroundSubagents))

  lines.push("")
  lines.push("**Budgets and caps**")
  lines.push("")
  lines.push(...formatBudgets(report.budgets))

  if (report.cacheKeepalive) {
    lines.push("")
    lines.push("**Cache keepalive**")
    lines.push("")
    lines.push(...formatCacheKeepalive(report.cacheKeepalive))
  }

  lines.push("")
  lines.push("**Plan usage**")
  lines.push("")
  switch (report.planUsage.status) {
    case "ok":
      lines.push("```text")
      lines.push(report.planUsage.text)
      lines.push("```")
      break
    case "failed":
      lines.push(`Could not read it from the CLI: ${report.planUsage.error}`)
      break
    case "not-requested":
      lines.push(
        "Not checked. Run `/claude-code-doctor usage` for the account's plan windows and " +
          "reset times, straight from the CLI. It costs no tokens, but it does start a " +
          "`claude` process, so it runs your `SessionStart` hooks and takes a few seconds.",
      )
      break
  }

  const stderr = report.processes.filter((proc) => proc.lastStderr)
  if (stderr.length > 0) {
    lines.push("")
    lines.push("**Last stderr**")
    lines.push("")
    for (const proc of stderr) {
      lines.push(`\`${proc.session}\`:`)
      lines.push("")
      lines.push("```text")
      lines.push(proc.lastStderr!.trimEnd())
      lines.push("```")
    }
  }

  return lines.join("\n")
}

/**
 * opencode's own `read` rules as the last spawn mapped them (h #g243).
 *
 * A recorded read for the reason the background gate is one: the mapping
 * needs a spawn's cwd, worktree and host dialect. "No spawn has run yet" is a
 * real answer and says so rather than printing as "nothing is denied", which
 * is the one thing an operator must not be told by mistake here.
 *
 * The free text in this section is the operator's OWN patterns rather than
 * anything the plugin wrote, so a bundle withholds them through
 * `withholdFreeText` and only the counts survive.
 */
/**
 * The limits the operator set under `provider.claude-code.models`, as the last
 * registration applied them. Model ids and numbers only, so a bundle keeps it.
 */
/**
 * The Claude settings check's findings (h #g354). Only the matcher, the event,
 * the file and the tool names are printed: nothing else is read from a
 * settings file.
 */
export function formatClaudeSettingsFindings(findings: readonly ClaudeSettingsFinding[]): string[] {
  const lines: string[] = []
  const hooks = findings.filter((finding) => finding.kind === "hook-matcher")
  const sandboxes = findings.filter((finding) => finding.kind === "sandbox")
  if (hooks.length > 0) {
    lines.push("| file | event | matcher | names | match instead |")
    lines.push("|---|---|---|---|---|")
    for (const finding of hooks) {
      lines.push(
        `| \`${finding.path}\` | ${finding.event} | \`${tableCell(finding.matcher)}\` | ${finding.tool} | \`${tableCell(finding.spelling)}\` |`,
      )
    }
    lines.push("")
    lines.push(
      "Each tool above is proxied: Claude Code's own tool is disallowed and the call runs in opencode under the " +
        "`mcp__opencode_proxy__` name, so a hook matching only the Claude name never runs. Add the name on the " +
        "right to the matcher (`Bash|mcp__opencode_proxy__bash`), or take the tool out of `proxyTools`.",
    )
  }
  if (sandboxes.length > 0) {
    if (lines.length > 0) lines.push("")
    lines.push(
      `\`sandbox.enabled\` is set in ${sandboxes.map((finding) => `\`${finding.path}\``).join(", ")}. ` +
        "It sandboxes Claude Code's own Bash, which this install does not use: the proxied bash " +
        "(`mcp__opencode_proxy__bash`) runs in opencode, outside the sandbox, under opencode's permissions. " +
        "To keep Claude Code's sandbox, take `Bash` out of `proxyTools`.",
    )
  }
  return lines
}

const WEBFETCH_OFF_REASONS: Record<WebfetchOffReason, string> = {
  denied: "opencode's `webfetch` permission is `deny` for the agent of the last spawn",
  asks: "opencode's `webfetch` permission is `ask` for the agent of the last spawn",
  "some-urls":
    "opencode's `webfetch` permission treats some pages differently for the agent of the last spawn. Its patterns " +
    "match whole URLs and Claude's rules match hosts, so they are not carried over",
  policy: "a `policies` entry in opencode's config limits `webfetch`",
  unreadable: "opencode did not say what its `webfetch` permission is for the agent of the last spawn",
}

/** What an opencode without a `webfetch` tool leaves Claude with (h #g366). */
export function formatWebfetchRoute(route: WebfetchRoute): string[] {
  if (route.by === "claude") {
    return [
      "This opencode has no `webfetch` tool, so Claude opens pages with its own WebFetch. That tool does not ask " +
        "opencode; it is on because opencode's `webfetch` permission is a plain `allow` for the agent of the last spawn.",
    ]
  }
  return [
    "Nothing opens web pages for Claude: this opencode has no `webfetch` tool, and Claude's own WebFetch, which " +
      `does not ask opencode, stays off because ${WEBFETCH_OFF_REASONS[route.reason]}.`,
    "",
    "Make `webfetch` a plain `allow` for that agent to have Claude's own tool, or set " +
      '`proxyOpencodeTools: ["execute"]`: the `fetch` in opencode\'s Code Mode asks the `webfetch` permission itself.',
  ]
}

/** What does not work while oh-my-opencode's `task` runs Claude's subagents (h #g361). */
export function formatOhMyOpencodeTask(task: OhMyOpencodeTask): string[] {
  return [
    "oh-my-opencode (oh-my-openagent) replaces opencode's `task` in this opencode, so every subagent Claude " +
      "starts runs through it.",
    "",
    "| what | here | with its `task` |",
    "|---|---|---|",
    `| \`background: true\` on a dispatch | ${task.background ? "offered to Claude" : "off in this opencode"} | ` +
      "ignored, the subagent runs in the foreground (its own field is `run_in_background`) |",
    `| the dispatch form's model, effort and account | ${task.dispatchForm ? '`subagentDispatch: "ask"`' : "form off"} | ` +
      "not applied, it adds a line to the subagent's prompt and the answer no longer finds its subagent |",
    "| its `category`, `load_skills`, `run_in_background` | not offered to Claude | the proxied `task` has a fixed set of fields |",
    "",
    'To use opencode\'s own `task`, put `"disabled_tools": ["task"]` under `"[opencode]"` in oh-my-opencode\'s ' +
      "config (`~/.omo/omo.jsonc`) and restart opencode. To keep its `task`, leave the dispatch form off and do " +
      "not count on background subagents. Read in oh-my-opencode 5.1.164.",
  ]
}

export function formatUserModelLimits(limits: ReadonlyMap<string, UserModelLimit>): string[] {
  const cell = (value: number | undefined) => (value === undefined ? "built-in" : String(value))
  const lines = [
    "They win over the built-in catalog and the window the Claude CLI reports. " +
      "A field left out keeps the built-in value.",
    "",
    "| Model | context | input | output |",
    "|---|---|---|---|",
  ]
  for (const [model, limit] of [...limits].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`| \`${model}\` | ${cell(limit.context)} | ${cell(limit.input)} | ${cell(limit.output)} |`)
  }
  return lines
}

/**
 * What the model probe (h #g279) changed about the registered catalog. Every
 * value here is a model id, a version, a number or a kebab reason token, so a
 * bundle keeps the section as it is.
 */
export function formatModelCatalog(snapshot: CliModelCatalogSnapshot): string[] {
  if (!snapshot.enabled) {
    return ["Off (`cliModelCatalog: false`): the built-in catalog is registered as it ships."]
  }
  const refresh = snapshot.refresh
  const probe =
    refresh?.status === "learned"
      ? `Probed in this process (${refresh.spawns} spawns, ${formatAge(refresh.ms)}); it applies from the next start on opencode 1.`
      : refresh?.status === "failed"
        ? `The probe in this process failed (\`${refresh.reason}\`) after ${refresh.spawns} spawns.`
        : refresh?.status === "skipped"
          ? `No probe in this process (\`${refresh.reason}\`).`
          : undefined
  const entry = snapshot.entry
  if (!entry) {
    return [
      "No answer stored for the installed `claude` yet, so the built-in catalog is registered.",
      ...(probe ? ["", probe] : []),
    ]
  }
  const version = entry.cliVersion ? `Claude Code ${entry.cliVersion}` : "the installed `claude`"
  if (entry.refused) {
    return [
      `${version} refused the probe (\`${entry.refused}\`), so the built-in catalog is ` +
        "registered. It is asked again a day later, or as soon as `claude` is updated.",
    ]
  }
  const lines = [`Registered as ${version} describes it (probed ${formatAge(Date.now() - entry.probedAt)} ago).`]
  lines.push("")
  if (snapshot.changed.length === 0 && snapshot.added.length === 0) {
    lines.push("It agrees with the built-in catalog on every window and effort level.")
  }
  if (snapshot.changed.length > 0) {
    lines.push("| Model | Field | Built-in | CLI |")
    lines.push("|---|---|---|---|")
    for (const change of snapshot.changed) {
      lines.push(`| \`${change.id}\` | ${change.field} | ${change.catalog} | ${change.cli} |`)
    }
  }
  if (snapshot.added.length > 0) {
    lines.push("")
    lines.push(
      `Added from the CLI's own picker, with no price (cost 0 means unknown): ${list(snapshot.added.map((id) => `\`${id}\``))}.`,
    )
  }
  if (snapshot.unknown.length > 0) {
    lines.push("")
    lines.push(
      "Not known to this `claude`, so it runs them on fallback limits: " +
        list(
          snapshot.unknown.map((id) => {
            const floor = modelCliFloor(id)
            return floor ? `\`${id}\` (needs ${floor})` : `\`${id}\``
          }),
        ) +
        ". Run `claude update`.",
    )
  }
  if (probe) lines.push("", probe)
  return lines
}

function formatReadRules(mapping: ReadRuleMapping | undefined): string[] {
  const lines: string[] = []
  if (!mapping) {
    lines.push(
      "Not mapped yet: no `claude` spawn has been planned in this process. The next " +
        "message in a Claude Code session resolves them.",
    )
    return lines
  }
  if (!mapping.enabled) {
    lines.push(
      "Off (`mapReadRules: false`). opencode's `read` rules reach its own tools only, so " +
        "a file opencode would refuse is still readable by the Read the CLI runs itself.",
    )
    return lines
  }

  if (mapping.deny.length === 0) {
    lines.push(
      "No `deny` rule to map. opencode's defaults only `ask` for `.env` files, and an ask " +
        "cannot be carried onto a spawn that has nobody to ask (see below).",
    )
  } else {
    lines.push(`Denied on Claude's own Read (${mapping.deny.length}):`)
    lines.push("")
    for (const rule of mapping.deny) lines.push(`- \`${rule}\``)
  }

  if (mapping.ask.length > 0) {
    lines.push("")
    lines.push(`Not enforced, because they are \`ask\` rules (${mapping.ask.length}):`)
    lines.push("")
    for (const pattern of mapping.ask) lines.push(`- \`${pattern}\``)
    lines.push("")
    lines.push(
      "A headless spawn runs with the skip flag and there is no one for the CLI to ask, so " +
        "an `ask` is reported rather than silently promoted to a deny. To close one, make it " +
        "`deny` in opencode's `permission.read`, or add `Read` to `proxyTools` so the read " +
        "runs in opencode and its own prompt applies.",
    )
  }

  if (mapping.unmapped.length > 0) {
    lines.push("")
    lines.push(`Deny rules that could NOT be mapped (${mapping.unmapped.length}):`)
    lines.push("")
    for (const refused of mapping.unmapped) {
      lines.push(`- \`${refused.pattern}\`: ${describeReadPatternRefusal(refused.reason)}`)
    }
  }

  if (mapping.shadowedAllows.length > 0) {
    lines.push("")
    lines.push(`Allow rules a mapped deny now shadows (${mapping.shadowedAllows.length}):`)
    lines.push("")
    for (const pattern of mapping.shadowedAllows) lines.push(`- \`${pattern}\``)
    lines.push("")
    lines.push(
      "Claude Code's deny beats its allow, so an exception opencode would carve out of a " +
        "deny cannot be expressed: Claude refuses these where opencode would allow them.",
    )
  }

  return lines
}

/**
 * What each account's usage windows looked like the last time Claude Code said
 * (h #g244): the reading, its reset, how old it is, and which warning
 * thresholds a `▌ **usage:**` note already announced in that window. A window
 * whose reset has passed is listed as over rather than dropped, because "the
 * last reading is from before the reset" is itself the answer to "why is the
 * sidebar empty".
 */
function formatAccountUsage(usage: AccountUsage, now: number = Date.now()): string[] {
  const rows: string[] = []
  for (const account of [...usage.keys()].sort()) {
    for (const [window, entry] of usage.get(account)!) {
      const used =
        entry.status === "rejected" && entry.utilization === null
          ? "out"
          : entry.utilization === null
            ? "unknown"
            : `${usagePercent(entry.utilization)}%`
      const resets =
        entry.resetsAt !== undefined
          ? formatResetsAtLocal(entry.resetsAt) ?? "unknown"
          : entry.resetsText
            ? tableCell(entry.resetsText)
            : "unknown"
      rows.push(
        `| ${account} | ${window} | ${used} | ${entry.status} | ${resets}${
          isReadingCurrent(entry, now) ? "" : " (window over)"
        } | ${formatAge(Math.max(0, now - entry.observedAt))} ago | ${
          entry.noted.length > 0 ? entry.noted.map((t) => `${t}%`).join(", ") : "none"
        } |`,
      )
    }
  }
  if (rows.length === 0) {
    return [
      "No reading yet. Claude Code reports an account's usage on the stream when its view " +
        "of the limits changes, usually on the first turn of a process; the interactive " +
        "transport reports nothing until a limit.",
    ]
  }
  return [
    "| account | window | used | status | resets | observed | noted at |",
    "|---|---|---|---|---|---|---|",
    ...rows,
  ]
}

/**
 * When each account's stored claude.ai login ends (h #g301): the date the CLI
 * put on its last `result`, how long that leaves, and whether the `▌ **login:**`
 * note is due or already said. A date and a count, nothing of the login.
 */
function formatLoginExpiries(logins: LoginExpiries, now: number = Date.now()): string[] {
  if (logins.size === 0) {
    return [
      "No date yet. Claude Code 2.1.318 and later put the date a stored claude.ai login " +
        "ends on every result; an API key, a token from the environment and an older CLI " +
        "report none, and the interactive transport has no result to read it from.",
    ]
  }
  const rows = [...logins.keys()].sort().map((account) => {
    const record = logins.get(account)!
    const left = record.expiresAt - now
    const remaining =
      left <= 0
        ? "passed, may have ended"
        : left >= DAY_MS
          ? `${Math.floor(left / DAY_MS)} days`
          : formatAge(left)
    const note =
      record.warnDays === 0
        ? "off"
        : isLoginNoted(record)
          ? "said"
          : isLoginExpiryDue(record, now)
            ? "due on the next served turn"
            : `from ${record.warnDays} days out`
    return `| ${account} | ${formatResetsAtLocal(record.expiresAt) ?? "unknown"} | ${remaining} | ${formatAge(
      Math.max(0, now - record.observedAt),
    )} ago | ${note} |`
  })
  return [
    "| account | login ends | left | observed | note |",
    "|---|---|---|---|---|",
    ...rows,
    "",
    "The date is Claude Code's own, and the login can end up to 3 days sooner. " +
      "Log in again with `claude auth login` (`CLAUDE_CONFIG_DIR=<dir> claude auth login` for a named account).",
  ]
}

/** Why an `apiCredits` line is not shown, in words, from its refusal token. */
const API_CREDIT_REFUSALS: Record<string, string> = {
  "not-an-api-key": "it logs in with a claude.ai account, not an API key",
  "no-credential": "Claude Code reported no credential for it",
}

const localDay = (ms: number) => {
  const when = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, "0")
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`
}

/** What a figure says: an amount left (and whether it is confirmed), or an amount spent. */
function apiCreditAmount(figure: ApiCreditFigure): string {
  const { leftUsd, grantUsd, unpriced } = figure
  if (leftUsd === undefined) return `${unpriced > 0 ? "≥" : ""}${formatCreditUsd(figure.spentUsd)} spent`
  const over = leftUsd < 0
  const amount = `${unpriced > 0 ? (over ? "≥" : "≤") : ""}${formatCreditUsd(leftUsd)}`
  const of = grantUsd === undefined ? (over ? " over" : " left") : over ? ` over ${formatGrantUsd(grantUsd)}` : ` of ${formatGrantUsd(grantUsd)} left`
  return `${amount}${of}${figure.basis === "grant" ? ", unconfirmed" : ""}`
}

/** The period a figure counts, and from what. */
function apiCreditPeriodText(figure: ApiCreditFigure): string {
  if (figure.basis === "spent") return `${new Date(figure.since).toISOString().slice(0, 7)} (calendar month, UTC)`
  if (figure.basis === "grant") return `${localDay(figure.since)} to ${localDay(figure.until ?? figure.since)}, from the grant`
  return `since the Console balance${figure.until === undefined ? "" : `, until ${localDay(figure.until)}`}`
}

/**
 * `apiCredits` (h #g343, h #g358): per configured account, what is left or
 * spent, the period and the calls counted, what the operator set, why a line
 * is not shown, and what to set when it cannot say what is left. Amounts,
 * dates, counts and account names only.
 */
export function formatApiCredits(snapshot: ApiCreditSnapshot, now: number = Date.now()): string[] {
  const out: string[] = []
  if (snapshot.accounts.length > 0) {
    out.push("| account | credit | counted | calls | settings | line |", "|---|---|---|---|---|---|")
    for (const entry of snapshot.accounts) {
      const { grantUsd, renewalDay, calibration } = entry.plan
      const settings = [
        ...(grantUsd !== undefined ? [`grant ${formatGrantUsd(grantUsd)}`] : []),
        ...(renewalDay !== undefined ? [`renews on day ${renewalDay}`] : []),
        ...(calibration
          ? [`Console balance ${formatCreditUsd(calibration.balanceUsd)} at ${formatResetsAtLocal(calibration.at) ?? "unknown"}`]
          : []),
      ].join("; ")
      const figure = entry.figure ? currentFigure(entry.figure, now) : undefined
      const calls = figure ? `${figure.calls}${figure.unpriced > 0 ? `, ${figure.unpriced} unpriced` : ""}` : "-"
      const line = entry.refused
        ? `not shown: ${API_CREDIT_REFUSALS[entry.refused] ?? entry.refused}`
        : figure
          ? `shown, ${entry.transcripts} transcripts read${entry.login ? `, login: ${entry.login}` : ""}`
          : "waiting for the first read"
      out.push(
        `| ${entry.account} | ${figure ? apiCreditAmount(figure) : "-"} | ${figure ? apiCreditPeriodText(figure) : "-"} | ${calls} | ${settings || "none"} | ${line} |`,
      )
    }
    out.push("")
  }
  for (const problem of snapshot.problems) {
    out.push(`- Ignored \`apiCredits\` setting: account \`${problem.account}\`, \`${problem.field}\` (${problem.reason}).`)
  }
  if (snapshot.problems.length > 0) out.push("")
  // What to set, for the accounts whose line can be shown: what is counted now
  // depends on the settings and the clock alone.
  const bases = new Set(snapshot.accounts.filter((entry) => !entry.refused).map((entry) => creditPeriod(entry.plan, now).basis))
  if (bases.has("spent")) {
    out.push(
      "The plugin never guesses how much credit an account has: to see what is left, read the remaining balance, the " +
        "total and \"Expires on\" on the Claude Console's Billing page and set `consoleBalanceUsd` with " +
        "`consoleBalanceAt` (when you read it), `grantUsd`, and `renewalDay` (the day it expires).",
      "",
    )
  }
  if (bases.has("grant")) {
    out.push(
      "`unconfirmed`: no balance read since the last renewal says the new credit arrived, so this counts down from " +
        "your `grantUsd`. Read the balance on the Claude Console's Billing page and set `consoleBalanceUsd` with " +
        "`consoleBalanceAt` to confirm it.",
      "",
    )
  }
  out.push(
    "Counted from this machine's transcripts of the account and priced per call at list price; the Console's " +
      "Billing page has the last word. Calls Claude Code writes no transcript for (a `/btw` side question, a lean " +
      "title or generate call) are not counted.",
  )
  return out
}

/**
 * When each account is read next (h #g344): never for an API-key login, the
 * end of a backoff, else the interval after the last attempt any process
 * made; `off` when the watch is not running in this process.
 */
function nextExtraUsageRead(state: ExtraUsageReadState, intervalMs: number | null, now: number): string {
  if (state.apiKeyAt !== undefined) return "never (API-key login)"
  if (intervalMs === null) return "off"
  const at = Math.max(state.notBefore ?? 0, state.attemptedAt === undefined ? 0 : state.attemptedAt + intervalMs)
  if (at <= now) return "next pass"
  const backoff = state.notBefore !== undefined && state.notBefore >= at
  return `in ${formatAge(at - now)}${backoff ? " (backoff)" : ""}`
}

function formatFunds(funds: FundsStore, now: number = Date.now(), intervalMs: number | null = null): string[] {
  const lines: string[] = []
  if (funds.extra.size > 0) {
    lines.push("| account | extra usage | spent | monthly limit | read |", "|---|---|---|---|---|")
    for (const account of [...funds.extra.keys()].sort()) {
      const reading = funds.extra.get(account)!
      const money = (minor: number | undefined) =>
        minor === undefined ? "unknown" : formatMinor(minor, reading.decimals, reading.currency)
      const age = `${formatAge(Math.max(0, now - reading.observedAt))} ago`
      lines.push(
        `| ${account} | ${reading.enabled ? (reading.limitReached ? "on, limit reached" : "on") : "off"} | ${
          reading.enabled ? money(reading.usedMinor) : "-"
        } | ${reading.enabled ? money(reading.limitMinor) : "-"} | ${
          isExtraUsageReadingStale(reading, now) ? `${age}, old` : age
        } |`,
      )
    }
  }
  if (funds.reads.size > 0) {
    if (lines.length > 0) lines.push("")
    lines.push("| account | last read | last refusal | next read |", "|---|---|---|---|")
    for (const account of [...funds.reads.keys()].sort()) {
      const state = funds.reads.get(account)!
      const attempted =
        state.attemptedAt === undefined ? "-" : `${formatAge(Math.max(0, now - state.attemptedAt))} ago`
      const refusal =
        state.refusal === undefined
          ? "-"
          : `${state.refusal}, ${formatAge(Math.max(0, now - (state.refusedAt ?? now)))} ago${
              state.failures && state.failures > 1 ? ` (${state.failures} in a row)` : ""
            }`
      lines.push(`| ${account} | ${attempted} | ${refusal} | ${nextExtraUsageRead(state, intervalMs, now)} |`)
    }
  }
  if (funds.consents.size > 0) {
    if (lines.length > 0) lines.push("")
    lines.push("| account | kept on extra usage until |", "|---|---|")
    for (const account of [...funds.consents.keys()].sort()) {
      lines.push(`| ${account} | ${formatResetsAtLocal(funds.consents.get(account)!.until) ?? "unknown"} |`)
    }
  }
  lines.push(
    "",
    "Read from Claude's own usage endpoint with each account's login (`showExtraUsage`), at most once per " +
      "interval per account over every opencode process on this machine; an API-key login has no extra usage " +
      "and is not read. A refusal that says nothing about the account (429, 5xx, a timeout) keeps the reading " +
      "and backs off; one that does (no login, 401, 403) deletes it. A reading not replaced for two intervals " +
      "is old, and one older than 12 hours is dropped.",
  )
  return lines
}

/**
 * How the sidebar's progress estimate has done on this install's own turns
 * (h #g251): every recorded turn estimated at its start from the rest of its
 * agent and model's record (leave-one-out), and how far off that was. These
 * are the same errors the model's calibration is fitted on, so this section
 * is what to read before believing a bar: a key that is typically off by a
 * factor of three is telling you its turns vary that much, not that the
 * arithmetic is wrong.
 */
function formatTurnEstimate(assessment: TurnEstimateAssessment): string[] {
  if (assessment.keys.length === 0) {
    return [
      "No turns recorded yet. The server half records one per served turn in " +
        "`turn-history.json`; the sidebar draws a bar once an agent has " +
        `${MIN_TURN_SAMPLES} under one model, or that many across its other models.`,
    ]
  }
  const percent = (share: number | undefined) => (share === undefined ? "n/a" : `${Math.round(share * 100)}%`)
  const lines = [
    assessment.residuals === 0
      ? "No leave-one-out error to calibrate on yet, so the band is the normal curve's."
      : `The band is calibrated on ${assessment.residuals} leave-one-out error${assessment.residuals === 1 ? "" : "s"}, ` +
        `which weigh ${percent(assessment.calibrationWeight)} against the normal curve: the curve counts as ` +
        `${CALIBRATION_PRIOR_RESIDUALS}, so the measured spread takes over as they accrue.`,
    "",
    "| agent/model | turns | failed | typical | assessed | off by | outran | in band |",
    "|---|---|---|---|---|---|---|---|",
  ]
  for (const key of assessment.keys) {
    lines.push(
      `| ${tableCell(key.key)} | ${key.turns} | ${key.failed} | ${key.turns > 0 ? formatAge(key.typicalMs) : "n/a"} | ` +
        `${key.assessed} | ${key.missFactor === undefined ? "n/a" : `×${key.missFactor.toFixed(1)}`} | ` +
        `${percent(key.overShare)} | ${percent(key.inBandShare)} |`,
    )
  }
  lines.push("")
  lines.push(
    "Each turn is estimated at its start from the rest of its record. `off by` is the typical factor " +
      "between that estimate and what the turn took, either way (×1.5 is 50% off); `outran` is the " +
      "share that took longer than estimated, and half is unbiased; `in band` is the share that ended " +
      "inside the band the bar draws, and half is calibrated. A turn that ended on a failed tool is " +
      "counted under `failed` and never read.",
  )
  return lines
}

/** The progress estimate's record, assessed; absent when the store cannot be read. */
function assessTurnEstimate(): TurnEstimateAssessment | undefined {
  try {
    return buildTurnModel(createTurnHistoryReader().read()).assess()
  } catch {
    return undefined
  }
}

/**
 * Why Claude does or does not offer `background` on this host, plus what this
 * process has collected or cancelled.
 *
 * The gate is a recorded read, not a recompute: it comes off opencode's live
 * tool registry while a turn plans its proxy tools (`liveTaskSupportsBackground`),
 * and the doctor may well run before any turn has. "Not read yet" is therefore
 * a real answer and says so rather than guessing `false`, which would read as
 * "your host cannot do this".
 */
function formatBackgroundSubagents(state: {
  gate: BackgroundSubagentGate | undefined
  ledgers: BackgroundTaskLedger[]
  running?: BackgroundRunningCount
  cap?: number
}): string[] {
  const lines: string[] = []
  // The count stays first (h #g231); the cap is the line that gives it meaning.
  if (state.running) {
    lines.push(...formatRunningCount(state.running))
    lines.push("")
  }
  lines.push(
    state.cap === undefined
      ? "maxBackgroundSubagents: off (no cap)"
      : `maxBackgroundSubagents: ${state.cap} at once; a background dispatch over it is refused whole`,
  )
  lines.push("")
  const gate = state.gate
  if (!gate) {
    lines.push(
      "Not read yet this process. The gate is resolved the first time a turn plans its " +
        "proxy tools, so send one message and run this again.",
    )
  } else {
    lines.push("| Field | Value |")
    lines.push("|---|---|")
    if (gate.everyDispatch) {
      // opencode 2.3.0 and later (h #g321): nothing to offer, every call is one.
      lines.push("| every subagent runs in the background | yes (opencode 2.3.0 and later) |")
      lines.push("| `background` offered to Claude | no (there is no foreground dispatch to choose) |")
    } else {
      lines.push(`| \`background\` offered to Claude | ${gate.supported ? "yes" : "no"} |`)
    }
    lines.push(
      `| \`task_status\` / \`task_cancel\` | ${gate.supported ? "registered" : "not registered"} |`,
    )
    lines.push(`| opencode API | ${gate.hostApi} |`)
    if (gate.hostVersion) lines.push(`| opencode version | ${gate.hostVersion} |`)
    lines.push(`| decided from | ${describeBackgroundGateSource(gate)} |`)
    lines.push(`| read | ${formatAge(Math.max(0, Date.now() - gate.at))} ago |`)
    if (!gate.supported && gate.hostApi === "v1") {
      lines.push("")
      lines.push(
        "opencode 1.x keeps background subagents behind a flag on its OWN process: set " +
          "`OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` (or the blanket " +
          "`OPENCODE_EXPERIMENTAL`) in opencode's environment and restart it. The plugin " +
          "never reads that variable itself; it reads whether opencode's advertised `task` " +
          "schema carries a `background` property, which is how opencode publishes the flag.",
      )
    }
  }

  const active = state.ledgers.filter(
    (ledger) => ledger.collected.length > 0 || ledger.cancelled.length > 0,
  )
  lines.push("")
  if (active.length === 0) {
    lines.push("No background task has been collected or cancelled by this process.")
  } else {
    lines.push("| session | collected | cancelled |")
    lines.push("|---|---|---|")
    for (const ledger of active) {
      lines.push(
        `| ${describeSessionKey(ledger.sessionKey).session} | ${list(ledger.collected)} | ${list(
          ledger.cancelled,
        )} |`,
      )
    }
    lines.push("")
    lines.push(
      "A collected task is one this conversation read back with `task_status`, or was told " +
        "about by opencode's own completion notification; a result is handed over once.",
    )
  }
  return lines
}

/**
 * The count first, because it is the question an operator running several
 * background subagents actually has: how many are working right now. Counted
 * from the dispatches Claude made through this opencode process, by the same
 * running test `task_status` applies, so a subagent a native model or another
 * opencode window started is not in it, and nothing here consumes a result.
 */
function formatRunningCount(count: BackgroundRunningCount): string[] {
  if (count.started === 0) {
    return ["running now: 0 (none started by this process)"]
  }
  const lines = [`running now: ${count.running} (of ${count.started} started by this process)`]
  if (count.unreadable > 0) {
    lines.push("")
    lines.push(
      `${count.unreadable} could not be read from opencode (deleted, or no session route on ` +
        "this build) and are not counted as running.",
    )
  }
  return lines
}

/**
 * The session budget and the per-agent CLI caps (h #g245). Spend is what this
 * process recorded from `result` frames; a restart starts it again, which the
 * section says, because a number that silently resets reads as wrong.
 */
function formatBudgets(budgets: DoctorBudgets): string[] {
  const lines: string[] = []
  lines.push("| Field | Value |")
  lines.push("|---|---|")
  lines.push(
    `| maxBudgetUsd | ${
      budgets.maxBudgetUsd === undefined ? "off (no cap)" : formatUsd(budgets.maxBudgetUsd)
    } |`,
  )
  if (budgets.maxBudgetUsd !== undefined) {
    const warnAt = budgets.warnAt.map((percent) => `${percent}%`).join(", ")
    lines.push(`| budgetWarnAt | ${warnAt || "none"} |`)
  }
  lines.push(`| defaultSubagentMaxTurns | ${budgets.subagentDefaults.maxTurns ?? "unset"} |`)
  lines.push(
    `| defaultSubagentMaxBudgetUsd | ${
      budgets.subagentDefaults.maxBudgetUsd === undefined
        ? "unset"
        : formatUsd(budgets.subagentDefaults.maxBudgetUsd)
    } |`,
  )
  if (budgets.maxBudgetUsd === undefined) return lines
  lines.push("")
  if (budgets.sessions.length === 0) {
    lines.push("No spend recorded by this process yet.")
  } else {
    lines.push("| session | spent | of cap | subagents counted |")
    lines.push("|---|---|---|---|")
    for (const row of budgets.sessions) {
      const percent = Math.round((row.spentUsd / budgets.maxBudgetUsd) * 100)
      lines.push(`| ${row.session} | ${formatUsd(row.spentUsd)} | ${percent}% | ${row.children} |`)
    }
  }
  lines.push("")
  lines.push(
    "In memory only: an opencode restart starts every conversation's ledger again (a resumed " +
      "Claude session's first result restores its own earlier total). A conversation at its " +
      "cap ends each new turn before anything is spawned.",
  )
  return lines
}

/**
 * `cacheKeepalive` (h #g330): whether it is on for this provider, what this
 * process sent and skipped, and when each conversation's next ping is due.
 * The counters are process-wide, so a provider with it off can still show
 * another provider's pings.
 */
export function formatCacheKeepalive(
  state: { cap: number; interactive: boolean; snapshot: KeepaliveSnapshot },
  now: number = Date.now(),
): string[] {
  const lines: string[] = []
  const { cap, snapshot } = state
  lines.push("| Field | Value |")
  lines.push("|---|---|")
  lines.push(
    `| cacheKeepalive | ${cap > 0 ? `on, at most ${cap} ping${cap === 1 ? "" : "s"} per idle stretch` : "off"} |`,
  )
  lines.push(`| pings sent | ${snapshot.sent} |`)
  lines.push(`| opencode warming pings counted as pings | ${snapshot.generate} |`)
  lines.push(
    `| skipped | ${
      snapshot.skipped.length
        ? snapshot.skipped.map((row) => `${row.reason} ${row.count}`).join(", ")
        : "none"
    } |`,
  )
  if (state.interactive) {
    lines.push("")
    lines.push(
      "The interactive transport gets no keepalive pings: it has no control channel for a " +
        "`side_question`, and Claude Code's TUI has an idle compaction of its own for a large context.",
    )
  }
  lines.push("")
  if (snapshot.scheduled.length === 0) {
    lines.push("No ping is scheduled.")
  } else {
    lines.push("| session | next ping | pings so far | cache expires |")
    lines.push("|---|---|---|---|")
    for (const row of snapshot.scheduled) {
      lines.push(
        `| ${describeSessionKey(row.sessionKey).session} | in ${formatAge(Math.max(0, row.nextAt - now))} | ` +
          `${row.pings} of ${row.cap} | in ${formatAge(Math.max(0, row.expiresAt - now))} |`,
      )
    }
  }
  lines.push("")
  lines.push(
    "A ping is a `side_question` on the conversation's live headless process at 0.9 of the TTL " +
      "its last call wrote (1-hour caches only), restarted by each ping. A ping's cost arrives in " +
      "the next result's running total, so `maxBudgetUsd` counts it there.",
  )
  return lines
}

/** The one sentence that explains the gate's answer on this major. */
function describeBackgroundGateSource(gate: BackgroundSubagentGate): string {
  if (gate.hostApi === "v2") {
    if (gate.everyDispatch) {
      return "opencode's version: 2.3.0 and later run every subagent in the background"
    }
    return "opencode 2 offers `background` unconditionally, so the registry is not consulted"
  }
  return gate.registryResolved
    ? "opencode's live `task` schema"
    : "opencode's live tool registry did not answer, so the answer defaulted to no"
}

/**
 * The security probe from the README: an unauthenticated `initialize` with the
 * right Host, no Origin and a JSON content type must be refused. 401 is the
 * patched behaviour; a 200 means this opencode window predates 0.13.2 and is
 * serving an open loopback port that executes Bash through opencode.
 *
 * Deliberately only `initialize`: a `tools/call` probe would run something.
 */
export async function checkProxyAuth(
  url: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 3000,
): Promise<ProxyAuthCheck> {
  let authority: string
  try {
    authority = new URL(url).host
  } catch {
    return { status: "skipped" }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", host: authority },
      body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }),
      signal: controller.signal,
    })
    // Drain so the socket is not left half-read.
    await response.text().catch(() => "")
    return response.status === 401
      ? { status: "ok", code: response.status }
      : { status: "unsafe", code: response.status }
  } catch (error) {
    return {
      status: "unreachable",
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    clearTimeout(timer)
  }
}

export interface GatherDoctorOptions {
  cliPath: string
  interactive: boolean
  turnStats: boolean
  /** The provider option; the row says whether the environment overrides it. */
  enableTodoTools?: boolean
  fetchImpl?: typeof fetch
  /** Whatever followed `/claude-code-doctor`; `usage` asks for plan usage. */
  argument?: string
  /** Seam for tests, threaded to `fetchPlanUsage`. */
  planUsageImpl?: typeof fetchPlanUsage
  /** The provider option, so the `usage` spawn strips a key like a turn does. */
  ignoreAnthropicApiKey?: boolean
  /** `CLAUDE_CONFIG_DIR` for the `usage` spawn; see `FetchPlanUsageOptions`. */
  configDir?: string
  /** Seam for tests: where the log is and whether it is on. */
  logFileImpl?: typeof describeLogFile
  /** Seam for tests: reads the tail of the log file. */
  readLogTailImpl?: (path: string, maxBytes: number) => string
  /** Seam for tests: fixes the per-bundle id salt and the home directory. */
  redactionContextImpl?: RedactionContext
  /** This provider's resolved `maxBudgetUsd` and `budgetWarnAt`. */
  maxBudgetUsd?: number
  budgetWarnAt?: number[]
  /** This provider's resolved `maxBackgroundSubagents`. */
  maxBackgroundSubagents?: number
  /** This provider's resolved `cacheKeepalive` (0 is off). */
  cacheKeepalive?: number
}

/** Assemble the live report. Never throws: a broken field reads as unknown. */
export async function gatherDoctorReport(
  options: GatherDoctorOptions,
): Promise<DoctorReport> {
  const providers = lastDiagnosticsProviders()
  const opencodeVersion =
    lastKnownOpencodeVersion() ??
    process.env.OPENCODE_VERSION ??
    (await detectOpencodeVersion().catch(() => undefined))
  const { claudeCliPath, ...base } = collectStartupDiagnostics(providers, opencodeVersion)
  const cliPath = options.cliPath || claudeCliPath
  const cli = await detectCliVersion(cliPath).catch(() => null)

  const processes = snapshotActiveProcesses()
  const seen = new Set<string>()
  const proxyServers: DoctorProxyRow[] = []
  for (const proc of processes) {
    if (!proc.proxyUrl || seen.has(proc.proxyUrl)) continue
    seen.add(proc.proxyUrl)
    proxyServers.push({
      url: proc.proxyUrl,
      auth: await checkProxyAuth(proc.proxyUrl, options.fetchImpl ?? fetch),
    })
  }

  // Opt-in, and after the cheap fields so a slow or wedged CLI cannot stop the
  // rest of the report being assembled.
  const planUsage: PlanUsage = wantsPlanUsage(options.argument ?? "")
    ? await (options.planUsageImpl ?? fetchPlanUsage)(cliPath, {
        ignoreAnthropicApiKey: options.ignoreAnthropicApiKey,
        configDir: options.configDir,
      })
    : { status: "not-requested" }

  return {
    plugin: base.plugin,
    // `describe`, not `check`: unthrottled, silent, and it claims no session.
    build: staleBuildWatch().describe(),
    opencode: base.opencode,
    claudeCli: { path: cliPath, version: cli?.raw ?? "not detected" },
    cwd: base.cwd,
    providers: base.providers,
    accounts: base.accounts,
    accountGroups: base.accountGroups,
    proxyTools: base.proxyTools,
    mcpServers: base.mcpServers,
    permissionPresets: base.permissionPresets,
    transport: base.transport,
    transportInUse: options.interactive ? "interactive" : "headless",
    interactiveMeasured:
      base.transport !== "headless" ||
      options.interactive ||
      processes.some((proc) => proc.transport === "interactive")
        ? { measured: INTERACTIVE_MEASURED_CLI, unmeasured: isUnmeasuredInteractiveCli(cli) }
        : undefined,
    planModeQuestion: base.planModeQuestion,
    subagentDispatch: base.subagentDispatch,
    subagentDispatchCrossGroup: base.subagentDispatchCrossGroup,
    turnStats: options.turnStats,
    todoTools: {
      option: options.enableTodoTools === true,
      envSet: process.env.CLAUDE_CODE_ENABLE_TODO_TOOLS !== undefined,
    },
    anthropicApiKeyInEnv: base.anthropicApiKeyInEnv,
    processes,
    pendingCalls: snapshotPendingProxyCalls(),
    proxyServers,
    readRules: snapshotReadRuleMapping(),
    mcpServerErrors: snapshotMcpServerErrors(),
    unconnectedConnectors: snapshotUnconnectedConnectors(),
    pluginLoadFailures: snapshotPluginLoadFailures(),
    hookFailures: snapshotHookFailures(),
    claudeSettings: (() => {
      try {
        return checkClaudeSettings({ ...claudeSettingsInputsFor(providers), cwd: base.cwd.resolved })
      } catch {
        return []
      }
    })(),
    ohMyOpencode: snapshotOhMyOpencodeTask(),
    webfetchRoute: snapshotWebfetchRoute(),
    planUsage,
    accountUsage: snapshotAccountUsage(),
    loginExpiry: snapshotLoginExpiries(),
    funds: snapshotFunds(),
    extraUsageIntervalMs: extraUsageWatchIntervalMs(),
    turnEstimate: assessTurnEstimate(),
    modelCatalog: snapshotCliModelCatalog(),
    userModelLimits: snapshotUserModelLimits(),
    apiCredits: snapshotApiCredits(),
    backgroundSubagents: {
      gate: snapshotBackgroundSubagentGate(),
      ledgers: snapshotBackgroundTasks(),
      running: await countRunningBackgroundTasks().catch(() => undefined),
      cap: options.maxBackgroundSubagents,
    },
    budgets: {
      maxBudgetUsd: options.maxBudgetUsd,
      warnAt: options.budgetWarnAt ?? [],
      subagentDefaults: getDefaultSubagentCliCaps(),
      sessions: snapshotBudgets(),
    },
    cacheKeepalive: {
      cap: options.cacheKeepalive ?? 0,
      interactive: options.interactive,
      snapshot: snapshotKeepalive(),
    },
  }
}

/**
 * `/claude-code-doctor bundle`: the same report, plus the recent warnings,
 * redacted so the whole thing can be pasted into a GitHub issue.
 *
 * The bundle is appended rather than woven in, and the two whole-report
 * rewrites (home to `~`, session ids to a per-bundle hash) run over the
 * joined text on purpose: the doctor table is what gets pasted along with the
 * log, so leaving `/Users/<name>/...` in the cwd row would defeat the section
 * below it. A plain `/claude-code-doctor`, and `usage`, are untouched.
 *
 * No new provider option and no new spawn: `bundle` reads the `argument` that
 * `usage` already parses (#g167), and unlike `usage` it starts no process at
 * all, so the report stays instant.
 */
export function decorateDoctorReport(report: string, options: GatherDoctorOptions): string {
  if (!wantsDiagnosticBundle(options.argument ?? "")) return report
  const context = options.redactionContextImpl ?? createRedactionContext()
  const logFile = (options.logFileImpl ?? describeLogFile)()
  const section = buildLogBundleSection({
    logPath: logFile.path,
    fileLogging: logFile.enabled,
    context,
    readTailImpl: options.readLogTailImpl,
  })
  return redactForPaste(`${report}\n\n${section}`, context)
}

/**
 * The report a bundle formats, with its free text withheld. A hook's stderr
 * and Claude Code's own sentences about a skipped MCP entry or a plugin that
 * did not load are not plugin-authored and can carry anything (a token in an
 * error, a URL with credentials), and the whole-report rewrites in
 * `decorateDoctorReport` only reach the home directory and session ids. The
 * name, category, kind, outcome and exit code stay: they are what a
 * maintainer reads first. A plain report keeps the text, because there it is
 * the user's own screen.
 */
export function withholdFreeText(report: DoctorReport): DoctorReport {
  const withhold = (text: string): string => (text ? `[redacted, ${text.length} chars]` : text)
  return {
    ...report,
    mcpServerErrors: report.mcpServerErrors.map((error) => ({
      ...error,
      message: withhold(error.message),
    })),
    pluginLoadFailures: report.pluginLoadFailures.map((failure) => ({
      ...failure,
      message: withhold(failure.message),
    })),
    hookFailures: report.hookFailures.map((failure) => ({
      ...failure,
      stderr: withhold(failure.stderr),
    })),
    // A hook matcher is the operator's own text, like a read rule's pattern.
    claudeSettings: report.claudeSettings?.map((finding) =>
      finding.kind === "hook-matcher" ? { ...finding, matcher: withhold(finding.matcher) } : finding,
    ),
    // The reset phrase the TUI printed is Claude Code's text, not the plugin's.
    accountUsage:
      report.accountUsage &&
      new Map(
        [...report.accountUsage].map(([account, windows]) => [
          account,
          new Map(
            [...windows].map(([window, entry]) => [
              window,
              entry.resetsText ? { ...entry, resetsText: withhold(entry.resetsText) } : entry,
            ]),
          ),
        ]),
      ),
    // The operator's own glob patterns. Not plugin-authored, so they follow
    // the same rule as a hook's stderr: the shape and the counts survive a
    // bundle, the text does not.
    readRules: report.readRules && {
      ...report.readRules,
      deny: report.readRules.deny.map(withhold),
      ask: report.readRules.ask.map(withhold),
      unmapped: report.readRules.unmapped.map((refused) => ({
        ...refused,
        pattern: withhold(refused.pattern),
      })),
      shadowedAllows: report.readRules.shadowedAllows.map(withhold),
    },
  }
}

/** Format a gathered report as the command answers it, bundle or not. */
export function renderDoctorReport(report: DoctorReport, options: GatherDoctorOptions): string {
  const bundle = wantsDiagnosticBundle(options.argument ?? "")
  return decorateDoctorReport(formatDoctorReport(bundle ? withholdFreeText(report) : report), options)
}

/** The whole command: gather, format, and never let a failure eat the answer. */
export async function buildDoctorReport(options: GatherDoctorOptions): Promise<string> {
  try {
    const report = await gatherDoctorReport(options)
    log.info("claude-code doctor report", {
      plugin: report.plugin,
      verdict: report.build.verdict,
      opencode: report.opencode,
      cwd: report.cwd,
      processes: report.processes.length,
      pendingCalls: report.pendingCalls.length,
      proxyServers: report.proxyServers.map((server) => server.auth.status),
      mcpServerErrors: report.mcpServerErrors.length,
      unconnectedConnectors: report.unconnectedConnectors?.length ?? 0,
      pluginLoadFailures: report.pluginLoadFailures.length,
      hookFailures: report.hookFailures.length,
      planUsage: report.planUsage.status,
      backgroundSubagents: report.backgroundSubagents.gate?.supported ?? "not read",
    })
    return renderDoctorReport(report, options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.warn("claude-code doctor failed to build its report", { error: message })
    return `${DOCTOR_MARKER}\n\nCould not build the report: ${message}`
  }
}
