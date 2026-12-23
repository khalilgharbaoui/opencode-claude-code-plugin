# Deferred Checks

## Ideas

- 2026-12-23, maintainer: "we need to do 1 but after id like to explore what 3 is capable of and
  weather its for us". Option 3 was a long-lived `claude setup-token` token per account
  instead of periodic browser logins. Explore only, nothing decided.

  Why it came up: `~/.claude-appical` was signed out mid-login (renewed 6.5 days earlier, 30-day
  login, cause unknown) and the Compass renewal waited for a pane that was not running. Option 1
  (claude-renew in the `chrome-agent-work` browser, run by the Compass watcher itself) is being
  built in the toolbox and compass repos, not here.

  What to measure before deciding:
  1. What a `setup-token` token can do in this plugin's spawns: turns, `--resume`, the
     `rate_limit_event` usage readings, `credential_expires_at`, `/cost`, and the extra-usage
     read (`api/oauth/usage`), which may need a scope the token lacks.
  2. How it would reach a spawn: the account wrapper exporting `CLAUDE_CODE_OAUTH_TOKEN` read
     from the Keychain at spawn time, never written to a file or a log, and what
     `claude auth status` and the doctor then report.
  3. Its real lifetime and what happens when it ends or is revoked (the error kind, the
     account-block note).

- 2026-09-06, maintainer: "maybe someday we still want to align it with plan mode of opencode maybe".
  Deferred, not scheduled. Make `permissionMode: "plan"` follow opencode's own plan/build agent
  instead of being a static provider option.

  Cheaper than it looks, and the objection that killed it the first time does not apply:
  the opencode agent is already part of the session key
  (`...::ses_...::context=["claude-code-appical","build"]`), so plan and build turns already
  run as separate `claude` processes. A Tab back to build would spawn one without the flag,
  so a coupled design is not a one-way door the way the static option is.

  What still argues against it, and what to re-check before building:
  1. `"plan"` is only a name. Users define their own agents called plan, some of which write
     plan documents into the repo, and forcing CLI plan mode would break those silently.
     Any implementation needs an explicit opt-in rather than a name match.
  2. The two disagree about how you leave. Claude Code expects an `ExitPlanMode` tool call
     that headless `--print` never offers (measured on 2.1.258, probes recorded in AGENTS.md),
     so the model searches for a tool it cannot find and narrates confusion. Re-run those
     probes first: if a newer CLI offers `ExitPlanMode` headless, this objection dies and the
     `planModeQuestion` bridge becomes reachable at the same time.
  3. It buys little for the common config. opencode's plan mode already denies its own tools,
     and `Bash`/`Edit`/`Write` are proxied by default, so the only gap it closes is Claude's
     unproxied built-ins.

  Shape if built: an explicit option (something like `planModePermission: "follow-agent"`),
  never silent coupling. Do not start this without a user asking for it.

- 2026-09-09, maintainer: "pin to appical but if limits hit switch to default is that possible?"
  **Superseded:** built as account failover (0.24.0; the form first actually switched in
  0.26.2). The per-agent `fallbackAccounts` shape below was not built; failover is
  account-wide and asks rather than switching silently. **The silent switch exists since
  2026-10-16 as the opt-in `accountFailover: "auto"`** (PR #115 by @broskees, h #g236):
  configured order, same group, each account once per request.
  Asked while designing the `dev-support` agent, which must run on the appical account for
  its per-profile MCP servers (Linear, Aikido, Sentry) but should survive that account's
  spend limit. Today it is not possible: the account is the provider, it is fixed for the
  life of the `claude` process, and a `forceModel` agent inherits whoever invoked it. When
  the limit error arrives ("You've hit your individual spend limit", resets at a stated
  time) the turn simply fails and the human restarts on the other account.

  Shape if built: an optional `fallbackAccounts: ["default"]` per agent or per provider.
  On a recognised limit error the plugin respawns the session on the next account with
  the same model, effort and cwd, and says so in the turn. Things to check first:
  1. The failover account may lack the MCP servers the run depends on; the resumed turn
     would need to re-announce its tool list, or the option should refuse to fail over when
     the tool sets differ.
  2. Session key includes the account, so a failover is a new process and loses in-process
     state; opencode's own transcript is what carries over, which is probably enough.
  3. Detection must match the CLI's limit message exactly, not any 4xx, or a transient
     error would silently move billing to another account.

## Dropped

- Dropped 2026-11-23, maintainer: "keep the two" (the plugin keeps registering its own `/btw` on
  opencode 2.3+, beside opencode's). Found 2026-11-19 by the h #g322 lane: opencode 2.3.2 ships a `/btw` of its own
  ("One-shot answer from the session's context without adding to the conversation"), so with the
  plugin its `/` menu shows two `/btw` rows (the plugin's "Ask a side question in the live Claude
  Code session..."). Measure which one a typed `/btw` runs on 2.3.2, whether opencode's reaches a
  `claude-code` provider as a `session.generate` (h #g299) or a turn, and whether the plugin should
  stop registering its own on 2.3+ or keep it.

- Dropped 2026-10-22 at the maintainer's request ("recommended"): the ContextDex "Verified" README
  badge (Julian Mercer, Gmail 19 Oct 2026). A paid-placement pitch ($49 pin, $199/week sponsor)
  whose "MCP audit" does not fit this plugin. No reply, no badge.
- Dropped 2026-10-07 at the maintainer's request: the GitHub fork-network detach (Support ticket
  #4818005). Maintainer: "forget the network detach also they are not going to do it i got mail".
  The repository stays a fork of unixfox/opencode-claude-code-plugin.
- Dropped 2026-10-07 at the maintainer's request: restarting the opencode windows still on an older
  plugin build (Herdr `wA:p4`, `wA:pK`, pid 14428). Maintainer: "forget the old windows ill deal with
  them later".
- Dropped 2026-09-26 at the maintainer's request ("ok do it"): branch `disable-thinking`
  (tip `b80cf54`, a `disableThinking` provider option from 2026-05-29). It worked around a
  CLI bug that corrupted thinking blocks across turns (API 400 "thinking or
  redacted_thinking blocks ... cannot be modified"), last seen in August. If it returns,
  `CLAUDE_CODE_DISABLE_THINKING=1` is the switch, and the plugin already respects it.
- Dropped 2026-09-06 at the user's request: live observation of `idleProcessTimeoutMs: 900000`. The 15-minute eviction and subsequent resume remain unverified in the user's window; no test is planned.

## Backlog

- 2026-12-23, found at the release merge, low, not measured: `claudeSettingsFiles` (h #g354) de-duplicates by path
  string only, while every account's `settings.json` is a link to `~/.claude/settings.json`
  (`SHARED_CAPABILITY_ITEMS`), so with `accounts` set one hook matcher or `sandbox.enabled` is reported once per
  account path (one WARN line each, still one toast) and listed that many times in the doctor. Fix: skip a file
  whose real path was already read.
- 2026-12-23, from h #g355: on a default opencode 1.x install (no `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`) a
  `task` with a `task_id` still reaches opencode unchecked, and opencode 1.x resumes any session it is named (or
  starts a fresh child for an id it cannot find). The parent check `refuseForeignFollowUp` is registered only where
  background subagents run; extending it to every 1.x `task` changes a default install, so it is a maintainer call.
- 2026-12-23, from h #g355: measure whether the `task` description (agent-list overlay plus `TASK_PROXY_NOTE` plus
  the background note, about 1,650 characters before the overlay) is cut by Claude Code's MCP description limit with a
  real agent list, and if so whether the background note at the end reaches the model. The system hint carries the
  same rules and is never cut.
- 2026-12-23: the maintainer's own Claude Code is 2.1.346, so Opus 5.6 and Sonnet 5.6 need an update to 2.1.354+
  before they run here; read 2.1.347 to 2.1.354 for plugin impact first (In progress above). Read through 2.1.356
  in h #g351: safe to update once that branch is merged (it links `~/.claude/rules` into every account's config dir,
  which 2.1.347 stopped reading from `~/.claude`).
- 2026-12-23, from h #g351 (opencode 2.6, all behind flags that are off by default, so nothing to do until one turns
  on): `subagent_join` gives `shell` a `persistent` field the proxied `bash` def does not offer (h #g308 adds only
  `background`) and shortens the dispatch answer; `codemode_wait` adds a `wait` tool to Code Mode, to read against
  the plugin's do-not-poll notes; `idle_compaction` is opencode's own idle compaction, to read against
  `cacheKeepalive` (h #g330) and the manual-compaction release (h #g334: which `reason` does it end with?). Measure
  each before it becomes a default.
- 2026-12-23, from h #g351: opencode 2.6 adds `Model.experimental.defaultVariant`, and Claude Code 2.1.354 starts
  Opus 5.6 and Sonnet 5.6 at `medium` when no effort is set. Declaring `defaultVariant: "medium"` on those two would
  make opencode's picker show the effort that really runs. Maintainer decision, not yet asked.
- 2026-12-23, from h #g351: opencode 2.6's `experimental.step` hook (one call per session step) is unused here; a
  candidate for the progress line or the turn history, nothing planned.
- 2026-12-23, from h #g351, watch: Claude Code 2.1.348 says `claude -p` stops before a Claude plan's chat continues
  on a Console API key. It did not fire in any probe. A carried resume already passes `--allow-account-switch`
  (h #g340); a resume on the SAME account whose config dir was logged into a key since is not handled and would end
  on the CLI's refusal.
- 2026-12-12, from h #g343: `apiCredits` counts only calls a transcript holds. Not counted: a `/btw` side question
  (headless `side_question`), `leanGenerate` and `titleModel` (`--no-session-persistence`), and the calls of the
  compaction fork and the interactive aside fork, whose transcript copies the plugin deletes (`retireCompactionFork`,
  `askAside`). Counting them would mean reading the result frame's cost on those paths, or reading a fork's copy
  before deleting it. Small amounts; measure how often they occur on an API-key account before building anything.

- 2026-12-12, maintainer: "i think flow should be warn me when extra usage kicks in / sometimes i rather switch to default account.. than finish that because its 300 per month gijs told me / also i like the plugin to show the extra usage amount from claude in the sidebar beneath its account / as for the api account show how much there is left there / i need more info so i can decide which resources to use when / how can i go about this that its all transparant for me".
  On scope: "this should not effect other users of the plugin because its open source so we need to be carefull here if not possible just leave it to me to decide and focus on transparancy of where what funds are and how much so i can see and decide", and "make it something good and generic so it work on for all who use this plugin not just only me ... maybe this can be part of the ask that exists or if better seperate".

  Scheduled: one implementor lane after 03:40 on Sat 12 Dec 2026 (appical window reset), in its own worktree, one PR. Decided:
  1. Extra usage is not a rejection. A `rate_limit_event` with `status: "rejected"` and `isUsingOverage: true` (measured 2026-12-12 on CLI 2.1.346, account appical, five_hour utilization 1.01, `overageStatus: "allowed"`) was served from paid extra usage, yet `isRateLimitRejected` (src/cli-events.ts) counts it as rejected and plugin.log printed "Claude Code rejected this request". Record the account as "on extra usage until the reset" instead.
  2. Sidebar, under each claude.ai account: extra usage state and the exact amount (`extra $42 of $300 · in use · resets Jan 1`), read from the endpoint Claude Code's own /usage panel uses (`api/oauth/usage`; `extra_usage`, `used_credits` and `monthly_limit` are in the 2.1.346 binary; headless `/usage` does not print them). Needs that account's own OAuth token (macOS Keychain, else the config dir's credentials file): never logged, never stored, opt-in, and shows nothing on any failure. Maintainer chose exact over a local estimate.
  3. Sidebar, under an API-key account: what this machine spent this cycle (sum of `total_cost_usd`, persisted across restarts), and `~$X of $Y left · resets <date>` when the operator configures a grant amount and reset day. Matched the Console on 2026-12-12 (a $0.0025 test turn took $100.00 to $99.99).
  4. A generic, opt-in extra-usage gate per account, off by default so nothing changes for other users: before a new turn on an account known to be on extra usage, a form (reuse the `accountFailover: "ask"` form if it fits, else a sibling) offers: carry on with extra usage until the window resets (amount shown), switch to another configured account, or stop. One answer per account per window. The first turn that crosses into extra usage cannot be stopped, because the event arrives with it; `usageSwitchAt` keeps that rare.
  5. Each turn's cost line names what paid: plan usage, extra usage or API credits.
  Not doing: classifying conversations as work or private. The maintainer decides that by hand; the plugin only makes the money visible. Interim config on the maintainer's machine: `accountFailover: "ask"`.
  Status: items 1, 2, 4 and 5 in PR [#219](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/219) (h #g342, see Done); item 3 in its own lane (h #g343).

- 2026-12-11, from h #g337, for the main session once PR #212 is merged: mark the upkeep report with
  `upkeep-report.py --mark-read opencode2 2.5.1` (the newest opencode verified: tarballs, source, binary and a
  live run; 2.4.5 read without a live run, 2.4.4, 2.4.6 and 2.5.0 not on their own) and
  `--mark-read claude-code 2.1.337` (the newest Claude Code read).
- 2026-12-12, from h #g339, for the main session once the 2.1.346 read is merged: mark the upkeep report with
  `upkeep-report.py --mark-read claude-code 2.1.346` (the newest Claude Code read).
- 2026-12-11, from h #g337: since Claude Code 2.1.334 a plugin spawn on a 1M model is compacted by Claude Code
  near 400K tokens (telemetry is off on every spawn; measured with a fake API, `pre_tokens: 450010`). The plugin
  already writes its `context compacted` note. The docs line is in `docs/guides/compaction-and-thinking.md` (done
  2026-12-11, maintainer: "Docs line now, rest later (Recommended)"). Left: decide whether opencode should be told the
  smaller working window (its gauge stops near 40% of the registered 1M, and its own compaction no longer fires).
  Added from h #g339: unchanged on 2.1.346, and `get_context_usage` now reports `autoWindowAhead: 400000` beside
  `autoCompactThreshold`, so the free catalog probe (h #g279) could read the working window from the CLI itself
  rather than a constant.
- 2026-12-11, from h #g337, low: Claude Code 2.1.337 says terminal titles with nonessential traffic off "each take
  a model request". The interactive transport runs its TUI that way, in a PTY nobody sees, and such a request is
  not in the transcript the synthesized cost reads. The title gate reads the same in 2.1.332 and 2.1.337, so it is
  unmeasured. Either fill `CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1` on the interactive spawn as a gap-fill (like
  `cliHygieneEnv`), or measure a TUI turn against a fake API first.

- 2026-12-12, found by the h #g338 lane, not investigated: one `director` conversation
  (`ses_dd165646bffeY7Oy4yBUm32iwr`) got fresh Claude sessions replayed as text at 5 Dec 22:02 and 22:40 (plus the
  build key's at 22:41 and another on 8 Dec 00:26), each `[~1,000 earlier messages omitted ...]`. A replay is lossy
  however it is bounded, so find out what made each one start fresh instead of resuming (a restart the resume
  store refused, a rewind, a sibling carry that failed). No plugin log is kept for those days; the next case needs
  `OPENCODE_CLAUDE_CODE_LOG_FILE=1` and the `replaying the conversation as text` NOTICE's `reason`.

- 2026-11-30, from h #g331 (Claude Code 2.1.323 to 2.1.332): Code Mode. Claude Code 2.1.323 added it as an
  opt-in (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` in the shell or user settings), and since 2.1.329 it starts with
  nonessential traffic off, so the plugin's own `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` no longer keeps it
  off. Measure a logged-in Code Mode spawn on both transports (the `REPL` tool and calls made from a script on
  the stream, the first-session confirmation, resume), then decide: fill `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=0` on
  every spawn (a `0` anywhere wins) or serve `REPL`. Off unless an operator sets it; not set on this machine.
- 2026-11-30, from h #g331: Claude Code 2.1.332 counts SDK mid-turn messages as the user's where feature flags
  aren't fetched (every plugin spawn), from Opus 4.8 on, and asks hosts to mark relayed text `isSynthetic: true`.
  Measure how a message forwarded beside a proxied tool result (h #g204) is framed with and without the mark, and
  whether the plugin can tell opencode's own notices (background shell, mail watch) from the operator's messages.
- 2026-11-30, from h #g331, low: `mapReadRules` passes an opencode read deny whose pattern holds a comma as one
  `Read(...)` argument, and Claude Code splits it there (since 2.1.326 with a startup warning). Refuse such a
  pattern with a kebab reason, or carry it in `--settings`' `permissions.deny`. A default install maps nothing.
- 2026-11-30, from h #g331, low: Claude Code 2.1.332's `system`/`task_list_statuses` frame (`@internal`) sets task
  statuses Claude Code changes itself, with no `TaskUpdate` call; the todo ledger (h #g85) ignores it. Measure
  when it is sent (with `enableTodoTools`) before reading it.
- 2026-11-30, from h #g331: before `INTERACTIVE_MEASURED_CLI` moves past 2.1.314, a live run on 2.1.332 (its
  screens read unchanged in the binary) and fixtures under `test/fixtures/interactive/2.1.332/`. Check then what
  "pasted text marked for Claude as pasted" (2.1.328, feature flags off) does to the message the transport pastes,
  which calls in bypass mode now raise a dialog (2.1.326), and the Fable usage-credits menu (2.1.323).
  Added from h #g337: 2.1.337 drops the plan dialog's lead sentence ("Claude has written up a plan and is ready
  to execute.") and the login screen's "OAuth token has expired"; the classifier keys on neither alone, but check
  the drawn plan dialog and record `test/fixtures/interactive/` for the version measured.
  Added from h #g339 (2.1.339 to 2.1.346): whether 2.1.341's "if you start typing while "Yes" is selected, your
  words now go to Claude as feedback" turns `answerPlanApproval`'s digit keypress into feedback; the 2.1.339
  "This session belongs to another account" dialog on a carried resume (the plugin fills
  `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` on a carried TUI resume since h #g340; check the dialog then stays away
  and the turn continues); prompts that now wait while an unsent message sits in the input (2.1.339; the transport submits
  with Enter); the managed-settings question that now opens on "No, exit Claude Code" (2.1.339, only where an
  organization pushes managed settings); and 2.1.345's startup notice that fast mode draws from usage credits.
  The dialogs' key hints are lower case since 2.1.341, which the case-insensitive classifier already covers.
- 2026-11-30, from h #g332 (opencode 2.4.3 and 1.19.6): deferred by the maintainer, 2026-11-30, verbatim: "Later (Recommended)", to be fixed after a live measurement. opencode bounds the images a request carries. Past
  25 MiB of inline images the oldest are replaced with one text part ("[This image was removed to reduce the
  request size ...]") until the rest fit 15 MiB; opencode 2 since 2026-07-31 (#39929, cut made stable in #56983),
  opencode 1 from 1.19.6. That rewrites a message already in the history, and the plugin's message digest holds an
  image's bytes, so `classifyConversationChange` reads `rewound` (checked: `sharedMessages: 2, removedMessages: 4,
  removedUserMessages: 2` when the first image was replaced), ends a healthy `claude`, drops its session and
  replays, again at each later cut; a restart's resume (strict chain) is refused the same way. Proposed: digest an
  image part and that exact placeholder alike in the shape chain (and the checkpoint anchor), a `DIGEST_VERSION`
  bump with old records compared as before. Needs the maintainer's call, then a live session past 25 MiB.
- 2026-11-30, from h #g332: opencode 2.4.3's `session.generate` takes `history: false`, `system`, `model` and a
  forced `output` tool (`respond`, by `toolChoice`), for Code Mode's `agent()` and `llm()` behind the
  `codemode_agents` flag. Such a request still arrives as `kind: "generate"` with the session's affinity, so the
  plugin answers it as a side question on the conversation's live `claude` (h #g299): with the conversation it was
  told to leave out, without its own system prompt, and with no way to make the forced tool call. Off unless the
  flag is on; measure with it on, then route a history-less or tool-forcing generate elsewhere (`leanGenerate`'s
  lean `claude -p`, or a refusal) or serve it.
- 2026-11-30, from h #g332, low: opencode reads agent files recursively (`{agent,agents}/**/*.md`, an agent in a
  subfolder is `team/reviewer`) and primary agents from `{mode,modes}/*.md`; the plugin reads only the top level
  of `agents/` and `agent/`, so such an agent gets none of its plugin keys (`forceModel` and the rest).
  Pre-existing on both majors.

- 2026-11-16, from the h #g320 diagnosis: (1) done 2026-11-23: `▌ **stream timeout:**` closes in opencode.db,
  deduplicated by message time: 24 in the 30 days before v0.73.4 (tagged 2026-11-15 01:45 UTC), 2 since,
  both the 2026-11-19 subagent whose API requests got no answer, which v0.76.0 now resends; the sleep fix holds; (2) partly done in h #g323
  (PR [#197](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/197)): a request that
  got no answer at all is interrupted and resent once on the same process; a stream that started and
  then stalled is still only closed, on purpose, because resending it could bill its output twice
  (Claude Code itself resends one after 300 s of idle); (3) done in h #g323: the note is worded from
  what arrived, and a reply whose `end_turn` arrived ends as a stop.

- 2026-11-14, found while fixing h #g312, not fixed (not in that PR's scope): dcp's `compact`
  message reference (`\n@1044@`) is not stripped in two places that strip its XML form.
  `src/claude-session-wrapper.ts` (the interactive transport types it into the TUI with the
  message) and `promptChars` in `src/turn-history.ts` (counts it into a prompt's length for the
  progress estimate). Neither loses an answer; `withoutTrailingDcpMessageRefs` and the two
  patterns in `src/dcp-message-refs.ts` are the shared pieces to use.
- 2026-11-14, noticed while fixing h #g313, not fixed: on opencode 2 every location's `setup`
  rebuilds the one process-wide agent registry with that location's project directory, so the
  last location set up decides which project's `.opencode/agents` the registry (and now its
  refresh) reads. Pre-existing; unmeasured whether a second location ever runs turns here.

- 2026-11-11: `workdir`: both majors' shell/bash tools have it (opencode 1.19.4 `bash`, opencode 2.x
  `shell`) and `src/host-tools.ts` passes it through, but the proxied `bash` def does not offer it.
  Maintainer: its own item, not in the background-flag PR (2026-11-11).

- 2026-11-10, found by the pr173 lane (h #g295), not measured: Claude Code 2.1.322 adds fast mode on
  Vertex, while `docs/models.md` says fast mode excludes Bedrock, Vertex and Foundry. Check on a Vertex
  setup before changing the docs.

- 2026-11-04, found on the alwasiyyah session's server (h #g292, "Not fixed here"): a `task` proxy call
  held unemitted (`emitted: false`, `channelClosed: false`) for 3.5 hours, warning `proxy call still
  waiting, no deadline` every five minutes, while later turns on the same session key ran normally on a
  fresh `claude` and never saw it. The server had re-imported `dist` 12 times that day, so the guess is a
  call parked in an older plugin copy after the session moved to a newer one (h #g269); `sessionHeldHere`
  counts a writing session or an open form, not a parked call whose child is gone. The call's start had
  rotated out of `plugin.log`. Next time: capture the log when the first stall WARN appears, and check
  whether a copy with no child left should reject its parked calls.
- 2026-11-04: `plugin.log` keeps about an hour at INFO on a busy machine (97 KB in 20 s, two files), so
  anything older cannot be traced after the fact. Consider a larger rotation or a per-session filter
  before the next post-mortem needs it.
- 2026-11-04, seen while lane `flakes3` ran its load tests: the lane's own turn ended on the start
  watchdog ("Claude process produced no output after the envelope write") at a 1-minute load of 58 to
  68. Unknown whether the `claude` child was wedged or only starved. If a busy machine alone can end a
  healthy turn, the watchdog (h #g84, h #g256) may need to tell the two apart; measure a reused child's
  time to first output under load before changing anything.

- 2026-11-01, found by the testhygiene lane (PR #156, h #g283), not scheduled: two opencode
  processes can overwrite each other's store writes: every store under
  `$XDG_STATE_HOME/opencode-claude-code-plugin/` saves by read, merge and rename with no lock
  between processes. Measured in tests (16/40 lost writes with one shared state dir). A lost
  write costs one resume record or one progress sample. A fix means a lock in eight stores.

- 2026-11-01, found by the patch lane (h #g281): on opencode 2 both opencode's own `/btw`
  (the TUI's "Ask a side question", any provider) and this plugin's server command are
  registered as `/btw`. Which one a `/btw` typed in the TUI reaches has not been measured.
  Check in a `--standalone` TUI under scratch XDG dirs with the plugin loaded, and say which
  in `docs/guides/btw.md` (it currently says this is unmeasured).

Feature ideas live in the vault note `opencode-claude-code-plugin/Future Features.md`; this list is
checks and suspected defects found in passing.

- 2026-10-23: a dcp compression of a MID-THREAD range would still be read as a `rewound`
  conversation, and nothing has measured it doing so. Found while fixing the false rewinds
  of h #g262: the two large-removal verdicts in the log (`shared 4 / removed 173 /
  removedUser 15` and `70 / 131 / 6`) looked like a prune and were not one, because
  `removedUserMessages` counts the whole removed tail rather than what changed, and both
  affected sessions held zero compressed-block parts and zero `compress` tool calls
  (against 1,643 `compress` calls elsewhere in the same database). So no rule was built.
  If it is ever measured: a dcp compression is not an operator edit and must not end the
  Claude session, and the narrow signal to key on is the `b`-form reference dcp gives a
  compressed block (`<dcp-message-id>b3</dcp-message-id>`, `@b3@`), which
  `src/session-fork.ts` already recognises from h #g258 and h #g259.

- 2026-10-30: suspected defect, session titles on opencode 2.1.4. A fresh demo session
  (scratch XDG dirs, plugin 0.63.3 from `dist`, model `claude-code/claude-opus-5-5`, first
  prompt "look at this repo and tell me two things at once...") was titled
  "Here First Message Conversation Message Look" in the TUI sidebar. Those words look picked
  from opencode's title-request instructions rather than from the user's message, so the
  title stub (`src/title.ts`, h #g36) may be reading the wrong part of a V2 title request.
  Seen while recording the launch demo (vault `Launch/Demo recording.md`); covered over in
  that clip. Check what a V2 title request carries before changing anything.
  2026-11-10: cause confirmed by [#169](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/issues/169)
  (@army113): the V2 title request's user text opens with "Here is the first message of
  the conversation: <message>...", and the stub keeps those words. `titleModel` (h #g294)
  names sessions with a real model as an opt-in; the default stub still reads the lead-in.
  2026-11-10: **done** (lane `default-title`, approved "yes"; h #g296): `synthesizeTitle`
  now titles the text inside the request's `<message>` (or `<conversation>`) element.
  Measured on 2.2.6 and 1.19.4; live, a new 2.2.6 session is "Why My Rust Borrow Checker
  Reject" where it was "Here First Message Conversation Message Why", and 1.19.4 is unchanged.

## Deferred decisions

Only decisions about this plugin belong here. Items about the global opencode config
(Slack MCP auth, opencode's Linear OAuth, the unused `lmstudio` block) and the separate
`opencode-local-ollama` package were moved on 2026-09-28 to the vault note
`opencode/Open items.md`; they were recorded here only because the sessions that raised
them ran in this directory.

## Open from you


Questions the maintainer still owes an answer on. Written here the turn they are
raised, so they survive context compaction; removed when answered, done or dropped.

- 2026-11-10: what to build next from Future Features (doctor warnings for setups that fail silently,
  model aliases such as `opus`, a `task_send` to steer a background subagent, continuing a terminal
  `claude` session in opencode): pick any, or hold.
  Deferred again by the maintainer, 2026-11-15 and 2026-11-23 ("later", also for the subagent startup
  stall below). Answered 2026-12-23 ("ok do it and tend to the rest as well"): model aliases and the
  doctor warnings (a) and (b) are built in h #g354 (see Done); `task_send` and continuing a terminal
  session are still open.
- 2026-10-08: subagent startup (~25 s). Maintainer: "do 1 but not fully just comment it out, 2 pin it, 3 lets
  try 1 and 2 and see if 3 is needed". Done: `slack` parked under `_parkedMcpServers` in both Claude accounts'
  `.claude.json` (pinned 1.3.0), opencode's slack pinned to 1.3.0 (backups `*.bak-slack-20261008-214042`).
  It did not fix the wait, and option 3 (`strictMcpConfig`) would not either. Measured cause: opencode's
  server worker FREEZES 30 to 35 s when the parent session takes its next step after a dispatch (probe on
  the in-process proxy: no answer 21:47:20 to 21:47:56, no plugin log line in that window; the plugin's
  next call came after). The parent here is ~1,500 messages / 10 MB, and tool round trips in it grew from
  ~4 s to 100 to 250 s over the day. The subagent's claude waits for opencode_proxy, hits Claude Code's
  30 s MCP connect timeout and starts WITHOUT its tools ("no shell tool"). Next: confirm in a fresh session;
  find whether opencode or a plugin (dcp's message transform) burns the time. Maintainer: "1". The
  plugin-side half is **done** (v0.54.2, h #g235): `MCP_TIMEOUT=120000` on every spawn unless set.
  Fresh-session comparison (ses_ee2d834cbffetpphLRGHNa8dpJ, 6 messages): dispatch 22:15:24, spawn
  +1 s, `claude` ready +3.2 s, first tool call +10 s; in the ~1,600-message session the same spawn took
  35 s to get ready. So the stall scales with the parent session's size. Whether opencode or dcp's
  message transform burns it (needs a large session with dcp disabled): maintainer, 2026-10-09: "later".

## Owed checks

Verification still owed, copied from the vault's `Future Features.md` "Next up" on 2026-10-24
(maintainer: "do the most recommended for all in 1 go"), because they are checks, not features.

  Deferred again by the maintainer, 2026-11-15.
- Around 2026-11-08: review the progress estimate again, once the busy keys have 30+ samples.
  The 2026-10-25 review (one week, read-only) found a forward test of 44 to 45% in band against
  a 50% target, estimates about 13% long on the median, a typical miss of x2.2, worst on
  build/fable-5-1 (x4.4) and build/plan on opus-5-5 (38% in band). A per-key calibration,
  simulated, fixed the bias but made the typical miss worse (x2.27 to x2.52), so the estimator
  stays as is. Note for next time: the doctor's in-band figure reads about 7 points above the
  forward test, because its calibration is scored on the residuals it was fitted to.
- Live checks owed by v0.55.0: `accountFailover: "auto"` (PR #115) and PR #115's v0.60.2 fixes against
  two real logins hitting real limits (needs the second login under Parked), and the #114 agent-switch
  gap replay on opencode 2.
- With the next compatibility sweep, still not measured on opencode 2.2.x (h #g287 ran the headless and
  interactive lists only): the account-switch and dispatch forms, the MCP bridge with a real server and
  background subagents.
- From v0.69.0 (PR #168, h #g293): the Windows account switch off `default` has not run on a real
  Windows machine with two logins. Its four `doStream` tests use POSIX fakes, so the Windows CI job
  skips them.
- Next fork sweep: mid-December. The last ran 2026-11-24; a 2026-11-30 spot check found one push,
  already in master (AGENTS.md, Fork sweeps).

## Parked

- 2026-10-08: optional, needs the maintainer: a second non-work Claude login, only to live-test a
  switch between two real logins and an expired-login switch. Every failure path falls back to the
  replay, so normal use answers it too. MCP elicitation as a form is parked in Future Features.

## In progress

- 2026-12-23: review of contributor PRs [#223](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/223)
  (fixes issue [#222](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/issues/222)),
  [#224](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/224) and
  [#226](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/226) by @army113 (one review lane, read
  and measure only), then [#225](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/225) by
  @puzzlemoondev, then reading Claude Code 2.1.347 to 2.1.354 and verifying opencode 2.6.4. Maintainer, verbatim:
  "The ones adding new models go first then we do the rest", "Review after the others (Recommended)" for #225 and
  "After the PRs (Recommended)" for the upstream reads. Then, 2026-12-23, verbatim: "ok do it and tend to the rest
  as well but please no long sleeps or waitig times just get it all done". Claude Code updated 2.1.346 -> 2.1.356
  the same night. Four lanes run at once: the PR review (#223, #224, #226, worktrees `occ-pr223/224/226`, history
  h #g347 to h #g349), #225's review (`occ-pr225`, renumbered h #g350), Claude Code 2.1.347 to 2.1.356 plus opencode
  2.6.4 (`occ-upstream`, branch `compat/claude-code-2-1-356`, h #g351) and the small fixes (`occ-smallfix`, branch
  `fix/december-backlog`, h #g352: 5.6 dispatch presets, retiring `claude-opus-4-5`, the huge-message compaction
  clip, the title stub's abort watch). The PR review reported: #223, #224 and #226 merge with its review commits
  (`occ-pr223` 9551ce1, `occ-pr224` 8799819, `occ-pr226` 3c061fa, unpushed), in the wave's one release. Started
  in its slot: the second session copy (`occ-dupcopy`, branch `fix/one-process-per-session`, h #g353). #225's
  default decided, verbatim: "i agree having opencode-quota is the opt-in and we integrate if its there" (stays on).
  #225's review reported: merge with its two fixes (`occ-pr225` 661d1c6, unpushed: never overwrite another
  publisher's `claude-code.json`, publish off the turn path). Started in its slot: model aliases, the doctor's
  silent-breakage warnings and the two #211 quirks (`occ-ergonomics`, branch `feat/aliases-and-doctor-warnings`,
  h #g354). The small fixes reported: PR [#228](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/228)
  (retired Opus 4.5 runs as `claude-opus-5-5`, Anthropic's second-named replacement, because a fixed mapping cannot
  know the installed CLI and 5.6 errors without 30-day data retention). Started in its slot: `task_send`
  (`occ-tasksend`, branch `feat/task-send`, h #g355; measure first whether a `task` call naming a running child
  already reaches it). Still to start when the usage window allows: continuing a terminal session, the startup
  stall. Release plan, maintainer, verbatim "yes do it please once the dust is settled": v0.85.0 as soon as the
  running lanes are in (one CI run), the last two items as v0.86.0. Retired Opus 4.5 runs as `claude-opus-5-6`
  (maintainer: "if 4.5 is retired yes retire it also default is 5.6 going forward"; #228's lane is switching it,
  done in `8df24da`, and retired Sonnet 4.5 to `claude-sonnet-5-6` on the same reading). The upstream lane
  reported: PR [#229](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/229) (Claude Code 2.1.347+
  skips `~/.claude/CLAUDE.md` and `~/.claude/rules` under `CLAUDE_CONFIG_DIR`, so `rules` is linked into every
  account dir now; a damaged `.claude.json` is quoted in the failure note; opencode 2.6.6 needs nothing). Usage at
  65% at 03:03 with four lanes left, so the last two items wait for the 06:40 reset. Also reported: PR
  [#230](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/230) (one `claude` turn per session
  across opencode processes) and PR [#231](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/231)
  (aliases, doctor warnings, #211 quirks). Building the release locally: `occ-release`, branch `release/next`, all
  eight merged in history order by a lane; `feat/task-send` joins when it reports. Effort for 5.6 decided,
  verbatim: "i always used xhigh to start and people are free to pick what they want if antropgic default is medium
  maybe we should go along but for me personally i like to keep it xhigh": the plugin declares no default effort. Releases now
  get one CI run, on the tagged commit (maintainer, verbatim: "will this consume a lot of CI? keep that to a
  minumum without loosing quality?"). Still to start once a slot frees: the second session copy after a restart, the
  Future Features (doctor warnings, model aliases, `task_send`, continuing a terminal session), the subagent
  startup stall in large sessions, and the two #211 quirks. Closed by the branches merged in `release/next`: the
  second session copy (PR [#230](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/230),
  h #g353), and the doctor warnings for hook matchers and `sandbox.enabled`, model aliases and the two #211 quirks
  (PR [#231](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/231), h #g354). Still open from
  that list: `task_send` (running), continuing a terminal session, the oh-my-opencode doctor warning and the
  startup stall.

## Done

- 2026-12-23: **done** (branch `fix/december-backlog`, h #g352): every prologue exit that answers without a turn
  stream disposes the abort watch (`watchTurnAbort`): the title stub, the doctor, `/btw`, a step with nothing new,
  both dispatch-form turns, the account-failover stop and the exhausted `"auto"` chain. The main path keeps it.
- 2026-12-23: **done** (branch `fix/december-backlog`, h #g352): `buildCompactionHistory` clips the first message
  that does not fit its 180,000 characters in the middle into the room left (at least 2,000), as the replay clips,
  so a compaction of one huge message keeps its head and tail instead of handing the model only the instruction.
- 2026-12-23: **done** (branch `fix/december-backlog`, h #g352): `claude-opus-4-5` and `claude-opus-4-5-20251101`
  retired like Sonnet 4.5 (h #g302), running as `claude-opus-5-6` with one WARN naming both prices. The page now
  names "`claude-opus-5-6` or `claude-opus-5-5`"; maintainer, verbatim: "if 4.5 is retired yes retire it also
  default is 5.6 going forward". Claude Code 2.1.356 does not remap it (free probe); its legacy Opus 4.1 remap now
  lands on 5.6. Retired `claude-sonnet-4-5` follows: it runs as `claude-sonnet-5-6` now (the page names 5.6 alone).
- 2026-12-23: **done** (branch `fix/december-backlog`, h #g352): the subagent dispatch form's Opus and Sonnet presets
  name `claude-opus-5-6` and `claude-sonnet-5-6`, and the 5.5 ids on a Claude Code below 2.1.354 or of unknown
  version; doc examples moved to 5.6.
- 2026-12-23: **done** (branch `feat/aliases-and-doctor-warnings`, h #g354): model aliases
  (`opus`, `sonnet`, `haiku`, `fable` in `forceModel`, `defaultSubagentModel` and `fallbackModels`, resolved to the
  newest model the installed Claude Code can run); the doctor and a startup warning for a hook matcher naming a
  proxied tool and for `sandbox.enabled` beside a proxied bash (Future Features "Silent-breakage warnings", items a
  and b; c is out of scope); and the two #211 quirks from h #g336, closed from the Backlog: on opencode 1 a bare id
  is no longer registered again as a `$0` pass-through on an account provider (fixed, measured on 1.19.4 before and
  after); on opencode 2 the bare `claude-code` stub provider is opencode's own doing and cannot be removed by a
  plugin, so `docs/models.md` now says to put model entries in the account blocks there (measured clean on 2.5.1).
  Maintainer, verbatim: "ok do it and tend to the rest as well but please no long sleeps or waitig times just get it
  all done".
- 2026-12-23: **done** (v0.84.0, PR [#227](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/227)
  by @army113 with a maintainer follow-up, h #g346): Claude Opus 5.6 and Sonnet 5.6 registered at their published
  prices, Claude Code 2.1.354 as their floor, no fast twin for Opus 5.6.
- 2026-12-23: **done** (branch `fix/one-process-per-session`, h #g353): the second copy of a running
  session after "The server restarted while you were working" (the 2026-12-08 backlog item, seen 2026-11-26).
  Maintainer, verbatim: "ok do it and tend to the rest as well but please no long sleeps or waitig times just get
  it all done". Whose: opencode's. 2.5.1's `serve --service` resumes every session marked mid-turn
  (`time_suspended`, a bare timestamp with no owner) that is not active in its own process, so a second server
  resumes sessions another live process still runs; each process's plugin then started its own `claude`. Fixed on
  the plugin's side: a per-session claim under `$XDG_STATE_HOME/opencode-claude-code-plugin/session-claims/` (pid
  plus start time), held only while a process writes to the session, so the second copy spawns nothing and ends on
  one `▌ **running elsewhere:**` note; between turns a session still moves and resumes from the other process's
  record. Live on 2.5.1 with a fake CLI. Not ours to fix: opencode still sends the restart turn (an owner on its
  claim would stop it; not filed). The operator memory `opencode-restart-duplicate-session` can retire once this
  ships.
- 2026-12-13: **done** (v0.83.1, PR [#221](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/221), h #g344): extra usage reads no longer trip the
- 2026-12-15: **done** (v0.83.3, PR [#218](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/218)
  by @army113 with a maintainer follow-up, h #g345): a first turn reports a seeded context reading instead of zeros,
  bounded by half of opencode's own window, and a compaction of a lone first prompt keeps the prompt. Maintainer,
  verbatim: "Review lane first (Recommended)", then "Push fixes, merge, release (Recommended)" and "Use the new
  wording (Recommended)". The review found and fixed the window bound reading only the served model's window.

  endpoint's rate limit. After a restart of three opencode windows, `api/oauth/usage` answered `429` for both
  claude.ai logins and v0.83.0 deleted both readings. A refusal that says nothing about the account (408, 429, 5xx,
  a timeout, a network error, an expired login) now keeps the reading and backs off (the interval doubling to an
  hour, or a longer `retry-after` up to six hours; the endpoint was measured answering `retry-after: 0`); only no
  login, 401, 403, another HTTP error or another shape deletes it. Reads are machine-wide through
  `account-funds.json` (`reads`), so N windows cost one read per account per interval; an API-key account is never
  read once a turn shows the key. An old reading is drawn muted `as of HH:MM`; the doctor shows last read, last
  refusal and next read; a refusal is one INFO line per change of reason. The watch moved to a `.v2` key and every
  pass stops a v0.83.0 watch left on `.v1`, so a window that loads the build without a restart (h #g268) stops
  the old per-process reads. The lane's entry, kept from In progress:
  2026-12-13: `showExtraUsage` deletes a reading on any refused read, and after the maintainer's restart every read
  of `api/oauth/usage` answered HTTP 429 (three opencode servers, each running its own watch), so the `appical`
  line vanished (a lane, `fix/extra-usage-429`, h #g344): keep the reading on 429/5xx/timeout with a backoff,
  share reads across processes through the store, log refusals at INFO.
- 2026-12-12: **done** (v0.83.0, PR [#219](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/219), h #g342): the funds transparency plan,
  items 1, 2, 4 and 5 of the 2026-12-12 Backlog entry (lane `feat/funds-transparency`). Extra usage is no longer
  read as a refusal (recorded as `extra_usage` until the window resets, never a target for `"auto"`, the usage
  switch or the keepalive); `showExtraUsage` draws `extra €147.29 of €300 · in use` under each claude.ai account
  from the `/usage` panel's endpoint with the account's own login (token used once, never stored or refreshed);
  `extraUsageAsk` asks continue / move / stop before a new message on an account on extra usage; `turnStatsPayer`
  names the payer in the `turnStats` footer. All three options off by default. Item 3 (the API account's balance)
  shipped first as v0.82.0 (PR [#220](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/220), h #g343); this PR is rebased onto it and shows
  both lines side by side. The lane's history, kept from In progress:
  2026-12-12: the funds transparency plan (the 2026-12-12 Backlog entry), all five items in one PR (a lane,
  `feat/funds-transparency`, worktree `opencode-claude-code-plugin-funds`, h #g342). The first lane stopped at 04:04
  after part of step 1; restarted 20:4x. Maintainer, verbatim: "Run all five now (Recommended)". Item 3's source,
  maintainer verbatim: "Transcripts + cycle (Recommended)", offered as "exact per call, live, opt-in. Sidebar: 'api ·
  $95.47 of $100 left · resets 12-26'. Grant and renewal day are settings, prefilled from your Max plan where it's
  unambiguous", after he asked for "something even better" than a local turn ledger, Admin API or a headless
  Console page. Measured read-only the same day: no endpoint returns a Console org's credit balance (Claude Code's
  own `prepaid/credits` answers only for the token's claude.ai org; the api login keeps only its API key); the
  api login's transcripts priced per call give $4.5321 since 26 Nov, and the Console lags behind them.
  Split the same evening, after an opencode restart killed the lane at 20:46 (exit 143), maintainer verbatim: "API
  balance first (Recommended)". Item 3 is now its own lane and PR (`feat/api-credit-ledger`, worktree
  `opencode-claude-code-plugin-apicredit`, h #g343); the funds lane builds items 1, 2, 4 and 5 without it.
  Item 3 shipped as v0.82.0 (PR [#220](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/220)).
  Items 1, 2, 4 and 5 are PR [#219](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/219),
  rebased onto it on 2026-12-13; maintainer, verbatim: "Rebase, release right after (Recommended)".
  An opencode restart kills every running lane: do not restart while lanes run.

- 2026-12-12: **done** (v0.82.0, PR [#220](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/220), h #g343): `apiCredits`, the sidebar line
  for what an API-key account has left of its plan's monthly API credit (item 3 of the 2026-12-12 funds plan, split
  into its own lane). Maintainer, verbatim: "API balance first (Recommended)", offered as "A new lane builds only the
  API line (transcripts + cycle, as you chose) from master, in its own small PR"; the source, "Transcripts + cycle
  (Recommended)", offered as "exact per call, live, opt-in. Sidebar: 'api · $95.47 of $100 left · resets 12-26'.
  Grant and renewal day are settings, prefilled from your Max plan where it's unambiguous."; the scope, "this should
  not effect other users of the plugin because its open source so we need to be carefull here" and "make it
  something good and generic so it work on for all who use this plugin not just only me". Off unless an account is
  named, display only. Live: `~/.claude-api` gives $95.47 of $100 (24 calls, $4.5321, cycle 26 Nov to 26 Dec, both
  settings prefilled from `default`'s Max 5x login), and a scratch opencode 2.5.1 TUI drew
  `api · $95.47 of $100 left · 12-26`. To turn it on: `"apiCredits": { "api": {} }` under the provider's options.

- 2026-12-12: **done** (v0.81.5, PR [#216](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/216), h #g341): the resume record names another account after a restart forgot a
  failover override (the 2026-12-12 backlog item from h #g340). Maintainer, verbatim: "Lane: measure, fix if real",
  offered as "A lane reproduces it with a fake CLI first and fixes it only if it is real." Real on both plans,
  measured with a fake CLI keeping real transcripts per config dir: on POSIX the thread was replayed (INFO reason
  `another-claude-binary`); on the Windows plan the restart turn resumed the stale original in alpha's own dir,
  without the turn beta had answered, also with beta's copy deleted and with beta moved to another group. Fixed at
  the lookup: such a record is carried home from its own config dir (longest copy wins) and resumed with
  `--allow-account-switch`; every refusal replays and none resumes the stale copy.

- 2026-12-12: **done** (v0.81.4, PR [#215](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/215), h #g340): Claude Code 2.1.341's rolling-out `claude -p` refusal to continue another
  account's session (the 2026-12-12 backlog item from h #g339). Maintainer, verbatim: "Build it now", offered as
  "A lane passes Claude Code's `--allow-account-switch` on a carried resume (only there), with a test and a docs
  line, so the guard never stops a carry." A plain `--resume` of a transcript the plugin carried from another
  account passes the flag (help-probed: 2.1.332 dies at startup on it, measured), on the switch and on every later
  resume of that copy, a restart included; never fresh, same-account, a replay, a cross-group start or a fork. A
  carried TUI resume gets `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1` filled in instead (the flag is print-only).

- 2026-12-12: **done** (v0.81.3, PR [#213](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/213), h #g338): plan-mode text in a non-plan turn (the 2026-12-08 item,
  director session `ses_dd165646bffeY7Oy4yBUm32iwr`). Maintainer, verbatim: "Investigate and fix now
  (Recommended)". The session started on the Plan agent; opencode 2 sends that initial instruction state as the
  system prompt until the next compaction and withdrew Plan mode with one `<system-update>` message on 1 Dec, and
  every fresh `claude` after that got a bounded replay that dropped the update and kept the system prompt. The
  replay now keeps opencode's instruction updates from the part it drops. The Uitvaart memory
  `plan-mode-text-check-agent` can go once the fix is released and that opencode window relaunched.

- 2026-12-12: **done** (docs only, PR [#214](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/214), h #g339): Claude Code 2.1.339 to 2.1.346 read for plugin impact (there is no
  2.1.338, 2.1.342, 2.1.343 or 2.1.344). Maintainer, verbatim: "Read now (Recommended)", offered as "One lane,
  read-only, same method as today's read; a docs PR for you to approve, or a fix if something broke." Nothing
  broke: every flag, variable, settings key, stream field, control request, error kind, model id and price the
  plugin uses holds on 2.1.346, and its argv starts clean. 2.1.341's account-switch refusal (rolling out) did not
  fire for the carry on the two real logins; the precaution is in the Backlog. 2.1.345's cryptanalysis switch is
  the refusal fallback the plugin already turns off. The interactive checks went onto the live-run item. When
  merged: `upkeep-report.py --mark-read claude-code 2.1.346` (Backlog).

- 2026-12-11: **done** (PR [#212](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/212), docs only, h #g337): Claude Code 2.1.333 to 2.1.337 read
  and opencode 2.5.1 verified (2.4.5 read). Maintainer, verbatim: "Read both now (Recommended)", then "Merge it
  (Recommended)". Nothing broke. Claude Code here was updated to 2.1.346 the same day ("Update to newest
  (2.1.346)"), the weekly report marked read through 2.1.337 and opencode 2.5.1, and the 400K compaction change
  got its docs line in `docs/guides/compaction-and-thinking.md` ("Docs line now, rest later (Recommended)").

- 2026-12-11: **done** (v0.81.2, PR [#211](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/211), h #g336): issue [#206](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/issues/206), a `limit` on a built-in model id was
  ignored. Maintainer, verbatim: "Honor the user's limit (Recommended)", offered as "A user `limit` beats the
  built-in and the CLI catalog's window, on both majors, with tests and a docs line", and `limit` only (no
  `cost`, no `name`). Before: opencode 1.19.4 dropped it on every built-in id; opencode 2.5.1 merged it itself for
  `claude-code` but not onto the `claude-code-<account>` providers. After: both majors, every account provider,
  a partial limit keeps the other fields, an invalid value is dropped with one WARN, and the doctor lists what
  was applied. Two pre-existing quirks found on the way are in the Backlog.
- 2026-12-11: **done** (v0.81.1, PRs [#208](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/208) and [#210](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/210) by @army113, h #g334, h #g335):
  the fork sweep. Maintainer, verbatim: "time for sweep again", then "Merge both, release v0.81.1
  (Recommended)". 34 forks: @army113's two new branches were these PRs, @acastro2's LICENSE commit is master's
  own text, @Research-Warrant has nothing new. The upkeep report's fork check had crashed on a fork's `HEAD`
  ref (toolbox `b0c620e`).

- 2026-11-30: **done** (v0.81.0, PR [#205](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/205), h #g333): the two questions h #g328 left. Maintainer, verbatim:
  "yes do them most recommended with the most awesome and very very good UX/TUI developer experiance i
  think", then "Merge and release v0.81.0 (Recommended)". A click on `▾ +N more` unfolds the row in place and
  `▴ show less` folds it (past twenty lines the list ends on `▸ +N more · open session`); opencode 2.4.3's
  session tabs were measured with `tabs.mode` `auto`, `on` and `off` and need nothing (a tab is keyed by its
  root session, a subagent opens inside it, and 2.4.3 draws the sidebar only on a root). Left open: a row
  forgetting its expansion when it finishes is unit-tested only, and opencode 2.2.6 to 2.3's sidebar on
  subagent sessions was not read.
- 2026-11-30: **done** (v0.80.1, PR [#204](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/204), h #g332): opencode 2.4.3 and 1.19.6 checked. Maintainer, verbatim:
  "Check now (Recommended)". 1.19.6's plugin API is identical to 1.19.5's; 2.4.3 read as source by tag (Aikido
  blocks the fresh tarballs) and in the binary. One break, fixed: from 2.4.3 an agent file's `name:` is the agent's
  id, and the plugin keyed agents by file name only, so such an agent's `forceModel` and other keys were ignored
  (measured live, then fixed and measured again). Live on 2.4.3 with Claude Code 2.1.332: text, proxied `shell` with
  a CLI-native `read`, reuse, a subagent dispatch and its `<background-result>` report, the sidebar. Follow-ups in
  the Backlog: the image-history bound reading as `rewound`, Code Mode `llm()`/`agent()` generate requests, nested
  agent folders. After the merge: `upkeep-report.py --mark-read opencode2 2.4.3 --mark-read opencode1 1.19.6`
  (toolbox).

- 2026-11-30: **done** (toolbox `5d59fd4`, no plugin release): the weekly upkeep report. Maintainer, verbatim:
  "Weekly upkeep report (Recommended)". `projects/opencode-claude-code-plugin/upkeep-report.py`, LaunchAgent
  `com.khalil.occ-upkeep` (Mondays 09:00), note `Upkeep report.md` in the vault's plugin folder; run under
  launchd with its notification, and a fallback for a note macOS will not let a background job replace.
  Claude Code was then updated here to 2.1.332 after the read in
  [#203](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/203) (maintainer: "Update now
  (Recommended)"), and the report marked it read.

- 2026-11-30: **done** (docs only, PR [#203](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/203), h #g331): Claude Code 2.1.323 to 2.1.332 read for plugin impact. Maintainer, verbatim: "Read Claude Code 2.1.323-2.1.332". Every CHANGELOG line of the ten releases, and the 2.1.332 binary beside 2.1.322's: every flag, variable, settings key, stream field and control request the plugin uses is unchanged, the model ids and pricing table are identical, two fixes are in its favour (MCP tools with a root `anyOf` reach Claude again with feature flags off; long hooks send a heartbeat that keeps the watchdog fed), and updating to 2.1.332 is safe. Follow-ups in the Backlog: Code Mode, `isSynthetic` on forwarded messages, a read deny holding a comma, `task_list_statuses`, a live interactive run.
- 2026-11-29: **done** (v0.80.0, PR [#202](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/202), h #g330): the cache keepalive. Maintainer, verbatim: "Cache keepalive (Recommended)". New option `cacheKeepalive` (off by default): a `side_question` on an idle conversation's live `claude` 54 minutes after its last API call, at most 2 pings per idle stretch, 1-hour caches only, never on a busy process or after the cache expired; opencode 2's own warming pings count toward the cap. Measured: a ping renews a 1-hour cache at about a warm turn's cost (5% of a rebuild); live on opencode 2.4.2 the plugin's own timer pinged twice and stopped, and the next turn kept its session and cache.
- 2026-11-28: **done** (v0.79.1, PR [#201](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/201), h #g329): the sidebar's hover highlight shows on opencode 2. Maintainer, verbatim: "fix it now". A clickable row or nested line lights up at `background.raised.high` (rgb(32,32,32) on the default theme) instead of the panel's own `raised.base` (rgb(20,20,20)); measured live on 2.4.2 under SGR motion events, and the highlight clears when the pointer leaves.
- 2026-11-28: **done** (v0.79.0, PR [#200](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/200), h #g328): a click on a nested sidebar line shows what that work is doing. Maintainer, verbatim: "clicking a subagent shows us what it does but clicking those beneath it does not show us what they are doing can we make it so?" Measured on opencode 2.4.2 first: a nested subagent line already opened its session; every shell line did nothing. A running shell (top-level row or nested line, any depth) now opens opencode's own shell output view inside the session that started it, through that session's composer Shell tab (`keymap.dispatch`), with the tab's remembered selection walked to the top first because stepping from it opened the wrong shell live; an ended nested shell opens its subagent's session; `+N more` opens nothing. Live on 2.4.2 with real SGR clicks in a scratch TUI.

- 2026-11-25: **done** (v0.78.0, PR [#199](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/199), h #g327): background work under a subagent in the sidebar, on opencode 2.4. Reported from the AL WASIYYAH pane: a `director` subagent's row vanished once it went idle while its background shells (renders, captures, TTS) ran. The sidebar reads opencode 2.4's `<background-result kind="subagent">` report (and every older form), keeps a subagent's row running while its own background shells or subagents run, lists that work under the row as a tree (at most three lines, then `+N more`; a finished line for a minute; a finished row folds back to one row), and on opencode 2.4.0+ tells Claude to expect the new tag. The 2.4.0 compatibility sweep is in AGENTS.md. Live on opencode 2.4.1 with Claude Code 2.1.322: a child's shell under its idle row, and a subagent's own subagent and its shell two levels down.
- 2026-11-24: **done** (v0.77.0, PR [#198](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/198), h #g326): the sidebar's Accounts lines show the weekly window at any level, the weekly window of the model the viewed session last spawned (`7d opus`, `7d sonnet`) on that spawn's account only, and the most pressing other window, with no window twice and indentation given up before a level or reset date is cut. Built by Joe Callea (@jcalleacreative) on their fork (commit `aaf6a33`), taken with authorship kept and without its `Fable 7d` label, which Claude Code 2.1.322 never reports. Live on opencode 2.4.0: the `7d` lines drew from real readings; the model line only from a planted reading, because no account reported a per-model window.
- 2026-11-22: **done** (v0.76.0, PR [#197](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/197), h #g323): the inactivity watchdog says what happened and resends a request the API never answered. A closing fire is no longer reported as a CLI crash: its note and error say no answer came from the API, the reply had finished (the turn then ends as a stop), or it stopped partway. A request that got no answer at all (Claude Code's `requesting` frame with no `message_start` after it) is interrupted and sent once more on the same process, marked by a `▌ **request resent:**` note; a reply that had started is never resent. Measured on Claude Code 2.1.322 against a fake API and live through the plugin with the real CLI.
  Original entry:
  - 2026-11-19: a subagent (ses_e0d42a176ffe..., webapp, reported over WalkyTalky wt_v5vl5nq0c9o7) died twice
    with "The Claude Code CLI closed its output before finishing this turn". Measured: both times Claude Code had
    sent an API request (07:44:46 and 08:47:51 UTC) and got no answer; the 90 s watchdog closed the turn. The
    network was failing (another session logged `Unable to connect to API (EPROTO)` at 07:46:26). Two items:
    1. The watchdog close goes through the crash handler, so the turn also reports a CLI crash that did not
       happen. Word it as what it is (no answer from the API for 90 s) and keep the crash text for real exits.
    2. The dead-stream follow-up of h #g320 (interrupt and resend once on the same process) would have saved
       both; a subagent has nobody to press continue.
- 2026-11-20: **done** (v0.76.1, PR [#196](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/196), h #g324): a start-watchdog respawn late in a long turn re-sent every proxied result of the turn as one user message (35 results, about 181 KB, in a scheduled agent run), and a `UserPromptSubmit` secrets guard blocked it whole. A result now leaves `pendingProxyCompletions` once a main-thread API message that started after its hand-over streams model output (`noteProxyResultsAnswered`); late deltas of the asking message, a sidechain's frames, the CLI's `<synthetic>` reply and a closed channel never count. Not done: the Aikido scan, because no Aikido MCP server was connected in that session.

- 2026-11-19: **done** (v0.75.0, PR [#195](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/195), h #g322): Claude Code's own commands and skills in opencode. Reported by a colleague: `/release` from the Claude Code plugin `appical-core` "does not exist" in opencode. Now the `/` menu lists the CLI's own commands (a free `initialize` probe with hooks off, kept in `claude-commands.json`), short names when unique, never a Claude Code built-in or a name opencode has; a typed short name is sent as the one plugin command it names, and listed commands go out unstamped from the first message. `claudeCommands: false` turns it off. Live on opencode 2.3.2 and 1.19.4 with Claude Code 2.1.322.

- 2026-11-19: **done** (v0.74.0, PR [#194](https://github.com/khalilgharbaoui/opencode-claude-code-plugin/pull/194), h #g321, not yet merged or released): opencode 2.3.0 (not 2.3.2) removed the `subagent` tool's `background` input; every subagent runs in the background. Reported over WalkyTalky by the agent in `webapp#staging` (wt_v0p3bgdhamvh). The sidebar now keeps a 2.3 row spinning until its child reports (and through a `state="running"` report), the model is told every dispatch returns at once (version-gated: no `background`, no "calls block", no "foreground is the default"), `maxBackgroundSubagents` counts every dispatch, `task_status` hands over each round, and a same-day reset drops its word to fit. Live on 2.3.2 through a plan to build switch. The early loss in the report (rows gone before the 10-minute TTL) was not reproduced and is still unexplained; with the fix a running row is never capped.
  Original entry:
  - 2026-11-18: opencode 2.3.2 removed the `subagent` tool's `background` input; every subagent runs in the
    background ("Subagents always run in the background"). Reported over WalkyTalky by the agent in
    `webapp#staging` (wt_v0p3bgdhamvh): two subagents dispatched in plan mode vanished from the sidebar after
    a plan to build switch while still running; result delivery still works.
    1. Sidebar: `partBackground` reads `input.background`, so a 2.3 dispatch reads as a foreground call that
       finished ~20 ms after it started (done row, dropped after FINISHED_TTL_MS). Rows were gone before that
       cutoff in the report; live repro running (subagent ses_e10da335fffe...).
    2. Server half: on 2.3 the proxied `task` description ("Calls block until the subagent finishes"), the
       background notes and hints ("Foreground is still the default") and `task_batch` ("returns every
       result together") are wrong: a dispatch without `background` returned at once on 2.3.2.
- 2026-11-15: **done** (v0.73.7, PR #191, h #g319): after an opencode restart, a fork of the WHOLE conversation starts
  from the parent's saved Claude session (`--resume <id> --fork-session`) instead of replaying it. A
  fork from an earlier message after a restart still replays (no persisted checkpoint uuid).
- 2026-11-15: **done** (v0.73.6, PR #190, h #g318): the wire-inactivity watchdog defaults to 90 s instead of 60, because 7
  of 51 `stream timeout` closes on this machine came 0 to 2 s before Claude Code announced a retry after
  a stalled connection. The reason was wrong (h #g320): most closes were the Mac asleep, fixed by v0.73.4; 90 s saves one
  measured close and is kept.
- 2026-11-15: **done**, by the maintainer's own config: `AGENT_GUARD_PROMPT_GUARD_MODE=warn` set
  globally, so agent-guard warns instead of blocking a prompt with secret-like values. The stuck
  session `ses_e324dbf7bffeRHQIz10AIxm7dT` recovered: its 03:28:31Z replay (208,149 characters, the
  oldest messages dropped by the replay bound) went through unblocked and Fable 5.2 answered on a new
  Claude session. The plugin still never sets the variable itself (h #g314).
- 2026-11-15: **done** (v0.73.5, PR #189, h #g317): a session opencode moves to another working
  directory continues its Claude session there (transcript copied into the new directory's project
  folder, `--resume`) instead of replaying the thread, and a step answering the call that moved it
  finishes on the old directory's child. The 2026-11-14 location-switch empty turn was this replay,
  refused by agent-guard by size. Live on opencode 2.2.6.
- 2026-11-15: **done** (v0.73.4, PR #188, h #g314, h #g315, h #g316): a message a `UserPromptSubmit`
  hook ends fails the turn under a `▌ **prompt blocked:**` note on both transports (the interactive
  one ends the turn on the TUI's record and clears the text handed back to its input box), and a
  blocked replay drops its empty session; a switch made after a usage limit carries the conversation;
  the watchdogs no longer fire on time spent asleep, wait out an announced retry, and a closing fire
  interrupts the CLI. Left alone on purpose: a proxied call queued with no stream attached.
- 2026-11-14: **done** (v0.73.3, PR #187, h #g312, h #g313): dispatch form answers no longer read as
  dismissed under opencode-dcp's compact references (account-switch form and plan approval too), typed
  answers accept picker names like `fable 5.2 max`, and an edited agent file applies on the next turn.
- 2026-11-13: **done** (h #g311): hiding opencode's built-in Claude Agent provider is documented as
  opencode's own config (`disabled_providers` plus an `integration.connect` deny), measured on 2.2.6;
  no plugin option. The maintainer's own config has both rules (backup
  `~/.config/opencode/opencode.json.bak-2026-11-13`).
- 2026-11-12: **done** (v0.73.1, PR #185, h #g309): a subagent dispatched again after it reported keeps its
  sidebar row; on opencode 1.x a foreground resume is matched by the id its input names. The maintainer chose
  the release and the `dist` rebuild on 2026-11-12; the TUI restart that shows it is theirs.
- 2026-11-11: **done** (v0.73.0, PR #184, h #g308): on opencode 2 the proxied `bash` tool offers
  `background: true`; the `<shell>` completion message starts a turn the plugin serves on the same process.
  opencode 1.x unchanged. `workdir` stays its own backlog item.
- 2026-11-11: **done** (lane `shell-background`, PR #184, h #g308, unreleased): the backlog entry of 2026-11-10
  ("the proxied `bash` tool offers the model no `background` flag"). On opencode 2 the proxied `bash` def
  offers `background: true`, on by default with no option; opencode 1.x's def is unchanged. Measured live
  on 2.2.6 with Haiku 5.5: the call returns at once, the `<shell ...>` message arrives on its own and opencode
  starts a turn on it, no system hint needed.
- 2026-11-11: **done** (v0.72.0, PR #183, h #g307): background shells (ctrl+b-moved calls and
  `!commands`) listed in the sidebar's Subagents section on opencode 2.2.6+, with their exit code; a
  foreground model shell call never gets a row.
- 2026-11-10: **done** (v0.71.0, PR #179 to #182, h #g302 to h #g306): fork from here off the
  saved checkpoint, AGENTS.md no longer loaded twice, `claude-sonnet-4-5` retired before 2026-11-30, the
  interactive transport's idle-compaction note, and the MCP-foreground check (no change needed).
- 2026-11-10: **done** (lane `small-two`, h #g306, unreleased): `CLAUDE_CODE_DISABLE_MCP_TASK_BACKGROUND` read and
  measured on Claude Code 2.1.322, and not set: it covers MCP-task servers only, the proxy is never one, and
  the interactive transport's `CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0` already stops the CLI asking any server
  for a task. A plain queued message no longer moves a call on 2.1.322 (both arms answered in the same turn).
- 2026-11-10: **done** (lane `small-two`, h #g302, unreleased): `claude-sonnet-4-5` retired before
  2026-11-30. No longer registered; a config that still names it (`forceModel`, `defaultSubagentModel`,
  `fallbackModels`, `compactionModel`, `titleModel`, a user model entry) runs `claude-sonnet-5-5` with one
  WARN naming the replacement and both prices. Measured: Claude Code 2.1.322 remaps only retired Opus 4.0
  and 4.1 ids; any other retired id is a 404 `model_not_found`.
- 2026-11-10: **done** (v0.70.0, PR #175 to #178, h #g298 to h #g301): Research pass 3's fixes: session
  warming kept out of the conversation, the login-expiry warning, the refusal and non-streaming fallbacks, the
  Sonnet 5.5 cache-read price and `claude-opus-4-8-fast` retired before 2026-11-30.
- 2026-11-10: **done** (v0.69.0, h #g297): the 2026-11-09 fork, PR and issue sweep. PR #168, #171,
  #172, #173 and the follow-up #174 merged; #167 answered and closed, #169 and #170 closed by their PRs.
- 2026-11-04: **done** (v0.68.2, PR #166, h #g292): a step that answers the session's own parked proxy
  calls no longer reads as a missed conversation. Every step after a proxied tool call had logged a
  false `replaying the messages this claude session missed` catch-up (76 in two and a quarter hours
  across four sessions) and built a block it then discarded; nothing wrong reached Claude.
- 2026-11-04: **done** (v0.68.1, PR #164, h #g290, lane `flakes3`, tests only): the suspected load flakes, each reproduced
  with 40 copies under load first. `cli-model-probe` (40 of 40 to 0 of 80), `session-fork` (34 of 40 to
  0 of 80), `subagent-dispatch-stream`'s argv comparison (16 of 40 to 0 of 80; `subagent-dispatch` itself
  0 of 40), `account-failover`'s two cancel tests (35 of 40 on master, to 0 of 40) and `claude-login`
  (35 of 40 to 0 of 80): cold probes inside the measured window, `env` shebangs and clock-bound waits.
  `plugin-copies`' missing resume record did not reproduce (0 of 80), closed by h #g283's isolation.
- 2026-11-04: **done** (v0.68.1, PR #165, h #g291): the interactive transport answers Claude Code 2.1.314's "Resume this
  conversation?" dialog with Resume, read off the drawn rows, and never "Start a new conversation"; a
  dialog it cannot answer that way fails the start. What draws it was read out of the binary; four live
  probes on this Max 5x account could not get the CLI to draw it, so the fake-TUI tests carry the
  component's literal text and the live check is a resumed 3-hour-old conversation keeping its context.
- 2026-11-04: **done** (v0.68.0, PR #163, h #g289): one reply's proxied webfetch calls run in one
  opencode step (`parallelWebfetch`, default on): three 1-second fetches went from 4 steps and 5.1 to 5.8 s
  to 2 steps and 2.2 to 2.4 s; hooks, deny rules and opencode's prompts unchanged. Released together
  with PR #160 and PR #162 as Khalil's 2026-11-04 plan said.
- 2026-11-04: **done** (v0.68.0, PR #162, h #g287, lane `compat-2-2`): the compatibility sweep, opencode 2.2.5 and
  1.19.5 against Claude Code 2.1.314. APIs additive; headless and interactive lists live on both majors;
  `INTERACTIVE_MEASURED_CLI` 2.1.314 with fixtures; the built-in Claude Agent provider coexists. Fixed the
  plan dialog for an `ExitPlanMode` call with no plan (never recognised, turn interrupted) and the 5-hour
  limit's 2.1.312 name; documented that opencode 2 refuses `provider.claude-code.options.transport`.
- 2026-11-04: **done** (v0.68.0, PR #160, h #g286): the flakes2 lane. `test/proxy-task.test.ts`
  failed 40 of 40 runs under h #g283's load and 0 of 80 after (fake CLI `result` timers, two tests acting
  inside the provider's fixed windows, and a `/usr/bin/env` exec costing seconds per cold start on this Mac).
  The Windows `turn-progress-store` failure was a product bug in all four TUI store readers: `ino` read as a
  number loses its low bits above 2^53 on NTFS, so a same-size write in the same tick read as the old file
  (225 of 1,000 write pairs missed on `windows-latest`, 0 with a bigint stat). Follow-up, approved 2026-11-03:
  `test/account-failover.test.ts`'s stop test (40 of 40 to 0 of 40) and `test/effort-sessions.test.ts`'s
  mid-turn tests (40 of 40 full-file runs to 0 of 40).
- 2026-11-02: **done** (v0.67.1, PR #158, h #g285): the fork sweep. 29 forks, one new (@army113), whose PR #158 is
  merged: `createClaudeCode` now passes `accountInProcess` on to the model, so `accounts` on Windows uses each
  account's own login instead of the default one.
- 2026-11-02: **done** (v0.67.0, PR #159, h #g284): `/compact` can run on a fork of the conversation's
  own Claude session (`forkCompaction`, opt-in): a 136k-token Haiku 5.5 thread compacted for $0.013 against
  $0.122 and kept 10/10 planted facts against 4/10; about even on Opus.
- 2026-11-02: **done** (v0.66.0, PR #157, PR #156, h #g282, h #g283): after an opencode undo or edit the
  Claude session is forked at the last shared turn instead of replayed (`forkOnRewind`, default on, 6.9 to
  9.7 times cheaper in the measurements); test runs isolated from the live data and four load flakes fixed.
- 2026-11-01: **done** (v0.65.1, PR #155, h #g281): the operator's own Claude Code commands run as typed
  from the first message in a folder, decided by the definition file on the CLI's own walk (a plugin's
  `/plugin:cmd` still from the second); a failed API result, such as a 529 after the CLI's own retries,
  finishes as an error with its sentence shown once; the comparison no longer presents `/btw` or naming a
  subagent's model as unique to the plugin.
- 2026-10-31: **done** (v0.65.0, PR #150 to PR #154, h #g276 to h #g280): the model catalog read from the
  Claude CLI for free; `bash`, `edit` and `write` always loaded and messages delivered as written; opencode
  2's `/connect` login check and no turn retries; a model or effort change applied to the live `claude`;
  the operator's own commands run as typed under `verbatimPrompts`.
- 2026-10-31: **done** (v0.64.1, PR #147, PR #148, PR #149, h #g274, h #g275): the first model or effort
  switch after an opencode restart, and a prompt-cache TTL or CLI-cap change after one, carry the Claude
  session instead of replaying the thread; the install docs corrected for opencode 2; the comparison
  stops calling the plugin sanctioned and covers opencode's built-in Claude Agent provider.
- 2026-10-31: **done** (v0.64.0, PR #146, h #g273): the subagent dispatch form offers Opus `xhigh` as its own
  combo, between `high` and `max`, on every screen. Asked for while recording the launch walkthrough.
- 2026-10-28: **done** (v0.63.3, PR #145, h #g272): unavailable MCP servers warn as one line per status,
  and a claude.ai connector the account never connected goes to INFO and the doctor instead of a toast.
- 2026-10-26: **done** (v0.63.2, PR #144, h #g271): a model, effort, TTL or cap change mid-turn waits for the
  turn. It finishes on the busy child under its original settings and the change applies from the next idle
  turn; `resumeAcrossModelChanges: false` now also stops the effort/TTL/cap carry, as documented.
- 2026-10-26: **done** (v0.63.1, PR #143, h #g270, issue #140): a cache TTL or CLI cap change no longer
  leaves the old `claude` running beside the new one. Keys that differ only in spawn settings are one
  conversation: the old child is ended and its Claude session carried over, refused while it is mid-turn.
- 2026-10-25: **done** (v0.63.0, PR #142, h #g269): a rebuilt plugin applies without restarting opencode 2.
  The newest copy takes over at the first quiet turn, each conversation resuming its Claude session there;
  a session with work in flight finishes on its own copy first. Takes one restart to start.
- 2026-10-25: **done** (v0.62.1, PR #141, h #g268): stops keep working after opencode 2 reloads the plugin.
  opencode 2 re-imports a rebuilt plugin but keeps serving turns from the first copy, which lost its event
  subscription, so a stop at a parked call after any rebuild released nothing. One relay per process now.
- 2026-10-25: **done** (v0.62.0, PR #139, h #g266): the sidebar shows what is left of each account's 5-hour
  window, live (`5h 28% left · resets 18:00`), from the CLI's `unifiedWindows`, with a second line for a
  weekly window that is refused or nearly spent; the 7-day window now has readings and notes of its own.
- 2026-10-25: **done** (docs only, h #g267): interrupts measured on **opencode 2.1.4**. No plugin defect:
  every stop path reaches the plugin, and the TUI's Esc Esc (`interrupt?resume=true`) restarts at once on
  a queued prompt, which reads as "the interrupt did nothing".
- 2026-10-24: **done** (v0.61.2, PR #137, h #g265): the skill-clash and V2 Code Mode WARNs fire once
  per process instead of on every spawn (614 and 307 lines, hourly toasts, over two days on opencode 2.1.3).
  The two-day trial's verdict: opencode 2.1.3 is fit to be the daily driver. The maintainer's herdr skill
  copies were synced the same turn, so the clash itself is gone.
- 2026-10-23: **done** (docs only, h #g264): compatibility check of the plugin against **opencode 2.1.3**,
  which the maintainer's opencode 2 now runs. `@opencode/plugin` publishes no 2.1.3 (the 2.1 line stops at
  2.1.2), so the declarations were diffed 2.0.31 -> 2.1.2 by `curl`'d tarball and every verdict re-checked
  against the 2.1.3 binary with `rg -a`. Additive for everything a plugin is handed: the `SessionDomain`
  `Pick` gained `list` (and `session.active` is still absent), `SessionCompactionResult.providerState`
  became `native` (which the plugin never reads), the whole `dist/tui` tree is byte-identical, and the
  `session.*` event set only gained `session.archived` / `session.unarchived`. `src/` needed no change.
  Live on 2.1.3: a text turn, a proxied `shell` plus a CLI-native `read`, process reuse, and a
  subdirectory cwd measured both over HTTP and in a live serve turn. The one thing that moved a standing
  verdict is `list`, which reopens the premise of h #g221's declined `session_list` but not its verdict;
  nothing was built. Not measured: the interactive transport, the forms, the MCP bridge with a real
  server, background subagents, `/btw` and the doctor.
- 2026-10-23: **done** (v0.61.1, PR #134, h #g262): "conversation rewound" fired 276 times in a week on
  opencode 1 (28 sessions) and never on opencode 2. Cause: opencode-dcp's context-limit reminder, added to a
  user message after it was first sent, changed that message's digest, so the turn read as an undo, ended a
  healthy Claude session and replayed the thread. The digest leaves dcp's blocks out (version 3, older
  records compared as before); real undos, edits and regenerations still trigger it. Released with PR #132,
  #133 and #135 after "do all that is recommeded and deliver the good work"; CI on the merged #133 was red
  from a lifecycle-test race, fixed in PR #135.
- 2026-10-22: **done** (v0.61.1, PR #132, h #g261): the fork sweep, and the one thing it found worth taking. 28 forks
  fetched (one new, @taylormitchell); only @bangnh1, @broskees and @taylormitchell have pushed since
  2026-10-08, and all three are resolved in the history entry. @bangnh1's `c614345` solved issue #114
  independently and checked the `accountGroups` group on EVERY catch-up, where this plugin checked it
  only on the fresh-start turn. That was a real leak, confirmed verbatim both ways by a fake CLI
  driving real turns across two accounts: the `<missed_conversation>` catch-up and a `rewound`
  thread's `<conversation_history>` replay each carried the other group's exchange back to the first
  account. One lazy lookup now serves all three paths; the module itself is superseded by `323b20e`,
  so nothing was cherry-picked and @bangnh1 is credited for the idea.
- 2026-10-22: **done** (v0.61.1, PR #133, h #g263): three `test/skill-bridge.test.ts` specs failed on the maintainer's Mac
  (31 pass / 3 fail) and passed in CI. Not a product bug: `withFixture` repoints HOME at its scratch tree,
  which moves `skillRoots`' home-dir guard off the real home, and opencode's sandbox sets `TMPDIR` inside
  that home, so the walk-up read `~/.claude/skills` and `~/.agents/skills` as ordinary project ancestors.
  The fixture now picks a scratch root with no skill root above it and asserts, per fixture, that every
  root discovery sees is inside it. 34/34 on this Mac, `src/` unchanged.
- 2026-10-20: **done** (v0.61.0, PR #131, h #g260): the todo-tools decision, after "2 do the
  recommended" and "update skill and docs as well". New provider option `enableTodoTools` (off by
  default) sets `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` on every turn spawn, both transports, never compaction,
  and never over a value already in opencode's environment. Doctor row, options table, the subagents
  page, symptoms, sidebar guide and skill updated.
- 2026-10-20: **done** (v0.61.0, PR #130, h #g259): the two backlog checks, after "2 do". The
  todo tools are gated by MODEL in Claude Code (2.1.280 to 2.1.293; 2.1.300 is not on this machine): off for
  Opus 4.8 and every 5.x model, back with `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, measured off `init` and live
  through opencode 1.19.3; documented, code unchanged. dcp's `compact` form measured on opencode 2.0.31: an
  undo renumbers it across a restart (`@4@` to `@3@`), v0.60.1 replayed and this build resumed.
- 2026-10-19: **done** (v0.60.2, PR #129, h #g258): `resumeAfterRestart` refused as
  `conversation-changed`, recorded 2026-10-17. Reproduced live on opencode 1.19.3 + dcp 3.2.0 with a fake
  `claude`: an undo makes dcp renumber every later message after a restart (`m0004` became `m0003`), and its tag
  was hashed as text. The digest leaves dcp's references out, versioned so records from before still resume.
  The A/B: master started the undone conversation over, the fix resumed it.
- 2026-10-19: **done** (v0.60.2, PR #128, h #g257): the `turnStats` cost and PR #115's five
  leftovers, after "do the recommended for the rest". The footer prints the turn's delta (a resumed session's
  first footer leaves the cost out); a limited `doGenerate` turn errors in every mode; a stream cancel stops
  the turn in every mode; after a chain of overrides the form, the notes and the remembered limit name the
  account that ran and never offer it; the form's switch note says carried or replayed. Not live: needs a
  second limited login.
- 2026-10-19: **done** (v0.60.2, PR #127, h #g256): the start-watchdog fix, after "defer the til
  message do the recommended for the rest". Measured first on 2.1.293: `system`/`init` waits for every MCP
  server to connect or hit `MCP_TIMEOUT`. A child that has not written `init` now gets at least its
  `MCP_TIMEOUT` plus 30 s (150 s by default) before the first fire, then the configured 90 s from `init`.
- 2026-10-19: **done** (h #g246): the reset notation, parked on 2026-10-18 with "not sure". Shown both
  side by side, the maintainer chose "Keep year first": a reset on another day stays `2026-10-21 14:00`
  (narrowest `10-21 14:00`), not `21/10/2026 14:00`, in the sidebar and every note. No code change.
- 2026-10-19: **done** (v0.60.1, PR #126, h #g255): the guessed-provider decision. Asked what the
  plugin should do after Haiku 4.5 guessed `anthropic/claude-sonnet-5-5` for a subagent model, the
  maintainer chose "Complete bare ids" and "Release v0.60.1" for it with the docs and skill change. A bare
  registered id is now completed to the conversation's own provider and account before the account guard;
  a full reference, a foreign `@` marker and an unknown id reach opencode as written. Live on opencode
  2.0.31: Haiku's two requests ran on the first call (two and four calls before).
- 2026-10-19: **done** (h #g254): "document this also and make sure the skill is aware", after v0.60.0.
  The subagents page now says how to name the model (a table of the three reference shapes, two
  example prompts, how to check it took), the symptoms page and the skill's Troubleshooting carry
  four rows, the sidebar and tool-proxy guides point at it, and the skill's paragraph became its own
  recipe. The "Sonnet in words" claim was measured first: Opus 5.5 got the reference right, Haiku
  4.5 guessed. Docs pushed to master as `28a0c56`; the skill change shipped to npm in v0.60.1.
- 2026-10-19: **done** (v0.60.0, PR #125, h #g254): PR #123 from @taylormitchell, after "this PR
  ... whatsup with it? also why is there a workflow warning?". The maintainer chose "Approve its CI runs, 1 and
  assimilate it and improve on it and credit the user and close it" and "Fix it now" for the warning. Done: the
  PR's two CI runs approved (both green); the Docs workflow moved to Node 24 actions (`c473741`, deployed, no
  warning left); Taylor's commit cherry-picked with authorship kept; on top, the `accountGroups` guard on a
  per-call model, an explicit model and variant beating `forceModel` / `defaultSubagentModel` /
  `reasoningEffort` in the child, the dispatch form leaving named tasks out, the V1 gate read off the live
  schema; docs, SKILL.md, credits; measured live on opencode 2.0.31 against v0.59.0. #123 closed with a credit
  comment.
- 2026-10-18: **done** (v0.59.0, PR #124, h #g253): opencode 1/2 parity, after "are all functionalities now for
  opencode v1 and v2 on par?". The answer was not quite: five differences on opencode 2 (`/btw` after the turn, no
  todo panel, `bridgeMcpOauthTokens` finds nothing, the proxy deadline guard never keeps a call, warnings never
  reach the screen), the last three undocumented, plus no tool row for Claude's `EnterPlanMode`, `ExitPlanMode` and
  `NotebookEdit`. The maintainer picked all three follow-ups:
  1. "Busy/idle from V2 events": measured on 2.0.31 and 2.0.22, the stream carries `session.execution.*` (never
     `session.status`). The deadline guard, `/btw` inside the running turn, and a stop releasing its parked proxied
     calls (a sixth gap the probe found) now work on opencode 2.
  2. "Warnings on V2 screen": the plugin's RPC channel to its sidebar half; the toast rendered live on 2.0.31.
  3. "Document the gaps": `docs/opencode-2.md`, the `/btw`, logging and background-subagent pages, SKILL.md,
     AGENTS.md and V2.md. What stays different (todo panel, MCP token read, the three tool rows) is opencode 2's API.
  Also fixed on the way: an empty "between turns" block the replay wrote over frames with no reply text. Probe
  trap recorded: the V2 TUI without `--standalone` starts the background service (stopped; no login item).

- 2026-10-17: **done** (v0.57.0): the sidebar's `Progress` line and per-subagent spend (branch `progress-line`, PR #121,
  history g246, g247, g248).
  Asked as "a visual line that represents a status bar/loading bar with an estimation of how much percent the
  task is completed". Maintainer chose, in order: an honest measured line over an estimated percentage
  ("Honest line, sidebar first"), the `▰▱` glyphs over box drawing ("this is nicer: ▰▱ i want this instead"),
  no dependency for the live rig ("if we can get away with not having dependencies its better"), and the
  spend on the model line ("1 is ok just make sure we use plenty of colors and highlights and low lights to
  emphisis and distinguish the elements"). Code, tests, docs and the AGENTS.md rules are written, and the live
  rig passed on 1.19.0 and 2.0.31 (the `▰▱` glyphs one cell each, the todo fraction on 1.x, the pulse on 2.x, the
  linger, the spend on the model line, zero plugin warnings; screens in history g246). The maintainer's own-pane
  review the same evening asked for two spaces after the bar (first "a ·", then "needs to be" two spaces; asked,
  picked the spaces), a `·` before the spend, and a reset time that fits: built as `· $0.42` with the two sub-lines
  one cell in, and `2026-10-18 01:20` with the word and the year dropped in that order, the same way on every
  line; re-run on the rig, both majors. Then, with three background children running under it, "Progress should
  probably say Main Progress ?": the heading is `Main Progress` now, since right above `Subagents` a bare
  `Progress` read as theirs. Then, with the three running, the pulse was called meaningless ("it goes on and on..
  not showing a begining or an end") and an estimate asked for: the bar is now the turn's elapsed over the total
  this agent and model's own recorded turns predict (`1m02s/~2m30s`, `turn-history.json`, h #g247), no bar until
  three turns are on record, the pulse gone. The maintainer's pane shows it after a restart. Then "good now lets
  keep this and go forward with it as is" with "just 2 things before that": every configured account listed in
  `Accounts` from the first draw (its plan tier and `no reading yet` until its first turn reports, h #g248), and
  the reset time in its own colour apart from the level. **Done**: PR #121 merged as `a7f3fb5` and released as
  **v0.57.0** on 2026-10-17 (the Publish step's own tail `+ @khalilgharbaoui/opencode-claude-code-plugin@0.57.0`,
  shasum `ada756b1…` matching the registry's version document). The maintainer's call on the estimate was "lets
  keep this and go forward with it as is later go back and learn from how it behaved and improve then
  contribute": the revisit is in the Future Features note, to be read off real `turn-history.json` samples and
  the pane's bars, not re-derived. First observations, from a three-child haiku `task_batch` after the restart
  (2026-10-18, `explore/claude-haiku-5-5` at low effort on `appical`): one child called Claude's native `Bash`
  instead of the proxied one and was refused (`Bash is disabled for this session`), opencode reported
  `Subagent failed`, and that child STILL wrote a 6 s sample beside the two real ones (25.0 s, 26.5 s), because
  the CLI's own `result` was a success. So a child that failed on opencode's side skews its key's estimate low;
  candidate for the revisit: skip the sample when the turn's last tool result is an error, or weight it down.
  Second observation (2026-10-18, 01:30): the maintainer's own `Main Progress` bar did not draw after the restart
  because `build/claude-fable-5-1` stayed at two samples: the two main-session turns since wrote none. Read off
  the stores: those turns ran as the `plan` agent on `appical` at `xhigh` (a resume record exists for that key),
  the agent switch is why each turn here replays (h #g239, by design), and no `plan/claude-fable-5-1` key was
  written either. The `go` turn followed an interrupted turn that ended on CLI-native tool calls, so its prompt
  ended `tool`, `user` and `startsTurn` read it as a continuation (never marked); whether a plan turn's prompt
  shape also defeats `startsTurn` is unverified, no plugin log file is in this machine's state dir. Candidate:
  `startsTurn` should treat a trailing `tool` message that matches no pending proxy call as a turn start. A second
  haiku batch, run once the key had three samples, drew the bar on every row (20.7 s, 23.9 s, 48.2 s against a
  ~25 s estimate, the third over in the warning colour). Then (2026-10-18) "that worked", "5h ok needs to be green"
  (an under-threshold level now takes the success colour at full strength, shipped as v0.57.1), "tag the release also
  on github next time" (now a rule in AGENTS.md, h #g249) and "i think thats it for this
  feature right?": yes; what stays open is the estimate revisit in the Future Features note and the `startsTurn`
  candidate above. Then (2026-10-18) "1,2,3,4 yes if needed? 5 not sure": v0.57.0 got its GitHub Release
  backfilled, the merged `progress-line` branch was deleted locally and on origin, `/tmp/pl-rig` was removed,
  the `tui.json` plugin line stays (on 1.x it is the only thing that loads the TUI half), and the reset
  notation is under Deferred decisions. Then "all releases ok?" (2026-10-18): yes. Both v0.57.x are on npm
  (version documents with the published shasums, the `dist-tags` endpoint `latest: 0.57.1`; the package document
  from this Mac stops at 0.54.2, Aikido's filter), CI and Publish green on both tags, a GitHub Release on both.
  Two corrections from the check: v0.57.1 re-marked `--latest` (the backfilled v0.57.0 had taken the badge) and
  its notes lost a false sentence, because `gh release list` showed a Release for every tag back to v0.4.14 and
  v0.57.0 was the lone omission, not "the first since v0.9.2" as this entry, AGENTS.md and h #g249 first said.
  Then (2026-10-18) a Google AI overview of latency prediction, "is this usefull to us in any way?", then "keep
  what usefull and add it to 0.57.2": the two useful pieces shipped as v0.57.2 (h #g250), effort as the measured
  ratio between two efforts' typical durations (scaling the other effort's samples once two turns at each are on
  record) and the turn's tool-call count as a second survival condition beside the elapsed. The formula itself
  (one API call's prefill plus generation) was declined: the clock here is mostly tool time, and the output
  tokens it needs are the unknown. Still open: the estimate revisit after a week of real samples, and the
  `startsTurn` candidate above.
  Then (2026-10-18) "how accurate is this ? or does it rely on historic data always?", "what else can we do to
  improve this calculation?", "what if we do all these and also a predictive mathematical equasion that is genious
  level into the mix?", "All three in 1 PR 1 release 0.58.0 ?", "maybe we keep this in 0.58.0 and use that for a
  while", "go": every candidate went into one PR for the v0.58.0 release (h #g251). The record gained `failed`,
  `out` and a session tag, and a turn after an interrupt is now marked (the `startsTurn` candidate above, closed).
  The estimate is a calibrated log-normal (`src/turn-model.ts`) with shrinkage, recency and a session level, the
  bar draws its band, a live `turn-progress.json` carries the output a turn has generated, a parked parent is
  floored by its foreground children, and `/claude-code-doctor` has a Progress estimate section. **The estimate is
  frozen for observation**: after a week, read the doctor's section first. Known from day one: the build key ends
  in its band 33% of the time against the explore keys' 67%, because the calibration pools every key's errors, so
  a per-key calibration is the first candidate; the mid-turn conditions (calls, output, the floor) are not measured
  by the section, which assesses each turn at its start.
  Then (2026-10-18) "so npm and tags are on par?": npm yes, every tag from v0.6.2 on and v0.58.0 as `latest` (v0.1.3,
  v0.6.0 and v0.6.1 never reached npm; npm's first publish, 0.1.0, has no tag). GitHub Releases no: 17 tags had none
  (v0.9.3 to v0.13.1, v0.21.0, v0.27.1, v0.27.2, v0.41.0 to v0.42.3), so the "lone omission" above was wrong, a list's
  span read as a diff. The form was answered "Backfill all 17" and "Add a note": all 17 were created with
  `--latest=false`, v0.1.3's Release got a not-published note, and v0.6.0/v0.6.1's literal `\n` line breaks were fixed.
  Now 145 tags, 145 Releases, v0.58.0 still Latest (h #g252).

- 2026-10-17: **done**: "whatever is done is done and shipped whatever still needs work consolidate it here and do
  it and close them if they are already done and finished then like i said close and done". The three finished
  windows on this project, relaunched by Herdr's restore at 20:02, were checked against opencode's database and
  the repo: the README/funding session (`51a0aed`, pushed; `.github/FUNDING.yml` already carried the Sponsor
  key), the skill-bridge dedup session of 09-23 (shipped as PR #45, `f8d93f9`, `bridgeSkipNativeSkills`) and the
  zshrc/skill session of 09-20 (config work outside the repo, reported complete). Nothing was left to
  consolidate, so the three opencode processes were ended with SIGTERM; their pane shells were left alone.

- 2026-10-16 to 2026-10-17: **done**: research pass 2's P1 build, released as v0.56.0. Lane A: DONE, PR #117 merged as `96c33f4` (replay a rewound thread into a
  fresh session, history g242), measured live against opencode's own revert route. Lane B: DONE, PR #118 merged as
  `6cc612a` (`mapReadRules`, history g243; the first implementor died on appical's window, a second continued its
  worktree on the default account). Lanes C (usage before the wall, history g244) and D (budgets and caps, history
  g245): first dispatched 2026-10-16 23:17 CEST, but `subagentDispatch: "ask"` held both calls for the operator's
  answer overnight (`proxy call still waiting, no deadline` every five minutes in plugin.log) until the forms were
  answered at 12:44 CEST on 2026-10-17, seconds after the Mac woke from sleep (pmset: lid wake 12:44:01); every
  fresh `claude` spawn of the next three minutes (both lanes and two build sessions) stayed silent past the 90 s
  start watchdog twice and ended as an error, nothing written. Re-dispatched 2026-10-17 13:00 CEST as ONE
  `task_batch` (one form to answer), same briefs (vault `Research pass 2/briefs/`, preamble updated): lane C `ses_eb6181559ffeRDgsFuHUvyd4os`, lane D `ses_eb618154fffeOZ1EYI2dn1OoWk`.
  Both died on the "default" account's 5-hour window (resets 17:10 CEST) with uncommitted work in their worktrees
  (C: `src/account-usage.ts`, `src/account-sidebar.ts` and wiring across 11 files; D: `src/budget-ledger.ts`,
  per-agent caps and option types, not yet wired into the turn; neither had tests, docs or a history entry).
  Maintainer: "limit hit", then "go". Re-dispatched 2026-10-17 15:35 CEST as ONE `task_batch` on the appical
  window (fresh, resets 20:20), continuing the same worktrees with continuation briefs `lane-c2.md` and
  `lane-d2.md` beside the originals: lane C2 `ses_eb5eb6718ffeM0ydCnCYAx6Kau`, lane D2 `ses_eb5eb670dffeKWQnXz9ZmLVDL0`.
  Lane C2 delivered PR #119 (two Windows-only test fixes added by the parent: the stream test joined the
  fake-CLI skip list, the store test guards its POSIX mode asserts), merged as `3729af2`. Lane D2 delivered
  PR #120 (the parent merged master into it, keeping both lanes' additions side by side, added
  `budget.test.ts` to the Windows skip list, gate 1720/1720); its probes ran on the appical account because
  the default window was closed. Merged as `7d0cdf8`, but not on the first try: the main checkout had been
  switched to another session's `progress-line` branch, so that merge and the TODO.md record before it landed
  there, `git push origin master` pushed nothing, and deleting the lane branch closed PR #120 unmerged. Fixed
  from the release worktree: the branch restored, the PR reopened, master fast-forwarded to the same commits
  (GitHub then marked it merged). Lesson: a parent session commits from its own worktree on master, never from
  the shared main checkout. The lane C2 finding below was fixed as `e3b1f6a` before the release, which is one
  minor bump carrying all four P1 items (PRs #117 to #120).
  - Found by lane D2, follow-up: a headless `result`'s `total_cost_usd` is CUMULATIVE per Claude session, so
    every `turnStats` footer after a process's first shows the session's running total, not that turn's
    cost (h #g245 and the AGENTS.md `turnStats` bullet record it). Fix shape: print the turn's delta, the
    ledger's `costDelta` already computes it.
  - Found by lane C2, fixed before the release as `e3b1f6a` (one line plus a test): `src/cleanup-stale.ts:103` creates the
    shared `$XDG_STATE_HOME/opencode-claude-code-plugin` directory at startup with no mode, so it is `0755` and
    the `0700` every store's `mkdirSync` asks for applies only when a store creates it first. The files inside
    are `0600` either way, so names leak, not contents.
  - Found on the way, not built: the start watchdog (90 s) is shorter than the `MCP_TIMEOUT=120000` the plugin
    sets on every spawn (h #g235), so a fresh spawn whose MCP servers take between 90 and 120 s to answer is
    killed before its `system`/`init` frame, and right after a wake from sleep that is every spawn for a few
    minutes. Candidate: a spawn that has not emitted `init` yet gets at least `MCP_TIMEOUT` plus a margin before
    the first fire. Cause correlated, not proven: the CLI's own MCP logs were not found; a spawn at 12:47:54
    answered within seconds.

- 2026-10-16: **done** (probes, no code): "go ahead with the recommended". The eleven verify-first probes of
  research pass 2 (h #g241): headless permission mode stays `default` under the hygiene env var; that env var
  is the cause of the fast-mode init/result quirk; `/advisor` still gated headless, `/context` works headless
  at zero cost; opencode's `*.env` read rule (an `ask` by default, not a deny, read at v1.19.0) does NOT reach Claude's native Read, which read the secret with no prompt (confirmed, P1); a `Bash` hook
  matcher does not fire on a proxied call but `mcp__opencode_proxy__bash` does; `--system-prompt-snapshot off`
  makes the new appended prompt win on a plain resume (QUAIL), reopening single-session agent switches as a
  P2 decision; `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS` gave no cache gain; retry watchdog and the interactive
  billing rate read or deferred; Anthropic's monthly API credits for Max and Team are live since 2026-10-07.
- 2026-10-16: **done** (research, no code): "check other agents like cline, pi, hermes, openclaw etc.. ... assimilate as
  much as possible", then "1 go". Research pass 2: 16 background audits (Cline, Codex CLI, Gemini CLI, OpenClaw,
  Hermes, pi, Aider, Goose, oh-my-opencode, Roo/Kilo, Cursor, Copilot CLI, Amp, Zed/ACP, Continue, the
  Claude-in-opencode shims), each a scored table against the plugin's baseline, saved in the vault under
  `opencode-claude-code-plugin/Research pass 2/`, with the synthesis (landscape, eleven verify-first probes, a
  P1 to P4 Next-up table, declined items) in `Future Features.md`. Converged findings: opencode `/undo` and
  edits never reach a reused Claude session (7 audits); per-account usage before the limit (7); session and
  per-account spend caps plus `--max-turns` / `--max-budget-usd` pass-through (7); opencode's default `*.env`
  read deny does not reach Claude's native Read/Glob/Grep (2, security, probe first). Nothing built yet.
- 2026-10-16: **done**: "do the sweep now and keep the schedule as is so next sweep is on time". Compatibility
  sweep (h #g240): opencode 1.19.0's plugin API byte-identical to 1.18.35's; opencode 2.0.31 additive over
  2.0.22 (`credential`, `permission.assert`, TUI dialog actions; `session.active` still absent); Claude Code
  2.1.300 headless through 1.19.0 (text, proxied bash, native read, reuse, compact, doctor) and the PTY e2e
  (new `api-request*` transcript records tolerated). Nothing needed code. `INTERACTIVE_MEASURED_CLI` stays
  2.1.293 until the full interactive list runs on 2.1.300. The fork-sweep schedule is untouched: next due
  early November 2026 (last 2026-10-08).
- 2026-10-16: **done**: "lets first fix the issues and address the PR open on this repo". PR #115 (@broskees,
  `accountFailover: "auto"`) reviewed in full, typecheck and suite green locally, merged with credit (h #g236).
  #113: opencode 2's `subpath` is relative to the project root and was being appended to the session's own
  absolute directory, so every session below a project root spawned `claude` in a directory that does not
  exist (h #g237). #116: the text replay is bounded at 180,000 characters, newest first (h #g238). #114: a
  reused or resumed `claude` process is told what the conversation said under the other agent while it was
  away, replayed ahead of the current message, and the newest six replayed messages keep 12,000 characters
  each (h #g239). Both measured live the same day: a build/plan/plan/build codeword exchange on opencode
  1.19.0 (the build process answered the plan's word), and a 2.0.22 run from `root/pkg/a` spawning there.
  Released as **v0.55.0** (CI publish green, `+ @khalilgharbaoui/opencode-claude-code-plugin@0.55.0` in the
  step's tail, registry shasum `674e06a1`). The Windows job went red on the new fake-CLI file, which spawns
  a `.cjs` shim (`spawn EFTYPE`) like every other fake-CLI test; added to `windows-skipped-tests.txt`.
- 2026-10-08: **done** (v0.54.1): "looks good the effort however needs to be yellow then its perfect". The effort
  on a sidebar row's second line is the theme's warning colour (opencode 1 `theme.warning`, opencode 2
  `text.feedback.warning`), faded on a finished row; the second line is now one line of spans.
- 2026-10-08: **done** (v0.54.0): the Subagents section in the TUI sidebar ("a very short reference to them
  in the sidebar at the bottom ... what model/effort/account its on ... not option in but just there always").
  Always on, `dist/tui.js` serves opencode 1 and 2; model/effort/account come from `session-spawns.json`, what
  the plugin really spawned. A click opens the subagent's session (routes cannot target a message). opencode 1
  needs the plugin entry in tui.json(c): added to the maintainer's `~/.config/opencode/tui.jsonc` (backup
  beside it). PR #112, h #g234.
- 2026-10-08: **done** (v0.53.5): "1 fix it now". A `task_batch` flagged `isError` because one child failed is
  now read section by section, so the background children it did start are recorded and counted; failed and
  missing sections are skipped, a failed single `task` still records nothing (h #g233).
- 2026-10-08: **done** (v0.53.4): "2 is maybe usefull wont take too much resources build it". An accepted
  background dispatch's reply ends with `Background subagents running now: N (including this one).`, at most
  4 lookups and 500 ms, omitted on overrun or an unreadable child (PR #111, h #g232). The stall that cost the
  first attempt its tools did not recur after the relaunch onto v0.53.3 (proxy connected at once). Also
  hardened two broker stall-warning tests that flaked on Windows timer resolution.
- 2026-10-08: **done** (v0.53.3): "yes do that please because the startup confuses ... just need to know
  how many agents are working at a time to not overload". Cause measured: a new `claude` waits up to ~30 s
  for MCP servers, and `explore` got every server bridged directly (slack via `op`, obsidian via `zsh`
  never connect there). Now a server opencode has connected but withheld from the agent is left out;
  allowed servers stay proxied, servers opencode is not running keep the bridge. The doctor shows
  `running now: N (of M started by this process)`. Background subagents stay on. PR #110, h #g231.
- 2026-10-08: **done**: "let try it you set zshrc and ill restart". `export
  OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` added to `~/.zshrc` (beside the plugin's log-file
  line), so opencode 1 offers background subagents and the plugin registers task_status and task_cancel
  after a restart from a new terminal. Remove the line to switch it off.
- 2026-10-08: **done** (v0.53.2): "do we need a new release? what about the background agents etc?" then
  "ok go". Background subagents re-verified live on 2.0.22 (gate, background dispatch and push,
  task_status once, task_cancel and its parent guard, a background dispatch through subagentDispatch,
  the doctor). One fix: the `background` field and the background hint described opencode 1's envelope
  to an opencode 2 model (PR #109, h #g230). Not your opencode 1: background subagents are off there
  unless `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true`.
- 2026-10-08: **done**: "port these and lets see what is next", then "go". No hand port was needed.
  Moshi upgraded 0.3.22 -> 0.4.21 (brew), daemon restarted (same host id, gateway up), opencode hook
  regenerated: one `moshi-hooks.ts` serving opencode 1 and 2 plus `moshi-hooks-tui/`; proven against a
  fake socket on scratch 1.18.35 and 2.0.22; Claude Code and Gemini settings byte-identical; backup in
  `~/.config/opencode/plugins.bak-moshi-0.3.22-20261008-150344/`. notify: retired upstream, replaced on
  opencode 2 by `attention` in cli.json (`~/opencode-v2-sandbox/migration-dryrun/cli.notify.json`).
- 2026-10-08: **done**: "does this add any value now opentmux ?" then "remove it". tmux is not installed and
  opencode runs in Ghostty under Herdr, so opentmux never had a session to open panes in; removed from
  the `plugin` list in `~/.config/opencode/opencode.json` (takes effect on the next opencode start).
- 2026-10-08: **done**: "maybe yes add the Linux CI Job now.. but also allow me to [skip-ci] to skip it
  ... and park the MCP thing for now". `ci-linux.yml` runs install, typecheck, `npm test` and build on
  every push to master and every PR (first run: 1,505 / 1,505); `[skip-ci]` in the commit message or PR
  title skips it and the Windows job, never the publish (PR #107). MCP elicitation as a form parked in
  Future Features. opencode 2: core verified on 2.0.22 (h #g222); account groups and the subagent
  dispatch form are unit-tested there but were run live on 1.18.35 only.
- 2026-10-08: **done**: "ok all this stuff provides more controle right? is that said on the site? also
  the site on mobile needs also to play those interactive parts". Landing: the "what it does" lead now
  says you choose account, model, effort and subagent runs; the accounts and subagents cards describe
  one conversation across accounts, `accountGroups` and `subagentDispatch`. The turn replay already
  played on iPhone Safari and Android Chrome (measured, Playwright WebKit and Chromium); it stood still
  only under Reduce Motion, by design. It now plays there too, line by line with no fade, rise or blink,
  pause and replay visible. Site build and link check green.
- 2026-10-08: **done** (v0.53.0): "make that also possible account choice per agent type ... same as
  last time should persist during that session ... restart or no restart should follow the session".
  `Per type…` on the dispatch's Account row, `@<account>` in a typed answer for one task, and the last
  choice persisted per opencode session (PR #106, h #g228). Live on 1.18.35 with a fake CLI, including
  a server restart. 1,505 tests.
- 2026-10-08: **done** (v0.52.0): "go for 1 ... allow distinction if agent type is diffrent ... one
  implementor to be more powerfull than the rest ... design this thoughtfull and carefully". Opt-in
  `subagentDispatch: "ask"`: one question first, then per type (plus account), then per task; account
  same-group only unless `subagentDispatchCrossGroup` (PR #105, h #g227). Live on 1.18.35 with a fake
  CLI; not live on 2.x or the PTY. Both open decisions were changed in v0.53.0.
- 2026-10-08: **done** (v0.51.0): "if i have a conversatiin in claude ... switch to claude-appical and
  continue", then "lets build the guard and make it optional ... mark which account is work account".
  A by-hand account switch now carries the conversation like a model change, and `accountGroups`
  (off unless set) keeps it inside a group; across groups nothing is sent, not even a replay
  (PR #104, h #g226). Live on 1.18.35 with a scratch second account. 1,430 tests.
- 2026-10-07: **done** (v0.46.1): Windows spawns through `cmd.exe` with no argument quoting
  (open since 2026-09-26). Fixed with a resolver and doubled-quote escaping, verified by the
  Windows CI job (PR #95, h #g217); `accounts` on Windows followed in v0.48.0 (h #g221).
- 2026-10-07: **done** (v0.46.1, v0.47.0, v0.48.0): "then carry on with the rest of the rest untill nothing is left use 2 lanes". Plan, two
  lanes per batch, each item built or closed with a measured reason:
  (1a) interactive transport reads only the appended transcript bytes; (1b) Windows spawn quoting,
  with a Windows CI job to verify it (the item was blocked only on a runner; GitHub Actions has one).
  (2a) cross-account router: measure resuming a transcript under another account's config dir, then
  switch without a replay; (2b) the open opencode 2 checks (switch form, plan-mode form) with a fake
  CLI where a real limit is needed, plus the live-only test gaps (compress reset, watchdogs,
  abort-then-interrupt). (3) evaluate and build or close: hook mirroring, structured output,
  `can_use_tool` rewriting, tool-result repair, session tools, tier labels.
  Batch 1 **done** (v0.46.1): (1a) incremental transcript reads, PR #96, h #g216; (1b) Windows spawn
  quoting with a Windows CI job, PR #95, h #g217 (accounts on Windows still need a `.cmd` wrapper).
  Batch 2 **done** (v0.47.0): (2a) cross-account carry by transcript copy, `crossAccountResume`,
  PR #97, h #g218 (a switch between two real logins still unmeasured); (2b) every live gap passed,
  PR #98, h #g219, which also closes the 2026-09-23 opencode 2 checks (moved to Done).
  Batch 3 **done** (v0.48.0): (3a) PR #99, h #g220: hook mirroring, structured output, `can_use_tool`
  rewriting and tool-result repair closed with evidence; MCP elicitation now declined with a WARN.
  (3b) PR #100, h #g221: `accounts` on Windows (no wrapper, in-process), plan tier labels, session
  tools closed, fast-mode off-state now warned from the result frame. Windows CI green on master.
- 2026-10-07: **done**: opencode 2, the checks that were not possible before release (2026-09-23).
  (1) npm-name install on 2.0.16, done 2026-09-27; (2) account failover form and switch, and the
  plan-mode form, live on 2.0.22; (3) a permission prompt in front of a proxied call, live on 2.0.22
  (h #g219, v0.47.0).
- 2026-10-07: **done** (v0.46.0): "two issues opened on github lets address them properly", in two
  lanes. #90 (PR #93): a compaction turn that errors fails as an error instead of storing the CLI's
  sentence as the summary; a limited turn finishes as `error` with its note (h #g214). #91 (PR #94):
  an effort or model change carries the Claude conversation over instead of replaying it, a crashed
  child keeps its session id, neutral replay wording, a NOTICE per replay (h #g215); restart was
  already fixed in 0.39.0. Reporter hmjBill credited. 1,290 tests.
- 2026-10-07: **done**: PDF input on both transports ("Add PDF input as TODO", then "go ahead").
  Catalog `pdf: true`, a `document` block headless, an `@<path>` mention on the TUI (h #g213). Live on
  1.18.34 and 2.0.22, both transports.
  Released as **v0.45.0** (CI publish green, registry shasum `98e9e2a6` matches the step's notice;
  GitHub release notes written).
- 2026-10-07: **done** (v0.44.0): opencode's system prompt on the interactive transport. The
  "clean root fix" (keep opencode's text, drop only the bisected environment block) was declined as
  evasion of the billing classification; the maintainer chose the offered opt-in instead ("Build the
  opt-in you proposed"). `interactiveUserInstructions` forwards only the operator's own instruction
  files and agent prompt, by provenance, verbatim (h #g212). Smoke-tested live on 1.18.34.
  Released as **v0.44.0** (CI publish green, registry shasum `6b1b79a1` matches the step's notice;
  GitHub release notes written).
- 2026-10-07: **done**: "you say: opencode's own system prompt isn't sent because it trips stuff..
  ... i mean this and the small stuff can be fixed right? and maybe find a creative solution for the
  others? to still achive parity?". System prompt: measured, the TUI trips the third-party gate on
  recognisable pieces of opencode's prompt (a bisect found its environment block, not the URL),
  headless does not; deliberately not worked around (h #g211). Fixed on the PTY: `turnStats` cost and
  duration, the usage-limit and account notes (h #g208); `forkSessions`, the fallback chain, the
  account switch, and an API-error sentence shown once on both transports (h #g209); the headless
  permission policy via `--dangerously-skip-permissions` plus `skipDangerousModePermissionPrompt`, and
  proxied calls kept in the foreground past the TUI's 120 s auto-background (h #g210). Live on 1.18.34
  and 2.0.22 except the switch (no limited account). Correction: PDFs are dropped on BOTH transports
  (catalog `pdf: false`), so not a PTY gap. 1,267 tests. Released as **v0.43.0** (CI publish green,
  registry shasum `4ae69917` matches the step's notice; GitHub release notes written).
- 2026-10-07: **done**: "5 hours have passed i switched us to default profile try the live stuff you
  did not try and im ok with your suggestion about the warning now carry on with the recommended".
  The #g205 warning stays as built. Live on the default account, A/B against a v0.42.0 worktree:
  #88 reproduced (v0.42.0 dropped the mid-call message) and fixed on 1.18.34 and 2.0.22; #89's
  precondition measured (unscoped status map empty while the session is busy in its own directory),
  the fix reads `busy`, but v0.42.0 did not misbehave under `opencode serve`, so the author's
  topology was not reproduced (h #g206). #88 now works on the PTY through the TUI's own input queue
  (h #g206). The idle-screen end signal and recorded 2.1.288 golden transcripts with a replay test
  (h #g207). 1,251 tests. Released as **v0.42.3** (CI publish green, registry shasum `ac59d146`
  matches the step's notice).
- 2026-10-06: **done** (v0.42.2): "carry on with the most recommended". The P2 "version gate the
  transport" built as a contract instead of a gate (h #g205): refusing unknown CLI versions would
  switch the PTY off on exactly the release that drops `--print`, and the cited `stop_reason: null`
  hang already ends on `turn_duration`. One WARN per CLI newer than 2.1.288, a doctor row, the
  requested transport in the startup block, a transport column per live process. Doctor live on
  1.18.34. Still open: an idle-screen turn-end signal and recorded golden files, both needing live
  turns (default account limited today). 1,239 tests.
- 2026-10-06: **done** (v0.42.1): "there a 2 PRs open if they are beneficial and good maybe we should
  consider assimilating them and of cours crediting the author properly". Both by Michael Crawford
  (@internetisalie), cherry-picked with authorship: #89 (run state read from the session's own
  directory, so opencode's routine abort stops rejecting parked calls in other workspaces) and #88
  (user messages beside a proxied tool result reach the CLI). One integration change: #88 is headless
  only, because a stdin write supersedes the parked PTY turn (h #g204). Credited in `docs/credits.md`,
  both PRs closed with a thank-you. Live probe blocked by the default account's usage limit; the
  `appical` account was deliberately not used for a private project. 1,236 tests.
- 2026-10-06: **done**: "anyway to fix/fill the gaps properly?" then "do the fixables now all of them
  if possible". Every fixable PTY gap filled, each live on opencode 1.18.34 and 2.0.22 with Claude Code
  2.1.288: (0) `transport`/auto/PTY compaction, v0.41.0 (h #g199); (1) MCP hot reload and idle eviction
  (h #g200); (2) `permissionPreset: "read-only"` as `--restricted` + `dontAsk` and (3) plan mode with the
  `ExitPlanMode` dialog parked for the operator (h #g201); (4) images as staged paths (h #g202);
  (5) `/btw` from a short-lived `--fork-session` TUI (h #g203). Not fixable properly: token-by-token
  streaming (the TUI writes whole records). Still headless-only by choice: the fallback chain and the
  failover form. 1,220 tests. Released as **v0.42.0** (CI publish green, registry shasum `087e0fa3`
  matches the step's notice).
- 2026-10-05: **done**: "do 1", the tool proxy on the interactive transport (h #g198). The interactive
  spawn now gets the same proxy server, `proxyTools` and `--disallowedTools` as headless, so opencode
  runs the tools, asks the permissions and dispatches subagents. Live on 1.18.34 and 2.0.22 (proxied
  bash, a `general` subagent). 1,194 tests. Follow-up "1 do it now?": `question` and a stop mid
  proxied call, measured live under `opencode serve` (h #g198): the form round trip answered `BLUE` in
  one TUI turn; the stop released the pending call, Esc ended the turn as `interrupted` in 300 ms, and
  the same TUI answered the next prompt.
  Released as **v0.40.0** (CI publish green, registry shasum `abb78889` matches the step's notice).
- 2026-10-05: **done**: "fix what you can fix now also consolidate what we are doing in the split above
  into this session ... and close that split". The split (`wA:p5`) had no unfinished site work (its
  last turns were the 10097 review, `375b69b`; the design passes shipped as #86 and #87); its open
  items were already here, and it was closed. Fixed in the same pass: (1) the interactive transport's
  parity work (h #g196), now verified live through opencode 1.18.34 and 2.0.22 as well, where
  `Bun.Terminal` exists in V2's plugin process; (2) V2 showed every CLI-executed tool's output as raw
  `{"output":...}` JSON on both transports, now plain text (h #g197); (3) the 2026-10-04 idea:
  `resumeAfterRestart` (default on) resumes a conversation's Claude session after an opencode restart
  instead of replaying it, live on both majors (h #g197). 1,189 tests. Released as **v0.39.0**
  (commit `375ddba`, CI publish green, registry shasum `e7cad9b2` matches the step's notice).
- 2026-10-04: **done**: reviewed `10097.patch` (maintainer: "check it out the patch whether its
  beneficial still and can be assimilated"). It is anomalyco/opencode#10097 by Dennis Krämer, the opencode
  proof of concept the first version was built from. Nothing to assimilate: every live piece is
  superseded here, its core edits do not apply to a plugin, and its session-id persistence was never
  called. Moved to `docs/history/opencode-pr-10097.patch`; Dennis credited on the Credits page and the
  landing page. The persistence idea is the open item above.
- 2026-10-04: **done** (no release): the 65 `test-*.ts` files and `test-fixtures/` moved out of the
  repository root into `test/<name>.test.ts` and `test/fixtures/`, plus the two manual scripts as
  `test/integration.ts` and `test/e2e-claude-session-bun.ts`, so the README is no longer below the
  fold on GitHub. `npm test` runs the glob `test/*.test.ts` (same 1,150 tests). (h #g195)
- 2026-10-04: **done** (PR #87, site only, designer pass): install line "tl;dr just install it,
  and support it", the pill reads "latest v0.38.0", and teal (the string token, `--occ-live`) has
  one meaning, live / current / done: the pill dot, the copied state, the replay tab while a
  finished turn holds, and the stats dot when every figure was live. Amber stays the brand.
- 2026-10-04: **done** (PR #86, site only): "keep the website up to date especially version and
  all the numbers preferably live and automatic", and the install line "too much on 1 line". The
  live page showed v0.37.1 while npm served 0.38.0, because a release pushes a tag and the docs
  workflow only ran on docs pushes and daily. `docs.yml` now also runs after every successful
  Publish (waiting until npm serves the version), on pushes to `src/**`, `test-*.ts`,
  `package.json` and `skills/**`, and every six hours. README "18 models" replaced by a
  `/badges/models.json` badge. Install block: the sentence on its own line, the snippet in a code
  window with `opencode.json`, an `npm vX` pill and the copy button in its title bar. The
  post-publish trigger is verified only at the next release. Two lanes died on the session
  limit; the maintainer session finished both.
- 2026-10-04: **done** (v0.38.0, PR #85): usage limits end the turn on one `▌ usage limit:` note
  and the account-switch form is opt-in (`accountFailover: "ask"`). Maintainer: "when a limit is hit we
  need to show a clean and simple warning in the conversation it self ... not do this failover thing
  because its failing". Root cause of the failing switch, from the raw log bytes: opencode-dcp appends
  `<dcp-message-id>` to tool outputs in flight, so every pick was refused as `unrecognised answer`
  (fixed for the form and the plan-mode bridge). The "two go's": typing while the form is open
  dismisses it and that message hits the limit again. Live-checked on the real exhausted appical
  window: one note per limited turn, local reset time, names the other account. 1,150 tests.
- 2026-10-03: **done** (v0.37.1, PR #84): plugin WARN/ERROR lines drawn over the opencode TUI
  (maintainer: "can we fix this first?"). Measured: opencode 1.18.34 runs a plugin in the TUI's
  server worker thread (`isMainThread: false`), where stderr is the terminal; `run` and `serve`
  run it on the main thread with stderr piped. Inside a TUI the logger now writes nothing to
  stderr: every surfaced line goes to `client.app.log`, warn/error also to one toast per message
  per process (at most 3 per 2 s plus a held-back summary). Off the TUI, and on opencode 2,
  unchanged. 1,130 tests; CI published 0.37.1, checksum matches.
- 2026-10-03: **done** (v0.37.0, PR #83): the stale-build notice ("do the recommended with most
  benefit"). A turn in a conversation whose opencode process runs an older plugin build than the
  one on disk starts with one `▌ restart opencode:` note (new version, or `rebuilt` for a file://
  dist), once per session, never in subagents, compaction, titles or doGenerate; a doctor row and
  one WARN per build. Review caught the baseline being taken on first use instead of at import
  (fixed, red/green test, live rebuilt-before-first-turn check). 1,107 tests; live on 1.18.34 and
  2.0.22 with Claude Code 2.1.288.
- 2026-10-03: **done**: the maintainer logged the `default` account back in ("claude is logged
  in"); verified: `claude auth status` reports claude.ai on the Max plan, and a real `-p` request on
  it answered.
- 2026-10-03: **done**: `claude update` ("go"), 2.1.280 to **2.1.288** through the native updater
  (Aikido's npm age filter does not apply to it). Verified live on 2.1.288: Claude Sonnet 5.5 with no
  `unrecognized_model` line and a 1,000,000-token context window (was 200k), and a turn through
  opencode 1.18.34 and the plugin with a CLI-run `Read` and a proxied `bash`, no new warnings.
  Same morning: the account-block note and form fired live for the first time (an expired `default`
  login, #g30); the "unrecognised answer" that followed came from an opencode process still running
  a pre-0.29.2 build, not from current code (replayed both answer paths against the source).
- 2026-10-03: **done** (v0.36.5): the compatibility sweep ("ok now what?", then "go"). PR #82
  measured Claude Code 2.1.286 (2.1.287 and 2.1.288 are blocked here by Aikido's minimum age) and
  opencode 2.0.22 (sandbox moved from 2.0.16) against 1.18.34; every live check passed on both. Two
  pre-existing bugs fixed, each with a test that fails first: a CLI-run tool in a step ending on a
  proxied call never got a result (2.0.22: "Provider did not return a tool result"; 1.x: pending),
  and output a reused child wrote between turns was replayed as unmarked text (#g189 to #g191;
  it also corrected #g104: one `-p` run can emit two `result` frames). The four unread `system`
  events and ten new ones measured, no parser for any, with a verdict each. Reviewed at merge: the
  placeholder result cannot reach the CLI as a second `tool_result`. 1,083 tests. Still with the
  maintainer: `claude update` (2.1.280 runs Claude Sonnet 5.5 on a 200k window); done 2026-10-03, see below.
- 2026-10-02: **done**: design pass 3 (PR #81, docs deploy green, live). "yes to all": the widget
  colour is the designer's #E8A33A (landed with pass 2, confirmed live). The designer's session hit
  its limit before committing pass 3; the maintainer's session reviewed the worktree (build, 0
  broken links, 0 em dashes, screenshots at 1440 dark/light and 390) and landed it unchanged.
  Still with the maintainer, both outside any API: the GitHub Support "detach fork" request (the
  form needs their login; the text is in the 2026-10-02 session report) and the repo social preview
  upload (site/public/social-preview.png, Settings > General > Social preview).
  Follow-up the same evening, on master: the replay streams each reply a word at a time and
  ends on the opencode line; lines not yet spoken are transparent, not removed, so the panel is
  full height from the first frame and nothing below it moves between turns; from 80rem the replay
  takes the wider column (11fr/13fr). Measured on the built site: at 1440x900 the whole held turn
  ends at 833px, at 1280x800 only the reply's footnote dips 29px under the fold, at 390x844 the
  fold is title, tagline, install block, actions, then the replay. No horizontal scroll at 390.
  Then, from the maintainer's own review of the fold: the tl;dr label reads "just install, then
  buy me a coffee" with the link and a relieved-face emoji (requested); the JSON snippet is
  highlighted with three hand-marked token spans in the site's own colours (no highlighter
  loaded); every `you` line in the replays is typed out character by character; every other
  line shows its speaker a beat (240 ms) before what it said. The install head is a grid so the
  version and copy button stay on the right at 390, 768 and 1440.
  Then: the caption is the pipeline ("Opencode", mark, "Plugin", mark, "Claude", in the lane
  colours, so it is the legend too); the tagline names the Claude Code CLI; the label reads "just
  install, and support with a coffee"; replay bodies are syntax-coloured at build time by a
  one-pass tokenizer (JSON keys and strings, argv flags, placeholders, numbers, punctuation)
  and the install snippet shares the same token colours, defined once per theme in custom.css
  (accent, teal, lavender; light-theme teal #0f6e66 and lavender #5b3fbf pass 4.5:1 on the panel).
  Then: the label is "just install, and support it" with coffee and relieved-face emoji (one
  line at 1440); and the page no longer jumps while a replay plays: the moving cursor was an
  inline block that wrapped a new row at the end of a full line (stage height 635 vs 617 px,
  measured), now a zero-width block via a negative end margin.
  Then ("the star history is broken", "anything cool to brag with"): the credits page's star chart
  is drawn at build time from the real stargazer dates (GitHub `star+json`, committed snapshot as
  fallback) as inline SVG in the site's type and colours, so it follows the theme toggle; the
  star-history.com picture picked dark or light by the OS, not the site, and showed a white chart
  on the dark site. GitHub's render of credits.md keeps a star-history image link. The landing grid
  is 3x3 with three new items (the bundled skill, the doctor bundle, warm-cache forks) and the
  README's What-you-get table gained the skill row. Social preview upload still needs the
  maintainer: port 9222 here is not a DevTools endpoint, so no browser automation could reach the
  logged-in GitHub session. Done later the same evening: Chrome refuses a debugging port on the
  default profile, so the login cookies and Local State were copied into a throwaway profile dir,
  a debug Chrome on 9333 drove the hidden `#repo-image-file-input`, GraphQL confirmed
  `usesCustomOpenGraphImage`, and the copy was deleted.
  Measured in the Docs workflow: the Actions GITHUB_TOKEN is refused by REST `star+json` (403) and
  by GraphQL `stargazers` ("Resource not accessible by integration"), while `repos/<r>` works, so CI
  draws the snapshot's dates padded to the live count. To get per-star dates on CI, add a repo secret
  (a fine-grained PAT with public read) and pass it as GITHUB_TOKEN to the build step; otherwise
  refresh `site/src/data/stars.snapshot.json` now and then (`gh api -H 'Accept:
  application/vnd.github.star+json' --paginate repos/<r>/stargazers --jq '.[].starred_at'`).
- 2026-10-02: **done** (site only, no release needed): design pass 2 (#80, @designer, "every factor
  of it needs to be awesome"). The transcript is the interface: the hero replays one real turn across
  opencode, the plugin and `claude --print` from real argv and frame shapes; Geist Mono (OFL, 38 KB
  subset, self-hosted, licence shipped) across the site, the README banners and a new social
  preview; an architecture drawing; a custom 404; responsive tables; reading-progress bar; widget
  recoloured to `#E8A33A`. 37 pages, 968 links checked, 0 broken, weakest contrast 5.44:1, no
  third-party request besides the coffee widget. The lane died once on its session limit with 731
  uncommitted lines and was resumed by task_id. Repo topics and the About-box website set the same
  day. Design docs copied to the vault (`Design/`).
- 2026-10-02: **done** (v0.36.4): the docs site serves at https://opencode-claude-code-plugin.dev/ ("you
  add them you have access to all", then "retry"). Nine DNS-only records added through Cloudflare's
  API with the personal 1Password item "Khalil CloudFlare PAT"; Pages custom domain set, certificate
  approved (to 2026-12-31), HTTPS enforced; PR #79 moved the site to the root with its address in
  `site/site-config.mjs`, fixed the link checker's hardcoded base and a double slash in the social
  image URL. Verified live: pages, assets, badge endpoint, widget, and one-hop redirects from http,
  www, the github.io paths and the codez.it paths. The earlier plain-http redirect item is moot.
- 2026-10-02: **done** (v0.36.3): Émilien (unixfox) credited by name as the original author, first
  row of docs/credits.md, linking his profile and no longer his repository; the "Maintained fork of"
  banner removed from the README and the docs introduction. The LICENSE now carries his copyright
  notice too, which MIT requires while his code remains (581 of 26,498 src lines on 2026-10-02).
  Measured against his final tree: src 1,515 to 24,639 lines (16x), tests 90 to 24,653 (274x), docs
  136 to 4,136 (30x), plus the 7,497-line docs site; 7 commits and 2 tags against 430 and 106.
- 2026-10-02: **done** (v0.36.2): Buy Me a Coffee, as asked ("add where appropriate like the readme
  and the website header and footer, for the website also the widget"). PR #78 by @designer: a
  badge and the yellow button in the README (served from `site/public`), a header pill in the
  site's own style plus the yellow button in the footer, the widget with the maintainer's values
  (`defer`, through Starlight `head`), `.github/FUNDING.yml` (GitHub Sponsor button, confirmed by
  the GraphQL `fundingLinks`) and `package.json` `funding`. Live and verified on the site.
- 2026-10-02: **done** (v0.36.0, v0.36.1): "go". PR #76 `forkSessions` (opt-in): a forked opencode
  session forks the Claude session (`--resume <parent> --fork-session`), first turn 8x cheaper
  (814 vs 22,355 cache-write tokens); off by default because the fork keeps the parent's system
  prompt snapshot; fixed at merge: fingerprints hash attachment bytes. The missing MIT LICENSE
  file added. PR #77, "1 and 2" plus the @designer: docs pages under `docs/`, a Starlight site in
  `site/` deployed to GitHub Pages by `docs.yml` (daily rebuild, live stats, a tests badge
  endpoint), README cut from 1,727 to 110 lines; fixed at merge: Pages permissions on the deploy
  job only. Pages enabled (Actions source, HTTPS enforced on the project); live at
  khalilgharbaoui.github.io/opencode-claude-code-plugin, which redirects to the codez.it custom
  domain of the user site. 1,078 tests.
- 2026-10-01: **done** (v0.35.1): the three follow-ups of 0.35.0 ("see if you can bump its, the
  others do what is recommended and best"). (1) Not a bump: `@ai-sdk/provider-utils` removed,
  `generateId` is local (`src/ids.ts`); its v5 line pulled `undici` 5.29.0 (13 advisories, 3 high).
  Fresh install: 3 runtime packages, `npm audit --omit=dev` 0. Dev-only `esbuild` (Windows dev
  server, under `tsup`) left, #g186. (2) Aikido not run: its MCP is Appical's org, disabled
  globally and enabled only in Appical repos, so private code is not sent to it; a local security
  review of `src/diagnostic-bundle.ts` found no leak and one honesty gap (a bundle keeps folder paths
  and account names; now stated in its preamble and the docs). (3) The four unread `system` events
  deferred to the vault backlog. Live turn under Bun on opencode 1.18.34. 1,058 tests.
- 2026-10-01: **done** (v0.35.0): the two lanes from "whats next" ("go"). PR #75: `/claude-code-doctor
  bundle`, an allowlist-redacted log tail plus the doctor report, safe to paste into an issue
  (live: no prompt, home path, key or raw session id survived). PR #74: the unread CLI stream
  events measured on 2.1.280; failing `SessionStart` hooks get a WARN and a doctor section,
  `tool_progress` is logged (the watchdog cannot misfire on it: 30 s heartbeats against 60 s),
  `tool_use_summary`, `prompt_suggestion` and `command_lifecycle` are never emitted in the
  plugin's mode and stay ignored. Fixed at merge: a bundle withholds the doctor report's free
  text (hook stderr, the CLI's MCP and plugin sentences), and table cells are escaped. 1,056 tests.
- 2026-10-01: **done** (v0.34.1): PR #73, an abort during the turn prologue is honoured (nothing
  spawned or written, the long prologue waits stop, a turn already asked for work stops as before).
  Released once 1Password signing worked again. Also done: the stale npm `next` dist-tag (0.27.0)
  was removed by the maintainer; only `latest` remains.
- 2026-10-01: **done** (v0.34.0), the two no-input items ("fix these ... what needs my input last").
  PR #72: opencode 2's `pending` MCP status no longer disables a server; the first turn waits up to
  `mcpConnectWaitMs` (3000) for it; a changed server set respawns with `--resume` only at a safe
  boundary and at most once a minute; an interactive-transport process leak fixed. PR #71: the flaky
  `/btw` test was a product bug (a `claude --version` probe killed by its 5 s deadline was cached as
  unknown for the whole process, dropping version-gated flags); now re-probed, capped at two per key
  at merge. 1,011 tests, both live- or load-verified.
- 2026-10-01: **done** (v0.33.2): "look at all of it and fix all of it" for the setup skill. PR #70 audited
  SKILL.md against the code: two contradictory process caps (the code's is 16; AGENTS.md also said 8,
  corrected in #g179), a non-existent 30-minute idle default, the opencode 2 settings key
  (`providers.claude-code.settings`, also wrong in the README), a stale "known-broken" question
  rule, missing 2.1.258 / 2.1.284 floors, and "this fix" troubleshooting rows. Six drift guards
  added to `test-configure-skill.ts`. 986 tests.
- 2026-10-01: **done** (v0.33.1): contributor PR #67 (@bangnh1) merged with credit after review:
  opencode 2 MCP configs (`mcp.servers`, `disabled`) are bridged, `providers.claude-code.settings`
  is read, and Code Mode `execute` can be proxied when allowlisted. Verified against the 2.0.16
  schema and a real sandbox config (master bridged a server named `servers`; the PR bridges `cbm`).
- 2026-09-30: **done** (v0.33.0, released 2026-10-01 once signing worked again): two lanes as picked ("opencode 2 status/cancel,
  Interactive bugs"). PR #68: the interactive transport synthesizes a headless-shaped `result`
  (`subtype: "success"`, top-level `stop_reason`), so its turns no longer end as errors and the
  stats line shows; the transcript dir uses the cwd's real path (`/tmp` is `/private/tmp`).
  PR #69: `task_status` / `task_cancel` work on opencode 2 (shim over `session.context` /
  `session.interrupt`) and the doctor gets a background-subagents section. 970 tests; both
  live-verified (Bun interactive run; V2 sandbox 2.0.16).
- 2026-09-30: **done** (v0.32.0), two implementor lanes as asked ("do 1 background agents in 1 lane
  and 2 small follow up in another"). PR #66: background subagents are opencode's own (`task`
  `background: true`, gated on 1.x by `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`); the plugin
  reads the gate off the live schema and adds `task_status` / `task_cancel`. At merge the parent
  guard was changed to fail closed (it allowed any id when the turn had no session id). PR #65:
  the interactive transport counts each API call once by message id (transcript records carry
  the final usage, unlike stream frames). 939 tests, both live-verified.
- 2026-09-30: **done** (v0.31.0). Two contributor PRs for the same bug (turn-summed usage
  made opencode auto-compact early): #63 (@broskees) merged after its three claims were
  measured against the real CLI and an A/B through opencode (193,659 vs 39,681 stored tokens);
  #62 (@bangnh1) closed as superseded with thanks, both credited. Issue #64: Claude Sonnet 5.5
  registered from Anthropic's pages, Claude Code 2.1.284 is its floor (CHANGELOG), an older CLI
  runs it on fallback limits and the plugin now warns on `unrecognized_model`. Sonnet 5 corrected
  to $2/$10 (the $3/$15 increase was cancelled). The per-agent `cacheTtl` from 0.30.0 was
  live-verified end to end (5m writes under `cacheTtl: 5m`, 1h otherwise). 907 tests.
  Follow-ups: the interactive transport sums `output_tokens` per transcript record (#63's
  note, needs a Bun run); the account-failover switch still awaits a real limit.
  `plugin_errors`/`plugin_warnings` on init shipped in v0.31.1 the same day (#g171).
- 2026-09-28: **done** (v0.29.2, v0.30.0). v0.29.2: the first real usage limit showed the
  account-failover form still could not switch (opencode's answer ends in a newline, the
  unwrapper wanted an exact suffix); both live picks were logged as `unrecognised answer`.
  Fixed by trimming, tested with the live bytes. v0.30.0, two implementor lanes that died on
  the session limit at 04:15 and were resumed in their own sessions: PR #60 (no digest turn
  exists, one `ToolSearch` per process instead; `mcp_server_errors` reported; opt-in
  `/claude-code-doctor usage`, whose spawn I moved onto `claudeSpawnEnv`) and PR #61 (the
  CLI's subagent knobs cannot reach our main-conversation spawns; per-agent `cacheTtl` and
  `defaultSubagentCacheTtl` instead). 897 tests. Open: the failover switch path is not yet
  live-verified; the `cacheTtl` turn was verified 2026-09-30.
- 2026-09-28: **done** (v0.29.1): the two deliberate refactors, one implementor lane each,
  sequential because both rewrite the language model. PR #58 routes `doGenerate` through the
  one turn implementation (4,375 to 3,832 lines; measured that opencode 1.18.32 never calls
  `doGenerate`, so a fake-CLI test holds it). PR #59 extracts `TurnState`, the controller and
  the stream parser (to 2,404 lines, shared identifiers 87 to 16), gated green after each step,
  live probe identical line for line. `package-lock.json` is now gitignored because every
  lane's `npm install` created one.
- 2026-09-27: **done** (v0.29.0): the roadmap batch. Sandbox moved to opencode 2.0.16 and
  re-probed (`V2.md`). Three implementor lanes: PR #54 comparison table and symptom-first
  troubleshooting guide, PR #55 `permissionPreset` in the doctor and startup block plus the
  measured verdict that `tombstone` is declared but never emitted on 2.1.280, PR #56 the
  `fallbackModels` chain (two exact triggers, failover form wins, live-checked). On master:
  the billing text corrected (the Agent SDK credit was paused on 2026-06-15 and never took
  effect, verified on Anthropic's page), and a partial `provider.claude-code.models` entry
  no longer throws inside the config hook. 868 tests. The first attempt at PR #55 and #56
  died on the implementor account's session limit; three concurrent lanes plus this session
  share one window, so re-dispatched after the reset.
- 2026-09-27: **done** (v0.28.1): contributor PR #46 (@acastro2) merged with credit. CLI tool
  results now carry their call's mapped name, so opencode 2.0.16 no longer aborts turns that
  use a Claude-side MCP server. Reviewed: the stored name is read only by the result emit, and
  the opencode 2 translation classifies a result by the name it carries, so call and result
  now translate alike. Conflict (test list) resolved on the contributor's branch; 834 tests.
- 2026-09-26: **done** (v0.28.0): three parallel implementor lanes, PR #53 read-only
  permission preset, PR #51 `▌ no reply` note (measured zero silent turns, so no nudge),
  PR #52 scratch-file hardening (Windows part deferred). 832 tests, live-checked on opencode
  1.18.32 and 2.0.11. The three lanes all wrote their history under `#g156`; renumbered to
  g156 to g158 at merge.
- 2026-09-26: **done**, the three accelerator lanes, each an implementor subagent: PR #47
  (AGENTS.md 182 KB to 53.6 KB, history verbatim in `docs/agents-history.md`, three dropped
  rules restored before merge), PR #49 (language model 5,383 to 4,105 lines, ten modules, no
  behaviour change), PR #48 (720 to 784 tests, bash 3.2 wrapper bug fixed). Master green at
  784, live-checked on opencode 1.18.32 and 2.0.11. Measured cost against the estimates is in
  the vault roadmap, "Cost calibration and weights".
- 2026-09-24: **closed, not an npm bug.** The "stuck npm record" was Aikido Endpoint
  Protection on the maintainer's Mac (org-2542): its minimum-package-age policy strips
  too-new versions from the npm package document and resets `latest`, confirmed by its
  event log (it listed exactly the missing versions) and by the TLS chain ending at
  "Aikido Endpoint Protection Root CA - org-2542". npm and every user off this machine
  were fine; the support ticket was deleted unsent, the registry check removed from
  `publish.yml` (npm version print kept), and AGENTS.md corrected. The harmless `next`
  dist-tag added during diagnosis can stay, or go with `npm dist-tag rm
  @khalilgharbaoui/opencode-claude-code-plugin next`.
- 2026-09-23: **done** (v0.27.0, PR #45): the parked skill-bridge work. Merged with
  master, em dashes removed, 720 tests, measured on the real machine (14 bridged, 100
  skipped as already loaded by Claude, `herdr` answered by Claude's own copy) and
  live-verified: a turn loaded `git-archeology`, reachable only through the new roots.
- 2026-09-23: **done** (v0.27.0): `conversation_reset` is announced with a note and
  clears the index-keyed stream bookkeeping. History is deliberately not replayed.
- 2026-09-23: **done**: branch cleanup (seven merged local branches, two stale remote
  ones) and the unused `lmstudio` provider block removed from the global config
  (backup `opencode.json.bak-20260923-232635`). `publish.yml` now prints its npm
  version and warns when npm does not list a fresh release.
- 2026-09-23: **done**, shipped in v0.26.1. Proxied tool calls reached the model as
  rejected while the tool actually ran: opencode 1.18.32 aborts the provider signal of
  every step that ends in tool calls, and the plugin read that as the operator pressing
  stop. Diagnosis and the session-status test in AGENTS.md's first runtime gotcha.
- 2026-09-23: **done** (v0.26.2). A proxied call waiting on an opencode permission
  prompt was rejected at the plugin's 10-minute deadline, and the late approval then
  cancelled Claude's next call ("rejected" though nobody rejected anything). The
  deadline now extends while opencode reports the session busy. AGENTS.md, second
  runtime gotcha.
- 2026-09-23: **done** (v0.26.2), reported by the maintainer as "the switch form does
  not work failed from day 1". It never switched: opencode returns the pick inside a
  sentence the parser only recognised for the plan-approval question. Also fixed: an
  answer after an opencode restart, and the answer leaking to Claude as text on the
  next turn. AGENTS.md, third runtime gotcha. Still not tried against a real limit.
- 2026-09-23: the `appical` Claude Code login expired (CLI: "Failed to authenticate:
  OAuth session expired and could not be refreshed"; `claude-appical auth status` says
  `loggedIn: false`). Every appical turn from 19:00 failed in about 40 ms; `default` is
  fine. Fixed by the maintainer the same evening: `claude-appical auth login`, and
  `auth status` now reports `loggedIn: true`, org Appical, team plan. The follow-up
  is **done** (v0.26.3): an account the CLI reports as blocked now gets a note naming
  it with the login command, and the switch form when another account exists.

- 2026-09-23: opencode **V2 support**, alongside V1, from one package: PR #44, squash
  commit `ed815c9`, shipped in v0.26.0 with the account-failover false-rejection fix
  (`65379ea`). Per-feature live evidence for both majors is in `V2.md`.

- 2026-09-20: two lanes, account failover (PR #41) and small cleanup (PR #42), both
  merged and shipped in v0.24.0.
