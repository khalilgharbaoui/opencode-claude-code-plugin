import type { AccountGroups } from "./account-groups"
import type { LogLevel, LogMode } from "./logger"

export type { LogLevel, LogMode }
export type ClaudeCodeTransport = "auto" | "headless" | "interactive"

export interface ClaudeCodeConfig {
  provider: string
  cliPath: string
  /**
   * Which opencode major this model was created by, which decides the tool
   * vocabulary its stream uses (src/host-tools.ts). Set only by the V2
   * entrypoint's `sdk` hook; absent means opencode 1.x. Per model rather than
   * per process on purpose: opencode 1.18 also calls a dual export's `setup`,
   * so nothing process-wide may decide it.
   */
  hostApi?: "v1" | "v2"
  /**
   * The opencode version that created this model (`ctx.app.version`), set
   * only by the V2 entrypoint. opencode 2.3.0 and later runs every subagent
   * in the background (h #g321), and the V1 client shim cannot show that in
   * the tool schema, so the version decides it. Absent means unknown, and the
   * opencode binary is asked instead.
   */
  hostVersion?: string
  /** Explicit transport selection; auto switches only on proven missing headless flags. */
  transport?: ClaudeCodeTransport
  /** Drive interactive claude (subscription) instead of headless --print. */
  interactive?: boolean
  /** Deprecated/no-op with interactive: Claude Code's TUI requires manual confirmation for bypassPermissions. */
  interactiveBypass?: boolean
  /** With interactive: built-in tools to allow without prompting (replaces
   *  the default Bash/Edit/Write/Read/WebFetch list; MCP wildcards are always
   *  derived from the bridged config). */
  interactiveAllowTools?: string[]
  /** With interactive: append this plugin's own prompts via --append-system-prompt-file. Defaults to true. */
  interactiveSystemPrompt?: boolean
  /**
   * With the interactive transport: also append what the operator wrote that
   * opencode forwarded (instruction files and the active agent's own prompt),
   * verbatim and chosen by provenance. Off by default (h #g212).
   */
  interactiveUserInstructions?: boolean
  cwd?: string
  account?: string
  configDir?: string
  /**
   * Every account the provider expansion produced, so a limited account can
   * offer the others. Set by `providerConfig`, not by the user.
   */
  failoverAccounts?: string[]
  /**
   * The CLI path BEFORE the per-account wrapper substitution, so a failover
   * can build another account's wrapper on top of the same binary. Set by
   * `providerConfig`, not by the user.
   */
  baseCliPath?: string
  /**
   * This spawn applies the account itself rather than through a wrapper
   * script: it exports `CLAUDE_CONFIG_DIR` and takes the `@<account>` marker
   * off `--model`. Set by `ensureAccountRuntime` on Windows only, where the
   * wrapper is a shape worth avoiding (h #g221). Not a user option.
   */
  accountInProcess?: boolean
  accountFailover?: AccountFailoverMode
  /**
   * The resolved `accountGroups` guard, or null for "no guard". Resolved once
   * by `createClaudeCode` from the user's option, so every turn reads a value
   * that has already been validated and warned about (h #g226).
   */
  accountGroups?: AccountGroups | null
  /** See `ClaudeCodeProviderSettings.subagentDispatch`. */
  subagentDispatch?: SubagentDispatchMode
  /** See `ClaudeCodeProviderSettings.subagentDispatchCrossGroup`. */
  subagentDispatchCrossGroup?: boolean
  providerID?: string
  skipPermissions?: boolean
  /**
   * Widened past `PermissionMode` because a resolved `permissionPreset` puts
   * its own internal token here (`READ_ONLY_PERMISSION_MODE`), which
   * `buildCliArgs` translates to CLI flags. The operator-facing option on
   * `ClaudeCodeProviderSettings` stays a plain `PermissionMode`.
   */
  permissionMode?: EffectivePermissionMode
  /** The preset this config was resolved from, for diagnostics. */
  permissionPreset?: PermissionPreset
  mcpConfig?: string | string[]
  strictMcpConfig?: boolean
  bridgeOpencodeMcp?: boolean
  bridgeMcpOauthTokens?: boolean
  controlRequestBehavior?: ControlRequestBehavior
  controlRequestToolBehaviors?: Record<string, ControlRequestBehavior>
  controlRequestDenyMessage?: string
  proxyTools?: string[]
  proxyOpencodeTools?: string[]
  /** See `ClaudeCodeProviderSettings.alwaysLoadProxyTools`. Default bash, edit, write. */
  alwaysLoadProxyTools?: boolean | string[]
  /** See `ClaudeCodeProviderSettings.parallelWebfetch`. Default true. */
  parallelWebfetch?: boolean
  stripContextReminders?: boolean
  /** See `ClaudeCodeProviderSettings.dropRepeatedReminders`. Default true. */
  dropRepeatedReminders?: boolean
  /** See `ClaudeCodeProviderSettings.verbatimPrompts`. Default true. */
  verbatimPrompts?: boolean
  /** See `ClaudeCodeProviderSettings.claudeCommands`. Default true. */
  claudeCommands?: boolean
  extraDisallowedTools?: string[]
  /** See `ClaudeCodeProviderSettings.mapReadRules`. Default true. */
  mapReadRules?: boolean
  proxyToolTimeoutMs?: Record<string, number>
  /**
   * Route `ExitPlanMode` through opencode's native `question` tool so plan
   * approval is a real form instead of a "(yes/no)" line the operator has to
   * answer in prose. Off by default because it cannot currently fire: headless
   * `--print` is not offered an `ExitPlanMode` tool at all, and this bridge
   * keys on that tool call. See the plan-mode gotcha in AGENTS.md.
   */
  planModeQuestion?: boolean
  webSearch?: WebSearchRouting
  hotReloadMcp?: boolean
  mcpConnectWaitMs?: number
  proxyOpencodeMcpTools?: boolean
  multiStepContinuation?: boolean
  autoContinueIncompleteTurns?: boolean | "smart"
  compactionModel?: string
  ignoreAnthropicApiKey?: boolean
  /** Kill an idle headless Claude worker after this many milliseconds. */
  idleProcessTimeoutMs?: number
  /** Stage opencode skills as a `--plugin-dir` so Claude's Skill tool can run them. */
  bridgeOpencodeSkills?: boolean
  /** Leave out the skills the Claude session already loads natively. Default true. */
  bridgeSkipNativeSkills?: boolean
  /** Append a one-line cost / duration / cache footer to each finished turn. */
  turnStats?: boolean
  /** Name what paid for the turn in that footer (h #g342). Resolved; default false. */
  turnStatsPayer?: boolean
  /** `showExtraUsage` resolved to its refresh interval in ms; unset is off (h #g342). */
  showExtraUsage?: number
  /** `extraUsageAsk` resolved: every account, the named ones, or unset for off (h #g342). */
  extraUsageAsk?: true | ReadonlySet<string>
  /** Turn Claude Code's todo tools on for every model (`CLAUDE_CODE_ENABLE_TODO_TOOLS=1`). */
  enableTodoTools?: boolean
  /** Branch a forked opencode session off the parent's Claude conversation. */
  forkSessions?: boolean
  /** Continue a copy of the Claude session cut where an undone or edited thread still matches. Default true. */
  forkOnRewind?: boolean
  /** Continue a forked opencode session's Claude session from the turn it was forked at. Default true. */
  forkFromCheckpoint?: boolean
  /** Run `/compact` inside a fork of the conversation's own Claude session. Default false. */
  forkCompaction?: boolean
  /** Resume a conversation's Claude session after opencode restarts. Default true. */
  resumeAfterRestart?: boolean
  /** Carry a conversation's Claude session over when its model or effort changes. Default true. */
  resumeAcrossModelChanges?: boolean
  /** Apply a model or effort change to the live `claude` process. Default true. */
  liveModelSwitch?: boolean
  /** Carry a conversation's Claude transcript over on an account switch. Default true. */
  crossAccountResume?: boolean
  /** See `ClaudeCodeProviderSettings.maxBudgetUsd`. Resolved; unset is off. */
  maxBudgetUsd?: number
  /** See `ClaudeCodeProviderSettings.budgetWarnAt`. Resolved percentages. */
  budgetWarnAt?: number[]
  /** See `ClaudeCodeProviderSettings.maxBackgroundSubagents`. Resolved; unset is off. */
  maxBackgroundSubagents?: number
  /** See `ClaudeCodeProviderSettings.cacheKeepalive`. Resolved pings per idle stretch; 0 is off. */
  cacheKeepalive?: number
  /** See `ClaudeCodeProviderSettings.leanGenerate`. */
  leanGenerate?: boolean
  /** See `ClaudeCodeProviderSettings.titleModel`. Trimmed; unset keeps the synthetic title. */
  titleModel?: string
  /** Resolved `usageWarnThresholds`, in percent; empty for no notes. */
  usageWarnThresholds?: number[]
  /** Resolved `usageSwitchAt`, in percent, or null for never. */
  usageSwitchAt?: number | null
  /** Resolved `loginExpiryWarnDays`, in days; 0 for no note and no sidebar line. */
  loginExpiryWarnDays?: number
  logging?: LoggingConfig
}

export interface LoggingConfig {
  /**
   * Persist log activity (DEBUG / INFO / NOTICE / WARN / ERROR — those
   * passing `level`) to a file. Default: `false`. When `false`, entries
   * below WARN vanish entirely; WARN / ERROR still surface in the TUI via
   * stderr. Set to `true` to capture the audit trail to disk for review
   * via `tail` / `grep`.
   */
  file?: boolean
  /**
   * Optional custom directory for the file log. Defaults to
   * `~/.local/share/opencode-claude-code/`. Has no effect when `file:false`.
   */
  dir?: string
  /**
   * TUI policy. `"silent"` (default) routes DEBUG / INFO / NOTICE to file
   * only; WARN / ERROR still bubble in the TUI as they always do. `"debug"`
   * additionally echoes every emitted level to stderr (which opencode's TUI
   * surfaces as warning bubbles).
   */
  mode?: LogMode
  /**
   * Minimum level to emit anywhere. Anything below the threshold is dropped
   * before either destination decides what to do. Order:
   * `debug` < `info` < `notice` < `warn` < `error`. Default: `"info"`.
   */
  level?: LogLevel
}

export type WebSearchRouting = "claude" | "disabled" | (string & {})

/**
 * What happens when the account a conversation is running on is out of usage
 * or cannot serve. `"off"` (the default, also what unset means) ends the turn
 * on one `▌ **usage limit:**` note; `"ask"` ends it on a form listing the
 * other configured accounts and continues on the pick; `"auto"` moves the same
 * request to the next eligible configured account without asking.
 */
export type AccountFailoverMode = "ask" | "off" | "auto"

/** `subagentDispatch`. Unset behaves as `"off"`; see the option's own note. */
export type SubagentDispatchMode = "ask" | "off"

export interface ClaudeCodeProviderSettings {
  cliPath?: string
  /**
   * Register the model catalog as the installed Claude Code describes it.
   * Default `true`.
   *
   * A background probe asks the CLI, once per CLI version, which models it
   * knows, the context window it runs each in and the effort levels it
   * accepts, and keeps the answer in `cli-models.json` under
   * `$XDG_STATE_HOME`. Providers are registered from that file: windows and
   * effort variants follow the CLI, and a model the CLI's own picker offers
   * that the catalog lacks is added at an unknown (zero) price. Costs and the
   * `(N×)` labels stay the catalog's, because the CLI carries no prices.
   *
   * Free: each probe is a `--bare` process with no credential, sent
   * `initialize` and `get_context_usage` and never a message (measured: no
   * API request, h #g279). Registration never waits for it, so a fresh answer
   * applies at once on opencode 2 (a provider reload) and from the next
   * start on opencode 1. `false` registers the built-in catalog as it ships
   * and runs no probe.
   */
  cliModelCatalog?: boolean
  /** Internal: set by the opencode 2 entrypoint. See `ClaudeCodeConfig.hostApi`. */
  hostApi?: "v1" | "v2"
  /** Internal: set by the opencode 2 entrypoint. See `ClaudeCodeConfig.hostVersion`. */
  hostVersion?: string
  /** Wins over the legacy interactive option and its environment fallback. */
  transport?: ClaudeCodeTransport
  /** Drive interactive claude (subscription) instead of headless --print. */
  interactive?: boolean
  /** Deprecated/no-op with interactive: Claude Code's TUI requires manual confirmation for bypassPermissions. */
  interactiveBypass?: boolean
  /** With interactive: built-in tools to allow without prompting (replaces
   *  the default Bash/Edit/Write/Read/WebFetch list; MCP wildcards are always
   *  derived from the bridged config). */
  interactiveAllowTools?: string[]
  /** With interactive: append this plugin's own prompts via --append-system-prompt-file. Defaults to true. */
  interactiveSystemPrompt?: boolean
  /**
   * With the interactive transport: also append what the operator wrote that
   * opencode forwarded (instruction files and the active agent's own prompt),
   * verbatim and chosen by provenance. Off by default (h #g212).
   */
  interactiveUserInstructions?: boolean
  cwd?: string
  name?: string
  providerID?: string
  account?: string
  configDir?: string
  accounts?: string[]
  /**
   * Every account the provider expansion produced. Written by the config
   * hook; setting it by hand only limits what a limited account may offer.
   */
  failoverAccounts?: string[]
  /** The CLI path before the per-account wrapper substitution. */
  baseCliPath?: string
  /**
   * Written by the config hook on Windows, where there is no wrapper script
   * and the spawn applies the account itself. Not a user option.
   */
  accountInProcess?: boolean
  /**
   * What a usage limit or an account that cannot serve does to the turn.
   * Unset or `"off"` (the default) ends it on one `▌ **usage limit:**` note.
   * `"ask"` shows a form listing the other configured accounts and continues
   * on the pick. `"auto"` continues the same request on the next eligible
   * configured account, in configured order, without asking. Both only do
   * anything when more than one account is configured. See
   * docs/configuration/accounts.md.
   */
  accountFailover?: AccountFailoverMode
  /**
   * Which accounts may see each other's conversations. A map from an account
   * name in `accounts` to a group name, e.g. `{ "appical": "work" }`.
   *
   * **Off unless set**, and unset is the default: with no map, or an empty one,
   * every account behaves as one group and nothing about today's behaviour
   * changes. Every account not named here, `default` included, is in one
   * implicit group, so naming the one account that must stay apart is the whole
   * configuration.
   *
   * When it is set, the plugin only ever moves a conversation between accounts
   * in the SAME group: the by-hand switch (picking a model under another
   * account's provider), the account-switch form, the override that form sets,
   * and `crossAccountResume`. A switch ACROSS groups sends the other account
   * nothing at all, not the Claude transcript and not a text replay of the
   * thread either, because the replay is the same history by another route. The
   * turn there starts fresh with only the current message and says so once, in
   * one `▌ **account group:**` note naming both accounts. The conversation is
   * left intact on the account it was on, so switching back continues it.
   *
   * The switch form offers only accounts in the limited account's own group,
   * and with none left it behaves as a single-account install does.
   *
   * An account name that is not in `accounts` is a typo, so it is ignored with
   * one WARN rather than silently creating a group that guards nothing. The
   * resolved map is printed in the startup block and in
   * `/claude-code-doctor`, names only.
   */
  accountGroups?: Record<string, string>
  /**
   * Ask, before a proxied `task` or `task_batch` dispatch reaches opencode,
   * how the subagents it is about to start should run: which model, which
   * reasoning effort, and which Claude account.
   *
   * `"off"` by default, and unset behaves as `"off"`: with it unset the
   * dispatch is handed to opencode exactly as it is today, no form is raised
   * and nothing is recorded.
   *
   * With `"ask"`, the dispatch is held, the operator gets one question (so the
   * common answer is one click: `Default`, or `Same as last time`), and only
   * then are the real `task` calls released, inside the same opencode turn.
   * `Customise…` opens a second form with one row per agent type, and a row
   * can ask for a third form with one row per task. Dismissing any of them
   * dispatches with the defaults and says so; the dispatch is never lost.
   *
   * See `docs/configuration/subagents.md` and `src/subagent-dispatch.ts`.
   */
  subagentDispatch?: SubagentDispatchMode
  /**
   * Let the dispatch form offer Claude accounts outside the dispatching
   * account's own `accountGroups` group. **False by default, and never
   * implied**: a subagent is handed the task text the main agent writes, which
   * can quote the conversation, and it reads the repository, so offering
   * another group is offering that group the conversation by another route.
   * Does nothing when `accountGroups` is unset, where every account is already
   * one group.
   */
  subagentDispatchCrossGroup?: boolean
  /**
   * Model that subagents run on when their own definition pins nothing.
   * Unset means no implicit override at all, so an agent keeps inheriting the
   * caller's model exactly as opencode intends. See `src/agent-models.ts`.
   */
  defaultSubagentModel?: string
  /**
   * Prompt cache TTL (`"5m"` or `"1h"`) for subagents whose own definition
   * states no `cacheTtl`. Unset (the default) means the plugin sets nothing
   * and the CLI keeps choosing, which is 1 hour on a subscription. Setting
   * `"5m"` is the cheaper trade for short-lived workers that never re-read
   * the cache they wrote. See `resolveAgentCacheTtl` in `src/agent-models.ts`.
   */
  defaultSubagentCacheTtl?: string
  /**
   * `--max-turns` for discovered `mode: subagent` agents that declare no
   * `maxTurns` of their own. Counted by the CLI per user message, so a reused
   * process is not used up by it (measured on 2.1.293, h #g245). Unset (the
   * default) passes nothing. See `resolveAgentCliCaps` in `src/agent-models.ts`.
   */
  defaultSubagentMaxTurns?: number
  /**
   * `--max-budget-usd` for discovered `mode: subagent` agents that declare no
   * `maxBudgetUsd` of their own. The CLI counts it over the process's whole
   * life, which is why it is a subagent-only cap (h #g245). Unset (the
   * default) passes nothing.
   */
  defaultSubagentMaxBudgetUsd?: number
  /**
   * A dollar cap on one opencode conversation: its own turns plus every
   * subagent it dispatched, summed from the CLI's own `total_cost_usd`. Unset
   * (the default) is no cap and no bookkeeping. Notes at `budgetWarnAt`, and
   * once the sum reaches the cap the next turn ends before anything is spawned,
   * with one `▌ **budget:**` note and an error finish. Compaction is exempt.
   * In memory only: see `src/budget-ledger.ts`.
   */
  maxBudgetUsd?: number
  /**
   * Percentages of `maxBudgetUsd` at which one `▌ **budget:**` note is
   * written, each once per conversation. Default `[50, 80]`; `[]` keeps the
   * stop and drops the notes.
   */
  budgetWarnAt?: number[]
  /**
   * How many background subagents may run at once, counted from the
   * dispatches this opencode process saw opencode accept. A `background: true`
   * `task` or `task_batch` that would go over it is refused as a whole with a
   * tool result naming the cap and the running count. Foreground dispatch is
   * never capped. Unset (the default) is no cap.
   */
  maxBackgroundSubagents?: number
  /**
   * Keep an idle conversation's 1-hour prompt cache warm with a `side_question`
   * on its live headless process at 0.9 of the TTL its last API call wrote
   * (54 minutes), counted from that call and again after each ping. `true` is
   * two pings per idle stretch, a whole number is the most pings (refused
   * above 4), `false` or unset is off. Never on a busy process, a subagent's
   * conversation, compaction, the interactive transport, a limited account, or
   * once the cache has already expired. See docs/configuration/budgets.md.
   */
  cacheKeepalive?: boolean | number
  /**
   * Answer a detached generate call (opencode 2 `experimental.generate.text`:
   * no session, no agent; OpenChamber's AI rename and walkthroughs) with one
   * lean `claude -p` on the requested model: no tools, no MCP, no CLAUDE.md
   * from a project. A failure runs the normal turn. Default false.
   */
  leanGenerate?: boolean
  /**
   * A Claude CLI model, for example `haiku`, that names sessions: a title
   * request gets one lean `claude -p` on it with the title agent's system
   * prompt and messages. Unset (the default) keeps the synthetic title; a
   * failed or 30 s call falls back to it.
   */
  titleModel?: string
  /**
   * Models to try, in order, when the model a turn would have run on is
   * refused. The default for every agent that declares no `fallbackModels` of
   * its own; a per-agent list replaces this one rather than extending it.
   *
   * Unset means no chain at all, so an upgrade never moves a turn onto a
   * model nobody picked. Entries are model NAMES from this plugin's own list
   * (an unknown one is refused with a WARN and skipped) and always run on the
   * account the turn arrived on: this never crosses accounts, which is what
   * `accountFailover` is for. Only two things arm it, the CLI refusing the
   * model outright and a usage limit with no other account to offer. See
   * README "Fallback model chain" and `src/model-fallback.ts`.
   */
  fallbackModels?: string[]
  skipPermissions?: boolean
  permissionMode?: PermissionMode
  /**
   * Apply a named permission preset instead of hand-combining
   * `permissionMode`, `skipPermissions`, `proxyTools`,
   * `extraDisallowedTools` and `controlRequestBehavior`.
   *
   * `"read-only"` makes the turn unable to change anything: no
   * `--dangerously-skip-permissions` (the CLI refuses bypass under
   * `--restricted` outright), `--restricted` so the CLI has no Bash, REPL or
   * WebFetch at all, the mutating built-ins on `--disallowedTools` for CLIs
   * too old for that flag, the write and command tools removed from the
   * opencode proxy, and every remaining permission request denied.
   *
   * A preset overrides those five options rather than merging with them, so
   * one setting decides the posture; the plugin warns about each value it
   * drops. Unset (the default) changes nothing.
   */
  permissionPreset?: PermissionPreset
  mcpConfig?: string | string[]
  strictMcpConfig?: boolean
  /**
   * Auto-translate opencode's `mcp` config block (from opencode.json/jsonc
   * discovered via cwd/OPENCODE_CONFIG/XDG) into a Claude CLI `--mcp-config`
   * file and pass it through on spawn. Defaults to `true` so the CLI sees
   * the same MCP servers opencode is configured with.
   */
  bridgeOpencodeMcp?: boolean
  /**
   * Give a bridged remote MCP server the OAuth bearer token opencode already
   * holds for it, so the Claude CLI can use a server you authenticated
   * through opencode's own OAuth flow instead of reporting it `needs-auth`
   * for the whole session.
   *
   * **Off by default, and deliberately.** You authenticated that server to
   * opencode; this copies the token into the private config file the plugin
   * writes for a second program, which then lets a model drive calls with it.
   * That is your decision rather than a default. Nothing is read from
   * opencode's credential store unless this is `true`.
   *
   * opencode 1 only: opencode 2 keeps MCP credentials in its database behind
   * a typed plugin domain rather than in the `mcp-auth.json` file this reads,
   * so the option finds nothing there. A server with no usable token is
   * bridged exactly as it is today, never dropped, and an `Authorization`
   * header you set yourself always wins.
   */
  bridgeMcpOauthTokens?: boolean
  /**
   * Behavior for Claude CLI `control_request` permission checks
   * (`subtype: can_use_tool`) when `skipPermissions` is false.
   *
   * - allow: approve tool use requests automatically.
   * - deny: reject tool use requests automatically.
   *
   * Defaults to `allow`.
   */
  controlRequestBehavior?: ControlRequestBehavior

  /**
   * Optional per-tool overrides for control-request behavior.
   * Keys are Claude tool names (eg. `Bash`, `Read`, `mcp__github__list_prs`) and
   * values are `allow` or `deny`.
   */
  controlRequestToolBehaviors?: Record<string, ControlRequestBehavior>

  /**
   * Custom deny message sent back to Claude CLI when behavior resolves to deny.
   */
  controlRequestDenyMessage?: string

  /**
   * Proxy these Claude built-in tools through opencode instead of letting the
   * CLI execute them directly. When a tool is listed here, the plugin:
   *   - passes `--disallowedTools <ClaudeName>` to the CLI, and
   *   - exposes an equivalent tool via an in-process HTTP MCP server named
   *     `opencode_proxy`. Claude calls the MCP tool, which blocks on
   *     opencode's tool executor (with its native permission UI) and returns
   *     the result.
   *
    * Supported: `bash`, `write`, `edit`, `webfetch`, `task`, `question`. Leave empty or unset to disable proxying.
    *
    * `task` proxies Claude CLI's `Agent` (subagent dispatch) tool through
    * opencode's `task` tool, so subagent calls run under opencode's
    * configured subagent set (build/general/custom) with opencode's
    * permission and lifecycle handling, instead of Claude CLI's
    * internal-only general-purpose / Explore / Plan options. The calling
    * agent must have `permission.task: allow` for the target subagent
    * (see opencode's agent docs).
    *
    * `question` proxies Claude CLI's `AskUserQuestion` through opencode's
    * native `question` tool (TUI form with options + custom answer). The
    * calling agent must have `permission.question: allow`. Version-gated:
    * silently dropped on opencode builds that lack the `question` registry
    * entry, in which case the deny/markdown fallback applies.
    */
  proxyTools?: string[]

  /**
   * opencode tools to forward through the proxy by name, on top of the
   * built-in `proxyTools` defs. Empty by default.
   *
   * MCP-backed opencode tools are already routed automatically (see
   * `proxyOpencodeMcpTools`), but that match is `<server>` or
   * `<server>_<tool>`, so a tool another opencode plugin declares directly
   * belongs to no server and is never offered to Claude. opencode-dcp's
   * `compress` is the motivating case: dcp injects "MAX CONTEXT LIMIT
   * REACHED ... You MUST use the `compress` tool now" reminders that the
   * model could not act on, because the tool was never in its list.
   *
   * Names are opencode's tool ids as `client.tool.list()` reports them
   * (matched case-insensitively): `["compress"]`. An unknown name is
   * skipped with a warning. This is an explicit allowlist and never
   * automatic: a forwarded tool executes inside opencode with the calling
   * agent's permissions.
   *
   * A name already held by a proxy def is NOT taken over. Listing
   * `"compress"` here while `proxyTools` also contains `"Compress"` leaves
   * the plugin's own in-process compress in charge and drops the forwarded
   * one with a warning, because the two do different things: the plugin's
   * resets the Claude Code session, opencode's compresses opencode's
   * transcript. Pick one.
   */
  proxyOpencodeTools?: string[]

  /**
   * Remove `<dcp-system-reminder>` blocks from message text when no
   * `compress` tool is being proxied. Off by default.
   *
   * opencode-dcp anchors those reminders into messages, so they are re-sent
   * with every message that carries one. When compress is not reachable
   * they are an instruction the model cannot follow, and the plugin already
   * tells it to ignore them in the appended system prompt. Turning this on
   * stops paying for them as well. It is inert whenever `compress` is
   * proxied (via either `proxyTools` or `proxyOpencodeTools`), since the
   * reminder is then something the model can actually act on.
   */
  stripContextReminders?: boolean

  /**
   * When a conversation is replayed as text into a new Claude session, keep
   * one copy of a `<dcp-system-reminder>` block that repeats word for word,
   * the newest. Default `true`.
   *
   * opencode-dcp anchors the same block into many messages, and the replay is
   * capped at 180,000 characters, so the copies pushed older conversation out
   * (15% of every capped replay, measured over 31). An ordinary turn sends
   * only what is new and is not changed. `false` replays every copy.
   */
  dropRepeatedReminders?: boolean

  /**
   * Which proxy tools Claude Code loads into every request instead of
   * deferring them behind its `ToolSearch` tool. Default `["bash", "edit",
   * "write"]`.
   *
   * Claude Code defers every MCP tool, the proxy's included, so the first
   * proxied call in a `claude` process costs one extra API request to find
   * the tool. A listed tool is served with `_meta["anthropic/alwaysLoad"]`,
   * which skips that request: measured on Claude Code 2.1.314, a turn that
   * ran a proxied `bash` took 2 API calls instead of 3, with 32% fewer prompt
   * tokens and 41% lower cost, while a turn that called no tool carried 531
   * more prompt tokens. `true` loads every tool the proxy serves (the MCP
   * tools `proxyOpencodeMcpTools` adds included), `false` defers them all as
   * before. Names are the proxy's lowercase tool names. An older Claude Code
   * ignores the field.
   */
  alwaysLoadProxyTools?: boolean | string[]

  /**
   * Run the proxied `webfetch` calls of one Claude reply at once, in one
   * opencode step. Default true.
   *
   * The proxy serves `webfetch` with the MCP `readOnlyHint` annotation, which
   * Claude Code reads as safe to run beside the reply's other read-only calls,
   * and the plugin holds those calls until the reply has finished streaming
   * so they leave in one step. Measured on Claude Code 2.1.314 with three
   * fetches of one second each: one opencode step instead of three, 2.3 s
   * from the first call to the answer instead of 5.3 s, the same API
   * requests. A non-read-only call (`bash`, `edit`, `write`) still runs
   * alone and in order. The hint also lets Claude call `webfetch` under
   * `permissionMode: "plan"`, where fetching is reading; opencode's own
   * `webfetch` permission still decides. `false` serves no annotation.
   */
  parallelWebfetch?: boolean

  /**
   * Deliver the text of every message as written. Default true.
   *
   * Claude Code reads the last text block of a headless user message the way
   * it reads typing: a leading `/` runs one of its commands and an `@path`
   * attaches that file. Measured on Claude Code 2.1.314, a message `/model
   * claude-sonnet-5-5` switched the running process to Sonnet without a
   * model call, and a message starting with a path such as `/etc/hosts` lost
   * the environment, deferred-tool, agent and skill context of its turn. On,
   * each envelope carries `client_composed: true`, the field the Agent SDK's
   * `verbatimPrompts` sets, and the text reaches Claude unchanged; hooks,
   * CLAUDE.md and the skill listing still arrive. The one thing lost is the
   * `ultrathink` keyword's reminder: use an effort variant instead. Headless
   * transport only; an older Claude Code ignores the field.
   */
  verbatimPrompts?: boolean

  /**
   * List Claude Code's own commands and skills in opencode's `/` menu, and
   * send a typed one the way Claude Code accepts it (h #g322). Default true.
   *
   * The list is the CLI's own: a background `claude` sent `initialize` and
   * never a message, with hooks off (`disableAllHooks`) and no MCP servers,
   * once per config dir and folder per opencode start (measured on 2.1.322:
   * about a second, no API request). It is kept in `claude-commands.json`
   * under `$XDG_STATE_HOME`. A menu entry is named by the command's short
   * name when that is unique (`/test-cards` for `stripe:test-cards`), and
   * runs `/<full name> <arguments>`; Claude Code's built-ins and any name
   * opencode already has are never offered. A typed short name that exactly
   * one listed plugin command ends in is sent under its full name, because
   * headless Claude Code does not resolve one, and every listed command goes
   * out without `client_composed` so Claude Code runs it. Both TUIs read
   * their `/` menu at startup, so a skill installed while opencode runs is
   * listed from the next start (on opencode 2 also after a second
   * `/reload`). `false` adds no entries, runs no probe and leaves messages
   * as typed.
   */
  claudeCommands?: boolean

  /**
   * Extra Claude Code built-ins to switch off with `--disallowedTools`,
   * on top of the ones implied by `proxyTools`.
   *
   * `proxyTools` can only disable built-ins the plugin knows how to
   * replace, so a built-in with no proxy equivalent (`NotebookEdit`, and
   * anything Claude Code adds after this release) has no off switch
   * otherwise. Names are Claude's, not opencode's: `["NotebookEdit"]`.
   *
   * Disabling a tool with no replacement removes the capability rather
   * than routing it through opencode — that is the point, but it does mean
   * the model has to work without it.
   */
  extraDisallowedTools?: string[]

  /**
   * Translate opencode's own `read` permission DENY rules into Claude Code
   * deny rules for the Read the CLI runs itself. On by default: it closes a
   * hole operators reasonably assume is already closed.
   *
   * `Read`, and whatever other file readers a CLI ships, are not proxied by
   * default (`proxyTools` is Bash, Edit, Write, WebFetch, Task), so without
   * this a file opencode would refuse to read for its own `read` tool is read
   * by Claude with no prompt. Measured on 2026-10-16 with opencode 1.19.0 and
   * Claude Code 2.1.293: "read .env with your Read tool" returned the planted
   * secret.
   *
   * What is mapped, and what is not:
   *   - a `deny` becomes `--disallowedTools "Read(<pattern>)"`, which covers
   *     every file-reading tool the CLI has (its own rule validator says
   *     Read rules are the only file rules matched), or `permissions.deny` in
   *     `--settings` when the flag could cut the pattern in two;
   *   - an `ask` is NOT turned into a deny. A headless spawn runs with the
   *     skip flag and has nobody to ask, and opencode's own `*.env` default
   *     is an `ask`, so denying it would refuse reads the operator expects to
   *     approve. `/claude-code-doctor` lists them as not enforced;
   *   - `glob`, `grep`, `list` and `external_directory` rules are not mapped:
   *     Claude Code's deny beats its allow, so "outside the working directory"
   *     cannot be said without denying the working directory too. Use
   *     `permissionPreset: "read-only"` (which sends `--restricted`) for that.
   *
   * Set `false` to send nothing and keep the CLI's own posture.
   */
  mapReadRules?: boolean

  /**
   * Per-tool proxy call timeouts in milliseconds, keyed by the proxy tool
   * name (`bash`, `edit`, `write`, `webfetch`, `task`, `question` —
   * case-insensitive). When a proxied tool call waits longer than its
   * deadline for opencode to resolve it, the call is rejected and Claude
   * receives a timeout error.
   *
   * Defaults (used when a tool is absent here): `bash`/`edit`/`write`/
   * `webfetch` → 10 min (matches Claude CLI's Bash ceiling); `task` and
   * `task_batch` → no deadline (the call waits for the subagent; abandoned
   * calls are released by aborts, the next user turn, and the process going
   * away); `question` → 30 min (operator AFK). A positive value here replaces
   * the default for that tool, `0` disables its deadline, and a negative or
   * non-finite value is ignored.
   *
   * For `bash` specifically the call's own `input.timeout` is honoured on
   * top: the effective deadline is `max(resolved, input.timeout)`, so a
   * long build the caller explicitly asked to run is never undercut, and a
   * positive `input.timeout` restores a deadline that `bash: 0` disabled.
   */
  proxyToolTimeoutMs?: Record<string, number>

  /**
   * Route Claude's `ExitPlanMode` through opencode's native `question` tool.
   *
   * Off (default): the plan is rendered as markdown followed by
   * `**Do you want to proceed with this plan?** (yes/no)` and the operator
   * answers in prose. On: the plan is rendered, the turn ends on
   * `tool-calls`, and opencode runs its own `question` tool so approval is a
   * real form; the answer is fed back to the CLI as the `tool_result` for
   * the original `ExitPlanMode` call, which is what unlocks plan mode.
   *
   * Opt-in, and currently dormant. The delivery surface works: opencode's
   * `question` form renders and round-trips (verified 2026-09-06, correcting
   * an earlier claim here that it was broken upstream). What does not work is
   * the trigger: headless `--print` does not offer the model an
   * `ExitPlanMode` tool, measured on CLI 2.1.258, so the bridge has nothing
   * to key on and the text path is what you get. Older opencode builds also
   * have no `question` registry entry, in which case the plugin silently
   * keeps the text path. Re-run the probes in AGENTS.md on a newer CLI before
   * assuming the bridge is reachable.
   */
  planModeQuestion?: boolean

  /**
   * Strip `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` from the environment of
   * every spawned `claude` process. When an API key is present, Claude Code
   * authenticates with it (pay-as-you-go Console billing) instead of the
   * logged-in Pro/Max subscription — silently bypassing the Agent SDK plan
   * credit. Set this to `true` to force the CLI to fall back to its stored
   * subscription auth. Defaults to `false` (the key is passed through, so
   * deliberate API-key users are unaffected). Regardless of this setting, the
   * plugin logs a one-time warning at startup when an API key is detected.
   */
  ignoreAnthropicApiKey?: boolean

  /**
   * Kill a retained headless Claude worker after this many milliseconds of
   * inactivity following a completed turn. Off unless set. The timer
   * starts when a turn completes (not at spawn), starting another turn cancels
   * it, a worker found mid-turn when it fires is left alone and re-timed, and
   * the Claude session id is retained for a transparent resume. Omit or set 0
   * to keep workers until LRU eviction (16 processes). Interactive transport is
   * excluded because it does not currently guarantee session-id resume.
   */
  idleProcessTimeoutMs?: number
  /**
   * Expose your opencode skills to Claude Code's native Skill tool by staging
   * them as a session-scoped `--plugin-dir`, so a `Skill("<name>")` call for a
   * skill opencode advertises does not fail with `Unknown skill`. Covers every
   * root opencode itself reads: project `.opencode/`, `.claude/` and `.agents/`
   * walking up from the workspace, the opencode config dirs, and the global
   * `~/.claude/skills` and `~/.agents/skills` (those last two behind the same
   * `OPENCODE_DISABLE_EXTERNAL_SKILLS` / `OPENCODE_DISABLE_CLAUDE_CODE_SKILLS`
   * switches opencode honours).
   *
   * Off by default: every bridged skill is also listed in the system prompt
   * opencode forwards, so a large skill set costs prompt tokens twice per turn.
   * When on it applies to the headless, interactive and direct `doGenerate`
   * spawns alike; compaction never loads it, and the bundled configuration
   * skill is staged either way. No-op on CLIs without `--plugin-dir`.
   */
  bridgeOpencodeSkills?: boolean

  /**
   * Leave a skill unbridged when the Claude Code session already loads it:
   * from `<CLAUDE_CONFIG_DIR>/skills` (`~/.claude/skills` by default), from the
   * project's own `.claude/skills`, or from an installed plugin's `skills/`.
   * On by default, because those roots overlap opencode's and the duplicate
   * costs prompt tokens on every turn for nothing.
   *
   * A skill is treated as already loaded when it is literally the same
   * directory (symlinks resolved), when its SKILL.md is byte-identical to a
   * native one, or when a *different* skill of the same name is registered
   * under user or project scope. That last case is the only one that changes
   * behaviour, because `Skill("<name>")` then answers from Claude's copy
   * rather than opencode's, so it is logged at WARN naming both paths. Plugin
   * skills are namespaced `<plugin>:<name>` and so only ever match by content.
   *
   * Set `false` to bridge everything regardless, which restores the pre-0.25
   * behaviour of advertising a shared skill twice.
   */
  bridgeSkipNativeSkills?: boolean

  /**
   * Append one compact line to the end of every finished (non-compaction,
   * non-error) turn with what that turn cost: dollars, wall duration, how many
   * internal CLI turns it took, and input / output / cache-read / cache-write
   * tokens. It is rendered as its own text part led by `▌ **stats:**` and is
   * stripped again from any transcript rebuilt for the CLI, so the model never
   * reads its own accounting.
   *
   * Off by default, because a cost line under every reply is a preference.
   * The same numbers are logged at INFO regardless of this setting, and
   * `total_cost_usd`, `duration_ms`, `usage`, `modelUsage` and
   * `permission_denials` always reach `providerMetadata`.
   */
  turnStats?: boolean

  /**
   * With `turnStats`, name what paid for the turn after its cost (h #g342):
   * `$0.0421 (plan usage)`, `(extra usage)` or `(API credits)`. Read off the
   * turn itself: the credential its `system`/`init` frame named (any key is
   * API credits), and whether a `rate_limit_event` said the CLI served it from
   * paid extra usage, or the account is still recorded as on extra usage from
   * an earlier turn of the same window. A turn that says neither (the
   * interactive transport writes no `init`) gets no payer. Off by default, so
   * an existing `turnStats` footer is unchanged; nothing without `turnStats`.
   */
  turnStatsPayer?: boolean

  /**
   * Show each claude.ai account's paid extra usage in the sidebar, under the
   * account's usage lines (h #g342): `extra €147.29 of €300`, `extra usage
   * off`, and while the account is being served on it `in use until 18:00`.
   * Read from the endpoint Claude Code's own `/usage` panel reads, with that
   * account's own OAuth login (macOS Keychain, else the config dir's
   * `.credentials.json`): the token is used for that one request and never
   * logged or stored, an expired one is never refreshed, and any failure shows
   * nothing. `true` reads every account at startup and every 15 minutes, a
   * number sets the minutes (5 to 60); every turn on an account on extra
   * usage reads it again, at most once a minute. An API-key login has no
   * extra usage and gets no line. Off by default.
   */
  showExtraUsage?: boolean | number

  /**
   * Before a new turn on an account Claude Code is serving on paid extra usage
   * (h #g342), ask once per window whether to keep paying (`continue`), move
   * the conversation to another configured account, or stop, with nothing
   * sent until the answer. `true` asks about every account, a list of account
   * names about those. Only for a message the operator typed into a top-level
   * session, and only where opencode offers its `question` tool. The turn
   * that first crosses into extra usage is already paid for: its own event is
   * what says so. A `continue` holds until the window resets, across
   * sessions and restarts; a stop is for that message only. Off by default.
   */
  extraUsageAsk?: boolean | string[]

  /**
   * Start every `claude` with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, so the CLI
   * offers its todo tools (`TaskCreate` and family) whatever the model.
   * Claude Code offers them on its own only to Claude 3.x, Opus 4.0 to 4.7,
   * Sonnet 4.0 to 4.6 and Haiku 4.5; on Opus 4.8, the 5.x models and Fable
   * no todo list reaches opencode without this (h #g259).
   *
   * Off by default, because the CLI turned the tools off for those models on
   * purpose. Fills a gap only: a `CLAUDE_CODE_ENABLE_TODO_TOOLS` already in
   * opencode's environment, `0` included, is passed through and decides.
   * Never on a compaction spawn, which runs no tools.
   */
  enableTodoTools?: boolean

  /**
   * When a new opencode session turns out to be a fork of one this provider
   * already served, branch the parent's Claude conversation with
   * `claude --resume <parent> --fork-session` instead of re-rendering the
   * whole thread as text into the first message.
   *
   * Measured on Claude Code 2.1.280 with haiku 4.5 over a ~13k-token
   * conversation: the forked turn wrote 814 cache tokens and read 39,710,
   * against 22,355 written and 17,385 read for the replay of the same thread,
   * which is $0.0058 against $0.0467 for that one turn. The parent's own
   * transcript is byte-identical afterwards (checked by hash).
   *
   * Off by default, and the reason is measured rather than cautious: a
   * resumed Claude conversation reuses the system prompt recorded on its
   * FIRST request (`--system-prompt-snapshot`, default `on`), so a forked
   * session is answered under the parent's appended system prompt, not this
   * turn's. Probed directly: a parent seeded with "your codename is ZEBRA"
   * and forked while passing "your codename is QUAIL" answered ZEBRA. The
   * conversation the model sees is otherwise the real transcript rather than
   * the replay's clipped rendering, which is strictly more faithful and
   * strictly cheaper, so this is worth turning on for branch-heavy work.
   *
   * It is also conservative about when it fires. Everything below keeps
   * today's replay, unchanged: a different account, a parent whose Claude
   * session id is unknown or gone, a parent that is still busy, a fork cut
   * mid-conversation or taken mid tool round trip, a different cwd, model,
   * agent, effort or prompt-cache TTL, a compaction turn, the interactive
   * transport, an account-failover switch, and a `claude` with no
   * `--fork-session` flag.
   */
  forkSessions?: boolean

  /**
   * Run opencode's `/compact` inside a fork of the conversation's own Claude
   * session (`--resume <id> --fork-session`) on the conversation's own model,
   * instead of rendering the thread as text for a fresh process on the
   * compaction model. Default `false`.
   *
   * The fork reads the conversation's prompt cache and sees the whole thread,
   * unclipped. Measured on 2.1.314 (h #g284): on a 136k-token Haiku 5.5
   * thread it cost $0.013 against $0.122 for today's Haiku 4.5 transcript and
   * kept 10 of 10 planted facts against 4; on an 81k-token Opus 5.5 thread it
   * cost $0.054 against $0.055, with the same 11 of 12. It pays the
   * conversation model's prices, so it is not strictly cheaper: on a cold
   * cache (a conversation idle past its cache lifetime) Opus re-reads the
   * whole thread at its write price. `compactionModel` is ignored when it
   * fires. Every case it cannot serve keeps the transcript path: the
   * interactive transport, no live process for the conversation, a turn or
   * proxied call in flight, another account's binary, a missing transcript,
   * or a `claude` without `--fork-session` and `dontAsk`.
   */
  forkCompaction?: boolean

  /**
   * After an opencode undo, an edited message or a regenerated reply,
   * continue a copy of the conversation's Claude session cut at the last turn
   * both versions of the thread still share, instead of ending the session
   * and replaying the shorter thread as text. Default `true`.
   *
   * Every served turn records where its reply ended in Claude's transcript.
   * When the thread comes back shorter, the turn resumes the old session at
   * that entry with `--resume <id> --resume-session-at <uuid> --fork-session`:
   * a new Claude session holding exactly the turns that are left, the old
   * transcript untouched. Measured on Claude Code 2.1.288, 2.1.293 and
   * 2.1.314 against the replay on the same four-turn thread: 38 to 121 tokens
   * written to the prompt cache against 11,152 to 20,659, 6.9 to 9.7 times
   * cheaper, faster in every run, and the model kept the document and tool
   * output the replay's clipping had dropped.
   *
   * Every refusal falls back to the replay, unchanged: no checkpoint that ends
   * where the thread now ends (an undo to before the first answered turn, a
   * thread another agent or model answered since), a transcript or entry
   * that is gone, the interactive transport (the CLI takes the cut in print
   * mode only), a `claude` older than 2.1.288, an account in another
   * `accountGroups` group, and a compaction.
   */
  forkOnRewind?: boolean

  /**
   * When a new opencode session is forked from another one ("fork from
   * here", `/fork`), continue a copy of the parent's Claude session cut at the
   * turn the fork was taken from, instead of replaying the inherited thread
   * as text into a fresh one. Default `true`.
   *
   * The fork is recognised by content, on both opencode majors: its history
   * up to the last reply has to match a turn a sibling session served (same
   * directory, model, agent and effort) with every reply included, and end
   * on that turn's reply. The cut is the one `forkOnRewind` takes,
   * `--resume <id> --resume-session-at <uuid> --fork-session`, and the
   * parent's transcript is left untouched. Measured through opencode 2.2.6
   * and Claude Code 2.1.322 on Haiku 5.5: the replay wrote about 25,000
   * tokens to the prompt cache and could not quote the document the thread
   * started with, the cut wrote 30 to 39 and could, 7.3 times cheaper (5.4 on
   * opencode 1.19.4).
   *
   * Like a resumed session, the copy answers under the system prompt
   * recorded on the parent's first request. A sibling session runs the same
   * agent in the same directory, so that prompt was byte-identical in the
   * measurement; what can differ is the date line and any instruction file
   * edited since. Every refusal replays as before: no served turn the thread
   * ends on (an opencode restart since, a reply that ended on a tool call),
   * the parent busy, another binary or account, a transcript or entry that
   * is gone, the interactive transport, a `claude` older than 2.1.288.
   */
  forkFromCheckpoint?: boolean

  /**
   * Resume a conversation's Claude session after opencode restarts, instead
   * of replaying the whole thread as text into a fresh one. Default `true`.
   *
   * The plugin's map from a conversation to its Claude session lives in
   * memory, so the first turn in a new opencode process used to resend the
   * whole history (up to 981,109 characters in the maintainer's log). After
   * every successful turn the session id is written to
   * `$XDG_STATE_HOME/opencode-claude-code-plugin/claude-sessions.json` with a
   * digest of the conversation it answered, and the next process
   * resumes only when the same binary served it, its transcript is still on
   * disk, and this turn's history is that exact conversation plus Claude's
   * own reply. An edited, reverted or compacted conversation replays as
   * before. `false` never reads or writes the file.
   */
  resumeAfterRestart?: boolean

  /**
   * Carry a conversation's Claude session over when the operator changes its
   * model or its reasoning effort mid-conversation, instead of replaying the
   * whole thread as text into a fresh one. Default `true`.
   *
   * Both the model and the effort level are in the session key, so changing
   * either lands the same opencode conversation on a key nothing has ever
   * answered. That was the other half of issue #91: at least 18 replays in
   * one ~15-hour session. Neither is a reason to start a new Claude
   * conversation, because both are spawn-time choices (`--model`,
   * `CLAUDE_CODE_EFFORT_LEVEL`) that the CLI applies to a transcript it
   * resumes, measured on 2.1.288.
   *
   * It takes the Claude session off the sibling key rather than sharing it, so
   * one conversation is owned by exactly one key, and it is refused on every
   * term `resumeAfterRestart` is refused on (another account, a transcript
   * that is gone, a conversation that has changed) plus two of its own: a
   * sibling whose transcript may still be written to, and anything that is not
   * the same cwd, request scope, opencode session, agent and prompt-cache TTL.
   * A compaction turn and an account-failover switch never take one.
   *
   * It reads the record `resumeAfterRestart` writes, so `resumeAfterRestart:
   * false` turns this off too.
   */
  resumeAcrossModelChanges?: boolean

  /**
   * Apply a model or reasoning effort change to the conversation's running
   * `claude` process, with the CLI's own `set_model` and `apply_flag_settings`
   * control requests, instead of stopping it and starting another with
   * `--resume`. Default `true`.
   *
   * Measured on Claude Code 2.1.288 and 2.1.314 (h #g278): the conversation is
   * kept, the next request goes out under the new model or effort, and the
   * prompt cache reads and writes are the same as the respawn's. What it saves
   * is the respawn itself, 4.6 to 6.6 seconds to `system`/`init` per change on
   * a real install, against about 25 ms for an effort change and 0.5 to 0.7 s
   * for a model change. To make an effort change possible, a headless spawn
   * carries its effort as `--effort` and drops CLAUDE_CODE_EFFORT_LEVEL: the
   * variable beats a live change silently.
   *
   * Only between two models on the same account and in the same fast mode,
   * between two explicit efforts, on an idle child (a change that lands
   * mid-turn still finishes that turn on the old settings, h #g271), and on
   * the headless transport: the interactive one has no control channel and
   * keeps respawning. Any refusal or timeout falls back to the respawn. Needs
   * `resumeAcrossModelChanges`; `false` here restores the respawn exactly.
   */
  liveModelSwitch?: boolean

  /**
   * Continue the same Claude conversation when it moves to another account,
   * instead of replaying the whole thread as text into a fresh session there.
   * Default `true`; it does nothing at all on a single-account install.
   *
   * An account is a `CLAUDE_CONFIG_DIR`, and a conversation is one transcript
   * file inside it, so the move is a file copy into the target account's own
   * `projects/<encoded cwd>/` plus the `--resume` that already exists. Claude
   * Code 2.1.288 resumes a copied transcript with its context intact, resolves
   * a session by FILENAME, and appends to the copy without touching the
   * original (h #g218).
   *
   * Every refusal falls back to the replay and says which in the log: no
   * transcript to carry, something that is not a plain file at the target
   * path, or a copy that failed. The source transcript is never moved,
   * deleted or written to, and an existing file is never overwritten (the
   * carry takes a fresh session id instead).
   *
   * What was measured is the file layout, with a second config dir holding a
   * copy of the same credentials; whether a different Anthropic account's
   * token answers a conversation produced under another one is not yet
   * verified live. Set `false` to keep the replay.
   */
  crossAccountResume?: boolean

  /**
   * Usage levels, in percent of a window, at which a served turn ends with one
   * `▌ **usage:**` note naming the account, the window, how much is used and
   * when it resets. Default `[50, 75, 90, 95]`; `[]` turns the notes off. Each
   * threshold is said once per account per window, and again only after the
   * window resets. Read from Claude Code's own `rate_limit_event`, so the
   * headless transport only. See docs/configuration/accounts.md.
   */
  usageWarnThresholds?: number[]

  /**
   * The usage level, in percent, at which work should leave this account
   * BEFORE it hits the wall. Default `90`; `false` or `0` never. With
   * `accountFailover: "auto"` and another eligible account, new turns move to
   * it until the window resets; otherwise the note names the other accounts to
   * pick a model from. The turn that crossed is never changed: it was served.
   */
  usageSwitchAt?: number | false

  /**
   * Days before an account's stored claude.ai login ends at which a served
   * turn ends with one `▌ **login:**` note naming the account and the command
   * that logs it in again, and the sidebar's Accounts section shows the date.
   * Default `10`, Claude Code's own warning window: the date can be up to 3
   * days early. `false` or `0` turns both off. Read from `credential_expires_at`
   * on each `result`, Claude Code 2.1.318+, headless transport, claude.ai
   * logins only (an API key reports no date). See docs/configuration/accounts.md.
   */
  loginExpiryWarnDays?: number | false

  /**
   * Show what an API-key account has left of the monthly API credit that
   * comes with a Max, Ultra or Team plan, under that account in the sidebar's
   * Accounts section: `api · $95.47 of $100 left · resets 12-26`. Off unless
   * set; keyed by account (`default` on an install with no `accounts`), each
   * entry `true` or `{ grantUsd?, renewalDay?, consoleBalanceUsd?,
   * consoleBalanceAt? }`. Counted from the account's own transcripts and
   * priced per call at list price, so it leads the Console's billing page. A
   * missing grant or renewal day is filled in from the operator's one Max
   * login when that is unambiguous. Display only: never changes a turn. See
   * docs/configuration/accounts.md.
   */
  apiCredits?: Record<
    string,
    | boolean
    | {
        grantUsd?: number
        renewalDay?: number
        consoleBalanceUsd?: number
        consoleBalanceAt?: string | number
      }
  >

  /**
   * List every account's usage windows in opencode-quota: the plugin writes
   * them as `claude-code.json` into Quota's external sources folder
   * (`opencode/opencode-quota/sources` under `$XDG_STATE_HOME`, else
   * `~/.local/state`) at startup and after every usage reading, only while
   * that folder exists, and never creates it. Names, window labels,
   * percentages and times only, never over a `claude-code.json` it did not
   * write. Default `true`, because installing opencode-quota 6.5 or later
   * (which creates that folder) is the opt-in; `false` writes nothing and
   * removes the file at the next start. Quota's own `providers.off` entry
   * `"ext-claude-code"` hides the rows without stopping the write. See
   * docs/configuration/accounts.md.
   */
  publishToOpencodeQuota?: boolean

  /**
   * Routing for Claude's built-in `WebSearch` tool.
   *
   * - `"claude"` (default): Claude CLI runs WebSearch internally via
   *   Anthropic's web search. No MCP setup required, no extra cost.
   * - `"<opencode-tool-name>"` (e.g. `"websearch_web_search_exa"`): forward
   *   the call to that opencode-side tool with `executed:false`. Requires
   *   the corresponding MCP server to be configured in opencode.
   * - `"disabled"`: prevent the model from calling WebSearch entirely
   *   (passes `WebSearch` via `--disallowedTools`).
   */
  webSearch?: WebSearchRouting

  /**
   * Detect mid-session opencode MCP config changes and respawn the
   * underlying claude process so newly enabled / disabled MCPs become
   * visible to the model without restarting opencode or starting a new
   * chat. Eviction happens at the start of the next user turn (never mid
   * tool-call) and the session id is preserved for `--resume` so the conversation
   * continues seamlessly. Defaults to `true`.
   *
   * Set to `false` to keep the previous behavior (cached subprocess
   * survives MCP changes until the chat is reset).
   */
  hotReloadMcp?: boolean

  /**
   * How long a turn waits for opencode MCP servers it reports as still
   * connecting (`pending`) before planning the spawn without them, in
   * milliseconds. Defaults to 3000; `0` disables the wait.
   *
   * This only ever engages on opencode 2, which answers its MCP status call
   * immediately and reports a server it has not finished connecting to as
   * `pending`. opencode 1 has no such status: its own status call blocks
   * until every server has reached a decision, so this budget is what makes
   * a 2.x host behave like a 1.x one. Without it, a conversation whose first
   * turn arrives while opencode is still starting a server spawns `claude`
   * without that server, and only the next turn's hot reload brings it in.
   *
   * Raise it for a slow server, or set `0` to always plan with whatever the
   * host says at that instant. A server slower than the budget is not lost
   * either way: `hotReloadMcp` moves the conversation onto a process that
   * has it on the next fresh turn.
   */
  mcpConnectWaitMs?: number

  /**
   * Route opencode MCP server tools through the in-process `opencode_proxy`
   * MCP server instead of bridging them directly into Claude CLI's
   * `--mcp-config`. Routing through the proxy keeps a single execution site
   * (opencode), so the call is permission-prompted and rendered as an
   * opencode tool call instead of running inside Claude CLI's own MCP child.
   *
   * Defaults to `false`, and that is a change of default rather than of
   * behaviour. It used to default to `true` while routing nothing at all:
   * discovery read `client.tool.list()`, which enumerates opencode's tool
   * registry (built-ins plus plugin-declared tools) and has never contained
   * an MCP tool, so no def was ever built. Discovery now reads the model tool
   * set opencode passes the provider, which is where MCP tools actually live,
   * so the option works. Leaving it on by default would then have silently
   * moved every existing user's MCP traffic off the direct bridge that is
   * carrying it today, so switching over is the operator's call.
   *
   * Two things to know before enabling it:
   *
   * - It only affects the servers this plugin bridges. If the same server is
   *   also registered in Claude Code's own config, Claude reaches it directly
   *   and the proxy is bypassed. Pair this with `strictMcpConfig: true` so
   *   Claude sees only the config this plugin writes.
   * - A routed call executes inside opencode with the calling agent's
   *   permissions, the same trade `proxyOpencodeTools` makes.
   */
  proxyOpencodeMcpTools?: boolean

  /**
   * Append a short system-prompt hint that nudges Claude to chain
   * multiple tool calls within a single turn instead of pausing for user
   * confirmation between subtasks. Each turn boundary in opencode
   * requires the user to manually press "continue" to resume, so for
   * multi-step tasks this option reduces friction. Defaults to `true`.
   *
   * Set to `false` if you prefer the un-nudged model behavior (Claude
   * decides when to end the turn entirely on its own).
   */
  multiStepContinuation?: boolean

  /**
   * Smartly continue incomplete Claude CLI results inside the same opencode
   * turn. Claude CLI sometimes emits `result` after reasoning/tool activity
   * without a useful final answer, which makes opencode stop and wait for the
   * user to type "continue". With the default `"smart"`, the plugin detects
   * those incomplete result boundaries, feeds Claude a small continuation
   * message internally, and keeps the opencode stream open. Final answers,
   * questions, blockers, errors, aborts, and safety-budget exhaustion still
   * stop normally.
   *
   * Set to `false` to disable.
   */
  autoContinueIncompleteTurns?: boolean | "smart"

  /**
   * Model id used when opencode invokes `/compact`. Defaults to
   * `claude-haiku-4-5` — fast, cheap, strong structured summarizer. Set
   * to override per-project in `opencode.json` / `opencode.jsonc`; the
   * `CLAUDE_CODE_COMPACTION_MODEL` env var overrides this in turn for
   * one-off runs without editing config.
   */
  compactionModel?: string

  /**
   * Logger configuration. See `LoggingConfig` for fields. Env vars
   * (`OPENCODE_CLAUDE_CODE_LOG_FILE`, `OPENCODE_CLAUDE_CODE_LOG_DIR`,
   * `OPENCODE_CLAUDE_CODE_LOG_LEVEL`, `DEBUG=opencode-claude-code`) override
   * these values when explicitly set, so a developer can flip behavior for
   * one process without editing opencode.jsonc.
   */
  logging?: LoggingConfig
}

export type ReasoningEffort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max"

export type PermissionMode =
  | "acceptEdits"
  | "auto"
  | "bypassPermissions"
  | "default"
  | "dontAsk"
  | "plan"

/**
 * A named bundle of permission settings, so a safety posture is one option
 * instead of a hand-rolled combination of `permissionMode`, `skipPermissions`,
 * `proxyTools`, `extraDisallowedTools` and `controlRequestBehavior`. Opt-in:
 * unset means today's behaviour, unchanged.
 *
 * `read-only` is the only preset so far. See `src/permission-presets.ts` for
 * what it resolves to and why each part is needed.
 */
export type PermissionPreset = "read-only"

/**
 * The `permissionMode` a resolved preset puts on `ClaudeCodeConfig`.
 * Plugin-internal, never a value the operator sets: `buildCliArgs` translates
 * `"read-only"` into `--restricted` (plus `--permission-prompts none` where
 * the CLI has it) rather than passing it to `--permission-mode`, which would
 * reject it.
 */
export const READ_ONLY_PERMISSION_MODE = "read-only"

export type EffectivePermissionMode =
  | PermissionMode
  | typeof READ_ONLY_PERMISSION_MODE

export type ControlRequestBehavior = "allow" | "deny"

/**
 * `Question` is deliberately absent: enabling it disables Claude Code's
 * built-in AskUserQuestion (via --disallowedTools) and replaces the
 * stop-and-wait deny/markdown path with an in-turn blocking form. That is a
 * behavior trade against the issue-#8 guarantee, so it stays opt-in until it
 * has the same live mileage Task had before v0.10.0 flipped it on. Users opt
 * in by listing it in `proxyTools`; see README "Question proxy tool".
 *
 * It lives here rather than in `index.ts` (which still re-exports it, so the
 * public name is unchanged) because `permission-presets.ts` needs it to say
 * which proxy tools a preset dropped, and `startup-diagnostics.ts` and
 * `doctor.ts` read that answer. Importing `index.ts` from any of the three
 * would be a cycle.
 */
export const DEFAULT_PROXY_TOOL_NAMES = [
  "Bash",
  "Edit",
  "Write",
  "WebFetch",
  "Task",
]

/**
 * The MCP server name the plugin registers its proxy under, and the stem of
 * `PROXY_TOOL_PREFIX` in `proxy-mcp.ts`.
 *
 * It lives here for the same reason `DEFAULT_PROXY_TOOL_NAMES` does:
 * `cli-events.ts` has to recognise the plugin's own server in the CLI's
 * `mcp_server_errors` list, and importing `proxy-mcp.ts` from there would be a
 * cycle.
 */
export const PROXY_MCP_SERVER_NAME = "opencode_proxy"

/**
 * The name of the throwaway Claude plugin the skill bridge stages, and
 * therefore the `<plugin>:<skill>` prefix Claude assigns. Here rather than in
 * `skill-bridge.ts` for the same cycle reason as `PROXY_MCP_SERVER_NAME`:
 * `cli-events.ts` recognises it in the CLI's `plugin_errors`.
 */
export const SKILL_PLUGIN_NAME = "opencode-skills"

export interface ClaudeCodeCallOptions {
  reasoningEffort?: ReasoningEffort
}

/**
 * Claude CLI stream-json message types.
 */
export interface ClaudeStreamMessage {
  type: string
  subtype?: string
  request_id?: string

  // Fast mode, reported on both `system`/`init` and `result`. `off` with a
  // reason is how a request that asked for fast mode but did not get it shows
  // up: the CLI degrades to standard speed rather than failing, so without
  // reading these the downgrade is invisible. `cooldown` is the post-rate-limit
  // state and is temporary.
  fast_mode_state?: "on" | "off" | "cooldown"
  fast_mode_disabled_reason?: string

  // On `result` since Claude Code 2.1.318: when the stored claude.ai login's
  // refresh chain ends, as an ISO 8601 instant. Absent for every other
  // credential and from older CLIs (h #g301).
  credential_expires_at?: string

  // Present on `stream_event` envelopes when --include-partial-messages is on.
  // The inner event mirrors the same shape (content_block_*, message_*, etc).
  event?: ClaudeStreamMessage

  // On `stream_event`, `assistant` and `user` frames: the tool call a
  // subagent's or sidechain's frame belongs to, `null` on the main
  // conversation (the CLI's own schema, read on 2.1.322).
  parent_tool_use_id?: string | null

  request?: {
    subtype?: string
    tool_name?: string
    input?: Record<string, unknown>
    tool_use_id?: string
    permission_suggestions?: unknown[]
    blocked_path?: string
    decision_reason?: string
    title?: string
    display_name?: string
    agent_id?: string
    description?: string
    /** `elicitation` only: the MCP server that asked for operator input. */
    mcp_server_name?: string
    /** `elicitation` only: `form` or `url`. */
    mode?: string
  }

  /**
   * On an `assistant` message the CLI synthesised to report a failure: the
   * kind of failure (`authentication_failed`, `billing_error`, ...). Read by
   * `accountBlockKind`; schema confirmed on Claude Code 2.1.280.
   */
  error?: string

  /** On a `conversation_reset`: the conversation Claude Code started. */
  new_conversation_id?: string

  /**
   * On a `system`/`model_refusal_fallback` (Claude Code 2.1.322): the model
   * that refused, the one that answered instead, whether the swap is the
   * session's or one side response's, the API's refusal category and the
   * uuids of what the CLI withdrew. Read by `parseRefusalFallback` (h #g300).
   */
  original_model?: string
  fallback_model?: string
  scope?: string
  api_refusal_category?: string | null
  retracted_message_uuids?: unknown

  /**
   * On a `system`/`informational` that ends a message before the model saw it
   * (a `UserPromptSubmit` hook, Claude Code 2.1.314 and later): how it ended.
   * `content` beside it repeats the whole original prompt, so only its first
   * words are ever read. Read by `parsePromptBlock` (h #g314).
   */
  prompt_submit_outcome?: unknown
  prevent_continuation?: boolean
  content?: unknown

  message?: {
    role?: string
    model?: string
    content?: Array<{
      type: string
      text?: string
      name?: string
      input?: unknown
      id?: string
      tool_use_id?: string
      content?: string | Array<{ type: string; text?: string }>
      thinking?: string
      /** On a `tool_result` block: the CLI-executed tool failed. */
      is_error?: boolean
    }>
    /** On an `assistant` frame: that one API call's usage, not the turn's. */
    usage?: ClaudeStreamMessage["usage"]
  }

  // `system`/`init` fields. Read by `reportSystemInit` in `cli-events.ts`;
  // shapes confirmed against the CLI's own zod schemas on 2.1.263.
  apiKeySource?: string
  permissionMode?: string
  model?: string
  claude_code_version?: string
  tools?: string[]
  mcp_servers?: Array<{ name?: string; status?: string }>
  /**
   * `--mcp-config` entries the CLI refused to load. Omitted entirely when
   * there are none, and an affected server is absent from `mcp_servers` too,
   * which is why it needs its own field: a skipped server is invisible in the
   * list. See `parseMcpServerErrors` in `cli-events.ts`.
   */
  mcp_server_errors?: Array<{ name?: string; type?: string; message?: string }>

  // `system`/`compact_boundary`. The stream schema emits `compact_metadata`;
  // the CLI's own transcript reader uses `compactMetadata`.
  compact_metadata?: Record<string, unknown>
  compactMetadata?: Record<string, unknown>

  // `rate_limit_event`. See `RateLimitInfo` in `cli-events.ts`.
  rate_limit_info?: Record<string, unknown>

  tool?: {
    name?: string
    id?: string
    input?: unknown
  }

  tool_result?: {
    tool_use_id?: string
    content?: string | Array<{ type: string; text?: string }>
    is_error?: boolean
  }

  session_id?: string
  /**
   * On an `assistant` frame: the transcript record it was written as. One
   * frame per content block, each its own record, and the uuid is the one
   * `--resume-session-at` accepts (measured on 2.1.288, 2.1.293 and 2.1.314,
   * h #g282).
   */
  uuid?: string
  total_cost_usd?: number
  duration_ms?: number
  duration_api_ms?: number
  id?: string
  result?: string
  is_error?: boolean
  num_turns?: number
  stop_reason?: string | null

  /**
   * Per-model totals on `result`, keyed by model id: `inputTokens`,
   * `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`,
   * `webSearchRequests`, `costUSD`. All numeric, which is what makes it safe
   * to forward whole into `providerMetadata`.
   */
  modelUsage?: Record<string, Record<string, number>>
  /**
   * Tool calls the CLI's permission layer refused during the turn. Each entry
   * also carries a `tool_input` on the wire; it is deliberately not declared
   * here, because it can be a whole file's contents and must not be copied
   * into provider metadata.
   */
  permission_denials?: Array<{
    tool_name?: string
    tool_use_id?: string
  }>

  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
    iterations?: Array<{
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number
      cache_creation_input_tokens?: number
    }>
  }

  content_block?: {
    type: string
    text?: string
    id?: string
    name?: string
    input?: string
    thinking?: string
  }

  delta?: {
    type: string
    text?: string
    partial_json?: string
    thinking?: string
  }

  index?: number
}
