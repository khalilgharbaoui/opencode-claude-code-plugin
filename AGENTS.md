# AGENTS.md

The rules for working on this repository, each in one or two sentences. Every rule here was learned from a measurement.

- **The detail is in `docs/agents/`, one file per area.** Before you change code in an area, read its file in full (the table below). The short rule here tells you that a constraint exists, not everything it covers.
- The evidence (dates, probes, versions, superseded corrections) is in `docs/agents-history.md`, where `(h #g12)` points. Read the entry before changing, reverting or "simplifying" a rule.
- **Adding or changing a rule**: one or two sentences here, the full rule in the area file, the measurement in the history. This file is loaded into every session, so it stays under 60 KB, and `test/agents-file.test.ts` fails above that.

## Read this before you touch that

| You are changing | Read first |
|---|---|
| Anything, to find the module | `docs/agents/source-map.md` |
| A turn's life: aborts, watchdogs, process reuse, eviction, session claims, cache keepalive (`turn-*.ts`, `session-manager.ts`, `session-claim.ts`, `cache-keepalive*.ts`) | `docs/agents/turns-and-processes.md` |
| The tool proxy, its deadlines and MCP routing (`proxy-mcp.ts`, `proxy-broker.ts`, `spawn-planning.ts`) | `docs/agents/proxy.md` |
| The MCP bridge and hot reload (`mcp-bridge.ts`, `mcp-hot-reload.ts`, `mcp-auth.ts`) | `docs/agents/proxy.md`, `docs/agents/opencode-2.md` |
| Tool calls on the stream, todos, subagents, background work, budgets (`stream-parser.ts`, `background-tasks.ts`, `subagent-dispatch.ts`, `task-model.ts`, `todo-ledger.ts`, `budget-ledger.ts`) | `docs/agents/tools-and-subagents.md` |
| Scratch files, spawning on Windows (`tmp.ts`, `windows-spawn.ts`, `cleanup-stale.ts`) | `docs/agents/scratch-and-windows.md` |
| Models, prices, effort, fast mode, fallbacks, spawn env, compaction model, skill bridge (`models.ts`, `agent-models.ts`, `cli-version.ts`, `cli-model-catalog.ts`, `live-switch.ts`, `skill-bridge.ts`, `compaction-fork.ts`) | `docs/agents/models-and-spawning.md` |
| What Claude is sent, resume, fork, rewind, replay, notes in the transcript, terminal conversations (`message-builder.ts`, `session-fork.ts`, `conversation-gap.ts`, `session-resume-store.ts`, `claude-commands.ts`, `native-memory.ts`, `terminal-sessions.ts`) | `docs/agents/prompt-and-transcript.md` |
| Questions, plan mode, permission presets, read rules, who opens web pages, `compress` (`plan-mode-question.ts`, `permission-presets.ts`, `read-rules.ts`, `webfetch-route.ts`, `compression-store.ts`) | `docs/agents/questions-and-permissions.md` |
| Accounts, limits, failover, account groups, usage, extra usage, API credit (`account*.ts`, `extra-usage-*.ts`, `api-credit*.ts`, `carry-marks.ts`, `quota-source.ts`) | `docs/agents/accounts.md` |
| opencode's types or a new opencode or Claude Code version | `docs/agents/versions.md` |
| Anything that runs on opencode 2 (`v2*.ts`, `host-tools.ts`, `plugin-copies.ts`) | `docs/agents/opencode-2.md`, `V2.md` |
| The sidebar (`tui.ts`, `*-sidebar.ts`, `progress-line.ts`, `turn-model.ts`) | `docs/agents/sidebar.md` |
| The PTY transport (`claude-session-bun.ts`, `claude-session-wrapper.ts`) | `docs/agents/interactive-transport.md` |
| Logging, toasts, the doctor, the bundle, CLI events (`cli-events.ts`, `logger.ts`, `doctor.ts`, `diagnostic-bundle.ts`) | `docs/agents/diagnostics.md` |
| `/btw` (`side-question.ts`, `btw-command.ts`) | `docs/agents/btw.md` |
| Fork sweeps and the roadmap | `docs/agents/forks.md` |
| Any code: which test file covers it | `docs/agents/tests.md` |

## Never

- **Never publish by hand** (`npm publish`), never tag a `[skip-ci]` commit, never add a Claude co-author trailer, never commit `dist/`.
- **Never log, store or print** a prompt, a reply, a system prompt, a tool's input or output, an env value, `authToken`, an API key, a header, or an account's email, uuid or organization name. The bundle is an allowlist, not a denylist.
- **Never write a file the plugin does not own**: the operator's `tui.json`, `opencode.json`, `.claude/settings*.json`, another publisher's `claude-code.json`.
- **Never build anything to get round Anthropic's billing classification**: no relabelled `CLAUDE_CODE_ENTRYPOINT`, no stripping opencode's prompt until a gate stops reacting.
- **Never let a diagnostic, a store, a probe, a clock or the network fail or hold a turn.** Refusals are values, with a kebab reason token.
- **Never stop, restart or signal a running opencode or `claude`**, and never start opencode 2's background service in a probe (`--standalone`, or `serve` with a scratch config; `opencode1` ignores scratch XDG dirs).
- **Never spawn `claude` with `shell: true`**, and never remove anything under `pluginTmpDir()` except through `removeScratchTree`.
- **Never let anything `dist/tui.js` imports log or throw.** Grep it for `opencode-claude-code]` after a change: zero.
- **Never add a runtime dependency.** They are `@ai-sdk/provider` and `jsonc-parser`; do not bring back `@ai-sdk/provider-utils`.
- **Never assume an API credit, a renewal or a price.** Say what was measured or what the operator set.

## The plugin in short

An npm package that gives opencode a provider by wrapping the Claude Code CLI (`claude`), not the Anthropic API. One package serves opencode 1.x (`server` in `src/index.ts`) and 2.x (`setup` in `src/v2.ts`); the sidebar is a second build entry (`src/tui.ts`). Every `claude` it spawns is a main conversation: opencode runs the subagents, and each arrives as its own `doStream`.

- There is one turn implementation, `doStreamForHost` in `src/claude-code-language-model.ts`. `doGenerate` aggregates its parts. The state its handlers share is `TurnState` (`src/turn-state.ts`), the watchdogs and finishes are in `src/turn-controller.ts`, the CLI line handler in `src/stream-parser.ts`, the abort watch in `src/turn-abort.ts`.
- `src/session-manager.ts` owns processes, session ids, eviction and the CLI's arguments; `src/message-builder.ts` turns opencode's prompt into Claude's stdin.
- The plugin's own files are under `$XDG_STATE_HOME/opencode-claude-code-plugin/`: merge on write, atomic rename, `0600` in `0700`, and an unreadable file is an empty store.
- Hand-written mirrors of opencode's types (`src/opencode-types.ts`, `src/opencode-v2-types.ts`) drift silently: audit them at each opencode minor.

## Commands

- Keep `skills/claude-code-plugin/SKILL.md` current in the same change whenever options, defaults, env vars, model ids, proxy tools, agent configuration or troubleshooting behavior change: it is the agent-facing configuration reference, not a generated file. `test/configure-skill.test.ts` checks identifier coverage, but reviewers must still verify defaults, precedence, safety and recipes. Keep `skills` in the package files list and verify built-package discovery when changing layout.
- **User-facing documentation is the markdown under `docs/`, and `README.md` is a landing page, not the manual.** A change that adds or changes a public option, an env var, a required CLI version, a model id or any behaviour a user can observe belongs on the matching `docs/` page in the same commit; touch `README.md` only when the landing page's own copy (the three bullets, the quickstart, the What you get table, the four-row comparison) stops being true. Those pages are also the Starlight site's content: `site/` loads them from `docs/` through one glob loader, so there is no copy to keep in sync and no generated file to regenerate. `docs/agents-history.md` and `docs/agents/` are deliberately not pages and must not be given frontmatter. (h #g188)
- Docs site: `cd site && npm install && npm run build` (Astro 7.3.5 + Starlight 0.42.4, pinned, no lockfile). It is its own package: the root `tsconfig.json`, `npm run typecheck`, `npm test`, `npm run build` and the npm `files` list all exclude it, and `.github/workflows/publish.yml` does not touch it. `.github/workflows/docs.yml` builds and deploys it to GitHub Pages. (h #g188)
- Typecheck: `npm run typecheck` (`tsc --noEmit`).
- Test suite: `npm test`. Tests live in `test/` as `<name>.test.ts` and the script runs the glob `test/*.test.ts`, so a new file runs without being registered anywhere; fixtures are in `test/fixtures/`. The glob replaced a hand-kept list of 65 names, which existed only because files had silently dropped out of it. `test/integration.ts` and `test/e2e-claude-session-bun.ts` are manual runs against a real `claude` and deliberately do not match the glob. (h #g195)
- Regenerate the bundle's message allowlist: `npm run generate:log-messages`, after adding or changing any `log.notice`/`log.warn`/`log.error` message. `test/diagnostic-bundle.test.ts` fails when `src/log-messages.ts` has drifted; until it is regenerated that message is redacted out of `/claude-code-doctor bundle`. (h #g183)
- Single focused test file: `npx tsx --test test/get-claude-user-message.test.ts` (replace file as needed). It needs no env of its own: every file in `test/` imports `test/isolate.ts` first, which keeps any way of running it off the live log, stores and `claude` (h #g283).
- Build: `npm run build` (`tsup`, emits ESM + d.ts to `dist/`).
- Before release, run: `npm run typecheck && npm test && npm run build`.
- There is no lockfile. CI uses Node 24. `ci-linux.yml` runs `npm install`, typecheck, `npm test` and build on every push to master and every PR; `ci-windows.yml` runs the portable files on Windows; `publish.yml` builds and publishes on a tag. `[skip-ci]` in the commit message (or PR title) skips both CI jobs, never the publish. A release still waits for both CI jobs green on the master commit it tags, so do not tag a `[skip-ci]` commit.

## Release Workflow

- Never run `npm publish` manually. Tag push triggers `.github/workflows/publish.yml`, which publishes to npm.
- Publishing uses npm **trusted publishing (OIDC)**, not a token (since v0.6.2): `id-token: write`, npm >= 11.5.1, `npm publish --access public` with **no `NODE_AUTH_TOKEN`**. The trusted publisher must match the repo and workflow filename `publish.yml`; the legacy `NPM_TOKEN` secret is unused. If a publish fails on auth, check that config, not a token. (h #g17)
- Release flow: commit code/docs, then `npm version patch -m "v%s"` (or minor/major), then push master WITHOUT the tag (`git push origin HEAD:master`), wait for the one CI run (Linux and Windows) on exactly that commit, then push the tag (`git push origin vX.Y.Z`), then, once the publish is verified, the GitHub Release (next rule). **One CI run per release, on the commit that is tagged** (the maintainer, 2026-12-23: "will this consume a lot of CI? keep that to a minumum without loosing quality?"): several PRs are merged with `--no-ff` on a local release branch and gated there, lane PRs carry `[skip-ci]` in their titles, and the version commit itself never does. A red run costs only a fix: the tag was never pushed, so move the local one to the corrected commit (v0.85.0's first run failed on Windows, one path test, and nothing had been published). Prior tag messages are `v0.x.y`, keep that style, and confirm with `gh run list --limit 3`. **The `-m "v%s"` is not optional**: npm's default message is the bare `%s`, which is how v0.61.0's commit and tag message became `0.61.0` (as 0.11.x to 0.14.x had), noticed only after the push (h #g260).
- **Verify a publish from the `Publish package` step's own tail (`+ <pkg>@<version>`) and cross-check the version document's `shasum` against its `npm notice shasum:` line; the version document can lag the publish by several minutes (about seven on 2026-10-01), so poll for ten before concluding anything. Never judge a release by the package document, `npm view` or an install from the maintainer's Mac**, where Aikido's minimum-package-age filter hides fresh versions. Read Aikido's event log before calling anything a registry fault. A real auth failure fails the step with a 404 on the PUT. (h #g21)
- **Every release gets a GitHub Release, created after the publish is verified**: `gh release create vX.Y.Z --title vX.Y.Z --notes "<what changed, the PR, the history entry>"`, short notes, no hype, the same tone as a commit message. The maintainer asked for it on 2026-10-18 ("tag the release also on github next time"), after v0.57.0 went out with only the tag and the npm publish. It was not the lone omission, and the check that said so read a list as a diff: `gh release list --limit 100` spanned v0.4.14 to v0.56.0, but that span held 115 tags and 98 Releases. **Check parity by diffing the full sets**: `git ls-remote --tags origin` against `gh release list --limit 1000 --json tagName`, and npm by each tag's version document (h #g21). That diff found 17 tags with no Release (v0.9.3 to v0.13.1, v0.21.0, v0.27.1, v0.27.2, v0.41.0 to v0.42.3), all on npm, and the maintainer had them backfilled, so since 2026-10-18 every tag has exactly one Release. (h #g22)'s "lapsed after v0.9.2" was right about where the gaps began; this rule replaces its "optional". Three tags never reached npm and their Releases say so (v0.1.3, no publish run; v0.6.0 and v0.6.1, the expired token before trusted publishing, h #g17), npm's first publish, 0.1.0, has no tag, and every tag from v0.6.2 on is on npm. **Create a backfill with `--latest=false`**, because GitHub's Latest badge follows creation time: the backfilled v0.57.0 took it from v0.57.1 until `gh release edit v0.57.1 --latest` gave it back. An older tag is backfilled only when asked. (h #g22, #g249, #g252)
- A freshly published version will NOT appear in a local opencode until its cache entry is removed plus a full relaunch; a plain restart never re-resolves `@latest`. opencode 1.x keeps it at `~/.cache/opencode/packages/@khalilgharbaoui/opencode-claude-code-plugin@latest`, opencode 2.x at `~/.cache/opencode/npm/@khalilgharbaoui/opencode-claude-code-plugin@latest`, and on 2.1.4 neither `opencode plugin check`/`update` nor `opencode plugin list` sees this plugin (measured 2026-10-31 on a clean install, Claude Code 2.1.314). (h #g23)
- Do not add a Claude co-author trailer to commits.
- Keep the `docs/` pages updated when adding public options, env vars, required CLI versions, or behavior users can observe; `README.md` is the landing page and changes only when its own copy stops being true. See the docs rule under Commands. (h #g188)

## Rules by area

### Turns and processes

- An abort while a turn is being prepared is seen only by `watchTurnAbort`, created before the prologue's first await. Every prologue exit that answers without the turn stream must dispose it.
- An abort at a proxied tool boundary is usually opencode 1.x ending a step, not the operator. Only a positive `busy`, asked for the session's own directory, keeps the parked calls; `unknown` releases them.
- opencode 2 has no run-state route: it is read off `session.execution.*` events, and closing any feed forgets everything.
- User messages opencode promoted beside a tool result must be forwarded to Claude before the calls are resolved, once per boundary, or they are lost.
- An abort sends the CLI an `interrupt`, or the turn runs on and bills. In-flight is set at every stdin write and cleared at the terminal `result` in the session manager's own reader.
- The inactivity watchdog (90 s) counts wall-clock time: a fire that comes late re-arms, a fire that closes interrupts the CLI. A request the API never answered is resent once on the same process; a reply that had started is never resent.
- The start watchdog respawns a silent child once with `--resume`, then ends the turn. Before the child's first `init` it waits `MCP_TIMEOUT` plus 30 s. A thinking model is not silent: its token estimates (`thinking_tokens`, a `thinking_delta` with `estimated_tokens` and no text) count as progress, because the summarized thought's text arrives only when the block ends.
- Both watchdogs wait out a retry the CLI announces, and up to 10 minutes of its own compaction.
- Eviction never takes a process that is mid-turn (cap 16), and idle eviction is off unless `idleProcessTimeoutMs` is set.
- `cacheKeepalive` is off by default, for 1-hour caches only, and must never ping a cache that has already expired.
- The child's stdin needs its own `error` listener, or a dead child throws inside opencode's process.
- A child that closes without a `result` is an error, never a `stop`. A deleted opencode session releases everything it held, and host exit kills what is left.
- One opencode session's turn runs in one opencode process at a time (`src/session-claim.ts`). The claim is held only while writing, never while idle, is stale by pid and start time, and fails open.
- A step that only answers a proxied call reads the prompt's structure, never its content. Run `scripts/bench-prompt-passes.ts` before adding a pass over the whole prompt, and derive a shape chain from a strict one.

### The proxy

- `tools/call` answers are always MCP results with `isError`, never JSON-RPC error envelopes. `initialize` is a fixed object that never validates the client.
- The endpoint is authenticated: bearer token, `Host`, no `Origin`, JSON content type, all checked before the body is read. Every reply sends `Connection: close`.
- Deadlines are per tool, through `resolveProxyCallTimeoutMs` only; `task` and `task_batch` have none, and 0 means no timer. Time spent on a permission prompt does not count.
- A proxied call ends on an event (result, abort, next message, dead child, deleted session, exit), and a call with no deadline reports itself every 5 minutes without ending.
- Hand calls to opencode as the CLI sends them, one step per call. Never run a reply's later calls early: the CLI may still refuse them, and opencode runs one step's calls at once.
- Only a tool that changes nothing may be served with `readOnlyHint` (`webfetch` today); it also lets plan mode run it.
- `bash`, `edit` and `write` are always loaded. Keep `task` and `task_batch` out of that default together, and never set `ENABLE_TOOL_SEARCH=0`.
- opencode 2's `bash` offers `background`, and `persistent` only where the host's own `shell` schema has it; opencode 1's definition stays byte-identical.
- `webfetch` is served only while opencode's tool registry has it. Read the registry, never the version and never the model's own tool list, which leaves out a denied tool too.
- With `proxyOpencodeMcpTools`, each server is proxied, withheld or bridged per spawn by `decideMcpServerRoute`; a server that is not `connected` is never stranded. `--mcp-config` is variadic: one flag, then every path.
- A late or undelivered result survives a respawn and is delivered once. A result the model has provably answered leaves the store.

### Tools and subagents

- A CLI tool's `tool-call` goes out once per id through `emitCliToolCall`, its `tool-result` carries the same mapped name, and a failure sets `isError: true`. Its input is always valid JSON, `{}` when the step ends while it is still being written: opencode 2 fails the step on anything else.
- `toolCallMap` is keyed by content-block index and must be cleared at `content_block_stop`: indices restart with every assistant message.
- Forward `tool-input-delta` only after a `tool-input-start` was emitted. Skip the CLI's internal tools and default `WebSearch`: opencode rejects a tool name it does not know.
- An `assistant` frame whose message id never streamed is the only copy of that reply and must be rendered.
- Dispatch is steered at the tool and in the prompt, with opencode's live agent list first in the description, because Claude Code cuts long MCP descriptions.
- `task_batch` is the only way to start two subagents at once: the CLI serialises MCP calls.
- Background subagents belong to opencode. Whether they exist is read off opencode's own `task` schema (1.x) or its version (2.3.0 and later run every subagent in the background), and what the model is told differs per version: change every text together.
- `task_status` and `task_cancel` act only on this conversation's own children, fail closed, and hand a result over once. A follow-up to a running child is a `task` naming its id; there is no `task_send`.
- opencode 1 runs the LAST `task` listed and the background gate reads the first, opencode's own: oh-my-opencode's replacement is reported from the live tool list (`src/oh-my-opencode-check.ts`), never from the config's plugin entries.
- A running count told to the model may never be too low: leave it out instead. `maxBackgroundSubagents` refuses before opencode sees the call.
- The dispatch form is opt-in. Its answers are read in the prologue, a dismissed form releases with the defaults, an account outside the group is never offered, and a choice must never land on the wrong child (parent, agent and prompt all match).
- A model named on a `task` call beats the form, `forceModel` and the defaults, only while the child really runs on it. A bare model id is completed to this conversation's own provider and account.
- `maxBudgetUsd` stops a turn before any spawn, never one with a parked call. A headless `total_cost_usd` is the session's running total, so everything counts deltas.
- The todo tools exist only for some models; `enableTodoTools` turns them on and is off by default.

### Scratch files and Windows

- The scratch directory is `0700` and refused when it is a symlink, not a directory or someone else's. The stale sweep removes only our own dead pids' real directories.
- `removeScratchTree` unlinks links first, because a recursive remove followed a junction and deleted the operator's own skill files.
- On Windows a `.cmd` runs through `cmd.exe` with doubled quotes, never carets. Do not change the quoting without the Windows CI job's output.
- Accounts on Windows generate no wrapper: the config dir and the model marker are handled in process, so ask `accountInProcess(failover)` and `inProcessConfigDir(failover)`, never the provider's own flag alone.

### Models and spawning

- Effort, cache TTL and caps are spawn settings in the session key. A change moves the Claude session to the new key, never drops it. Add an optional key element only when it is set, and by name.
- A model or effort change is applied to the live child first (`liveModelSwitch`), with a respawn as the fallback; never to a child that is mid-turn.
- A per-agent model changes the name, never the account: keep the `@account` marker. Family aliases (`opus`, `sonnet`, `haiku`, `fable`) resolve to the newest registered model the installed CLI can run.
- An edited agent file applies from the next turn, for the plugin's own keys only, under its file name (`team/reviewer` in a folder, as opencode names it) and its frontmatter `name:`.
- `fallbackModels` is off by default, fires only on a refused model or a usage limit, and never crosses accounts. A safety refusal never arms it.
- `-fast` ids are ours: strip the marker and pass `fastMode` in `--settings`. Only the terminal `result` says whether fast mode was honoured.
- A retired model runs as Anthropic's named replacement from the day we ship it, with a warning naming both prices. No turn may depend on a clock.
- Prices are dollars per million tokens from Anthropic's page, pinned to the CLI's own table by a test. An operator's `limit` beats ours; their `cost` and `name` do not. A partial user model must never throw.
- A new flag needs a version gate or a `--help` probe. A probe our own deadline killed is not cached (twice at most).
- The model probe is free (`--bare`, never a message, never `set_model`), and registration never waits for it. A model below its `MODEL_CLI_FLOORS` entry is unknown whatever the CLI calls it; floors come only from Claude Code's CHANGELOG.
- The spawn env only fills gaps: autoupdate and extra traffic off, `MCP_TIMEOUT=120000`, no refusal fallback. An operator's value always wins.
- `/compact` runs on its own short-lived process, without tools or notes, defaulting to `claude-haiku-4-5`. Its transcript leaves `system` messages out on opencode 2 only: on 1.x they are the compaction agent's own prompt. `forkCompaction` is off by default and must keep the conversation's model and tool set, or the cache is lost.
- The skill bridge is off by default, and skips every skill Claude already loads.
- Declined, do not rebuild without new evidence: session list and search tools, opencode's native reasoning, a long-context price tier in opencode's catalog, the CLI's own subagent knobs.

### Prompt and transcript

- Headless text goes out as `client_composed`, or the CLI runs `/model` and `@path` as typing. Never on an envelope with a `tool_result`; the exception is the operator's own `/command`, decided by its definition file.
- Claude Code's own commands come from its free `initialize` answer, never with `--bare` and always with hooks disabled. A menu entry never takes a name opencode uses.
- An attachment's name goes to Claude cleaned by `attachmentName`: a PDF's as the block's `title`, an image's in a text line right BEFORE the image, never after it, because the last block decides what the CLI reads as typing. Without a name the envelope is unchanged, and a name is never logged.
- `AGENTS.md` reaches the model once: opencode's copy is kept and Claude Code's own is excluded, judged on a resume against the recorded prompt snapshots.
- A `tool_result` goes back only for an id this CLI process issued; anything else is rendered as text.
- A replay is bounded at 180,000 characters, newest first, clips the middle of a message, and always keeps opencode's instruction updates. It ends at the last reply: what follows is the current message, sent whole and once.
- A replay keeps one copy of a repeated dcp reminder, the newest. Never leave text out of anything but a replay on the ground that the session already had it: measured, a turn repeats almost nothing, and a store of what was sent is not worth building.
- A session that was away gets what it missed. One that holds removed turns must go: it is replaced by a copy cut at the last kept turn, or a replay. A shared prefix of zero, or a removed stretch with no user message, is never a rewind.
- An agent switch never carries the Claude session: a resumed conversation answers under the system prompt of its first request.
- Resume after a restart, across a model, effort, account or directory change, and from a fork is on by default. Every refusal exists for a reason; one Claude conversation has one owner, so move an id, never share it.
- Digests leave out dcp's message references and reminders, and count an image opencode removed as the image it was. A change to them needs a new `DIGEST_VERSION`.
- Every opencode process rewrites the resume store after every turn, older plugin versions included: a record holds one digest per chain, and its `chain` stays an empty array, or those versions drop it.
- `/claude-code-terminal <id>` binds a new session to a terminal conversation through the opencode history, always works on a fork, and passes `--system-prompt-snapshot off` on every spawn.
- Every note the plugin writes starts with a `▌` marker listed in `PLUGIN_NOTE_MARKERS` and sits in its own text part.
- A finish reports the context of the last API call, never the turn's sum. A step before its `result` repeats the last reading, never the live context.
- A compaction is never nudged, never gets a note, and when it fails it writes no text and ends as an error: opencode stores what it says as the summary. A compaction of a lone first prompt repeats that prompt.
- A prompt a hook blocked is a failed turn with a note, and a blocked replay drops its empty session. Never log the blocked text.
- Auto-continue stays quiet when the CLI gives a `stop_reason`, except on truncation. A silent turn gets a note, not a nudge.

### Questions, plan mode and permissions

- opencode's `question` answer is one sentence: strip dcp's trailing reference, trim, then match the stored question whole. Every form goes through the shared parser.
- `AskUserQuestion` is denied with "stop and wait", never "go ahead". An MCP `elicitation` is declined, never accepted.
- Plan mode wins over the skip flag. The approval bridge is opt-in and works only on the interactive transport.
- `permissionPreset: "read-only"` must hold in the CLI flags, in the proxied tools and in what would prompt. An unknown preset applies nothing and warns.
- `mapReadRules` carries only opencode's `read` denies to Claude's own Read, Glob and Grep; an `ask` is reported, never turned into a deny. A pattern with a comma, a space or a parenthesis goes in `--settings`, never on `--disallowedTools`, which can cut it in two.
- A Claude hook matcher for `Bash` does not fire on the proxied bash (`mcp__opencode_proxy__bash` does); the doctor names each one.
- Compute `--disallowedTools` from the proxied list after filtering, never before it.
- Claude's own WebFetch never asks opencode: it stands in for a missing `webfetch` only while the agent's effective `webfetch` rules are a plain allow. An ask, a deny, a rule for some URLs, a policy or an unreadable answer keeps it off, with one WARN.
- `compress` is opt-in, and its summary must survive the session it replaces. Never await a notification in a before-hook.

### Accounts

- A limit belongs to the account that ran. `status` is the verdict, except that `rejected` with `isUsingOverage: true` was served on paid extra usage and is no refusal.
- A limited turn ends on one usage-limit note and an error finish. `accountFailover` is off unless set: `"ask"` shows a form, `"auto"` switches inside the same turn.
- An account that cannot serve is read from the reply's `error` kind, never its text.
- A conversation moves between accounts as a copied transcript: never overwrite, the longest copy is the live one, and only a carried copy resumes with `--allow-account-switch`.
- A move to another account writes the whole conversation to the cache again, and a same-login resume never should: compare `credential_org` before blaming a resume.
- `accountGroups` must block all three ways a conversation travels: the copy, the replay and the catch-up. Every account offered anywhere is filtered by it.
- `utilization` is a fraction and often missing: unknown is never zero. Usage notes are written once per window and threshold, kept across restarts.
- The plan tier comes from two fields of `.claude.json` and nothing else in that file may be shown.
- The extra usage read borrows the account's own login for one request, never stores, logs or refreshes it, and is throttled across every process on the machine. Work is never moved onto paid extra usage.
- API credit is counted from the account's transcripts, only after each copy's carry mark, never by birth time. "Left" is shown only from what the operator set.
- opencode-quota gets a file only when its own folder exists, never over a file we did not write, and never on the turn path.
- `apiKeySource` says whether a key is billing the turn; `process.env` does not.

### opencode and Claude Code versions

- Verified: opencode 2.6.7 and 1.19.5, Claude Code 2.1.356. The interactive transport's full live list was last run on Claude Code 2.1.314 (`INTERACTIVE_MEASURED_CLI`); bump it only after a live run.
- Read a new version by tarball (`curl`, not `npm pack`), by source at the tag, or by `rg -a` over the binary, and diff the `.js` beside an inferred type.
- The working directory of a spawn is resolved per call, never fixed at registration.
- A plugin cannot fire another plugin's tool hooks, and opencode never asks for structured output: do not re-cost either.

### opencode 2

- 1.18 and later call `setup` too, so nothing about the host may be process-wide: the vocabulary rides on each model (`hostApi`), and `setup` registers nothing unless it sees opencode 2's domains.
- opencode 2 renamed tools and fields, and an unknown name is an error there: everything goes through `src/host-tools.ts`, and a CLI tool's result is its plain string.
- `pending` is an MCP status, not a refusal. MCP servers sit under `mcp.servers`, and the plugin reads provider settings from the config files because transforms run first.
- A plugin is set up once per location and re-imported on a rebuild, while turns keep coming to the first copy: `routeTurn` moves work to the newest copy only when it is quiet, and shared `Symbol.for` shapes may only grow.
- A stop at a parked call reaches the plugin only as an event. A manual compaction releases the session's Claude sessions; an automatic one keeps them.
- opencode must not retry this provider's failed turns: the `retry` hook says no.
- A `generate` request about a session (cache warming, `/goal`) is answered as a side question on the live process, never as a turn. A title costs no spawn unless `titleModel` is set.
- For another provider's request, only the CLI's own tool parts (`toolu_` ids) become text.
- A session's `location.directory` is its working directory; never append `subpath`. `/connect` stores no token.

### The sidebar

- The default export is `{ id, tui, setup }`, never `server`. `@opentui/*` and `solid-js` stay external. opencode 1 needs one line in the operator's `tui.json`.
- A row shows what the session really spawned as (`session-spawns.json`), never the part's own model.
- A subagent ends on opencode's report, never on its tool part, and one that reads busy is running whatever a report says. Its own background work keeps its row alive.
- Only background shells get a row. A click on one walks opencode's own Shell tab, and never opens a guessed shell's output.
- The progress bar is a plan's fraction, else an estimate from this install's own turns, else nothing. A full bar always means past every recorded turn.
- Account lines say what is left, the five-hour window first; there is no Fable label. Dates are year first. An idle tick costs one `stat`.

### Interactive transport

- Opt-in. It must look like a headless child to the rest of the plugin: a real exit, an honest `result`, the same notes. A turn with no terminal stop is an error, and a clean one never puts its stop reason in `subtype`.
- Read the screen only when it is still, and never press Enter on a choice the screen has not marked Yes. Only a plan approval waits for the operator.
- `CLAUDE_CONFIG_DIR` reaches the TUI only for a configured account. The transcript folder is named from the real path (`realpathSync.native`).
- The transcript is read forwards only, usage is counted per API call, and opencode's system prompt is not forwarded there.
- A Claude Code newer than the measured one is reported, never refused.

### Diagnostics

- WARN is for what the operator must act on, once per identity per process, with a constant text: inside opencode it becomes a toast. In opencode 1's TUI nothing may go to stderr.
- After changing a NOTICE, WARN or ERROR message, run `npm run generate:log-messages`; a new safe `data` key joins the bundle's allowlist.
- The doctor calls no model, prints recorded state rather than recomputing it, and never consumes a note. Text the plugin did not write is withheld from a bundle.
- Any `is_error` result finishes as an error, and the CLI's error sentence is shown once. So does a served one whose last reply stopped on `schema_enforcement_failed`, with a note and no resend.
- Read a CLI event's shape out of the binary or a live run before writing a parser. `tombstone`, `tool_use_summary`, `prompt_suggestion`, `command_lifecycle` and `/advisor` are deliberately ignored.

### `/btw`

- The aside is a `side_question` control request on the live process, never a user message. It is asked at once, its answer goes into the running turn, and no toast ever carries it.
- Strip opencode's `<system-reminder>` blocks from the question. `Busy` comes from the session's status, not from an attached stream.

### Forks

Sweep them at least once a quarter, every branch and not only `master`; absorb by cherry-pick with the author kept, and credit in `docs/credits.md`. The weekly upkeep report reads the dates below, so replace them here and keep the detail in `docs/agents/forks.md`.

- Sweep state, 2026-12-23: 34 forks fetched, nothing to take, next sweep mid-January.

## Running The Suite

- **Every file in `test/` imports `test/isolate.ts` before anything else, and that, not the `test` script, is what keeps a run off the operator's live data** (h #g283). The script's env used to be the only guard, so a focused `npx tsx --test test/<file>.test.ts` inherited the maintainer's exported `OPENCODE_CLAUDE_CODE_LOG_FILE=1` and an unset `XDG_STATE_HOME`, and the live stores filled with fake CLIs, `claude-test-*` models and fixture sessions. `isolate.ts` points `OPENCODE_CLAUDE_CODE_LOG_FILE` (`0`), `OPENCODE_CLAUDE_CODE_LOG_DIR`, `OPENCODE_CLAUDE_CODE_MODEL_PROBE` (`0`), `XDG_STATE_HOME` and `XDG_CACHE_HOME` (the account wrappers) at a scratch root of its own, one per PROCESS, removed at exit, so `npm test`, a `--test` run and a direct `npx tsx test/<file>.ts` are alike. **Per process, not per run**: the stores are merge-on-write with no lock between processes, and the one `XDG_STATE_HOME` the script hands every file let another file's write drop the resume record `test/plugin-copies.test.ts` had just written (16 of 40 concurrent runs sharing one state dir failed, 0 of 40 with `isolate.ts`). It imports only `node:` builtins and must stay the FIRST import, because the logger reads its env at import time. `test/isolation.test.ts` enforces both and runs a fixture under a fake home both ways round: with the import nothing lands there, under `--test` or run directly; without it (the control) the log and all three stores do. A test that exercises file logging still opts in by setting `OPENCODE_CLAUDE_CODE_LOG_FILE=1` itself, and a new test file starts its imports with `import "./isolate.js"`.
- **The `test` script also sets `OPENCODE_CLAUDE_CODE_MODEL_PROBE=0` and `OPENCODE_CLAUDE_CODE_COMMAND_PROBE=0`** (h #g279, h #g322), and `test/isolate.ts` sets both in every test process (h #g283), as the Windows job does: five files drive a config hook or a V2 setup (`index-hooks`, `plugin-copies`, `plugin-notice`, `proxy-task`, `v2-entrypoint`), and each would otherwise probe `claude` in the background. Both probes are free, but they write `cli-models.json` and `claude-commands.json` wherever `XDG_STATE_HOME` points.
- **The `test` script forces `OPENCODE_CLAUDE_CODE_LOG_FILE=0`, and that is not tidiness**: the maintainer's shell exports `=1`, so runs appended 1,732 fixture lines and fake `plugin ready` blocks to the **live** `plugin.log`, which another session read as a broken V2 install. Tests that exercise file logging set it explicitly. (h #g116) `test/isolate.ts` forces it in every test process too, so a focused run is covered (h #g283).
- **A fake CLI that drives a proxied call must not time what surrounds the call on a clock, because the provider's own windows are fixed and short** (h #g283): a turn stays open only `DRAIN_QUIET_MS` (100 ms) after a call arrives, and waits only `PROXY_RESULT_BOUNDARY_GRACE_MS` (250 ms) for a call that follows a `result`. Three fakes raced them and lost under load: `test/process-lifecycle.test.ts` died on a 30 ms timer after a cold `fetch` (39 of 40 concurrent runs failed), `test/context-usage.test.ts` sent its call on a 25 ms timer through a cold `fetch` after its `result` (1 of 40), and `test/background-running-count.test.ts` wrote a `result` on a 100 ms timer while its call was parked, which no real CLI does and which, landing between turns, ended turn two before its answer (11 of 40). Tie a fake's events to the call instead: die when the proxy flushes the queued call's headers, send a late call in the same tick as the `result` over a client warmed with `initialize`, write no `result` while a call is parked, and let the test signal a death it needs between turns (`SIGUSR2`). Where the window itself is what a test must act inside, widen it with `_setDrainQuietMs` (`src/turn-controller.ts`) or `_setProxyResultBoundaryGraceMs` (`src/stream-parser.ts`, h #g286) rather than race it: at a load of 70 a child's death took 106 to 183 ms to reach the parent even when it died the instant its call was queued.
- **Build every expected path in a test with `join`, one starting with `~` too.** Lane PRs carry `[skip-ci]`, so the Windows job first sees a test at the release, and a `/` written by hand failed that run for v0.85.0 and v0.86.1.
- **Never pipe `npm test` into `grep` inside an `&&` chain.** The pipeline exits with grep's status, not the test runner's, so a red suite reads as green and the chain continues; this carried a `npm version minor` and a tag push through five failing tests and v0.21.0 published before anyone knew. Redirect and check instead: `npm test > /tmp/run.log 2>&1; echo "EXIT=$?"`, then grep the file. (h #g117)
- **A spec must never race the 5-second probe deadline, because on a loaded machine it loses.** Measured 2026-10-01: 6 of 40 concurrent runs of `test/side-question.test.ts` lost `claude --version` to it at load 66 to 76, which refused `/btw` as "CLI too old" and left the aside empty; the same class killed two `test/skill-bridge.test.ts` specs and one in `test/startup-diagnostics.test.ts`. Resolve a probe up front and ask again when it was killed (`warmCliVersion`, `fakeCli`), never inside the window under test, and read "was this cached" off promise identity rather than a spawn count. A per-turn `AbortSignal.timeout` is a hang-stop, not a deadline: `TURN_HANG_STOP_MS`, well clear of the 5.9-second spawn measured under load. (h #g181) **A fake CLI written fresh for every test probes cold inside every test**, so share one per file and warm its probes in a `before` hook, and give it `process.execPath` as its shebang rather than `#!/usr/bin/env node`: on this Mac the extra `env` exec made 40 concurrent cold starts take 1.1 to 5.3 s at the median, against 0.2 to 0.5 s. A test's own `timeout` and a wait loop's bound are hang-stops too, sized for a loaded machine (60 s), never the time the test is about. (h #g286)
- **The fake-CLI recovery tests in `test/proxy-task.test.ts` are timing-sensitive and everything they wait on derives from `START_WATCHDOG_MS`.** Under load they fail identically on master and on released tags, so run the same file at the last known-green tag before touching code. Do not raise one of the three waits on its own: the longest path lets **two** consecutive watchdog deadlines elapse. (h #g118)
- **A fixture that repoints `HOME` must not put its scratch tree under the REAL home, because `skillRoots`' walk-up guard is `current !== os.homedir()` and `os.homedir()` follows `$HOME`.** opencode's sandbox sets `TMPDIR` inside the maintainer's home, so `os.tmpdir()` sat under it and the walk-up read `~/.claude/skills` and `~/.agents/skills` as ordinary project ancestors: `test/skill-bridge.test.ts` discovered 114 skills instead of its own and failed 3 specs on that Mac while CI passed. Not a product bug (a real workspace reaches its own home with `current === homeDir`, and an ancestor that is not the home dir IS a root opencode reads), so `scratchRoot()` takes the first candidate with no skill root above it and throws naming every dirty one when none is clean, and each fixture asserts `skillRoots(cwd)` holds nothing outside its base. **The 101 skills that did NOT reach an assertion are the lesson**: they came from `~/.claude/skills`, which the native scan reached the same way and `dropNativelyLoadedSkills` then skipped, so the prefix-filtered specs kept passing while measuring the operator's machine. A leaked root changes what a filtered spec proves rather than failing it. (h #g263)
- **Reproduce a load flake with 40 copies of the file, and keep the load below what starves the session running it** (h #g290): one load run at a time, one `yes` per TWO cores, started only once the 1-minute load is under 20, with a trap that kills every `yes` and removes `load-run.lock` either way. 40 copies plus a `yes` per core (load up to 127; 58 to 68 when it happened) starved the lane's own `claude` until the plugin's start watchdog ended it, and the lighter load still reproduced every flake (`claude-login`, 35 of 40 at load 11 to 19). A test that awaits a probe it did not warm is the usual cause: `checkClaudeLogin` and `refreshCliModelCatalog` await `detectCliVersion` themselves, so a fake written fresh per test needs its probes warmed before the window the test measures.

## Working here

- User-facing documentation is `docs/`, and `skills/claude-code-plugin/SKILL.md` is the agent-facing reference: update both in the commit that changes a behaviour. `docs/agents/` and the history are not pages.
- `docs/agents/tests.md` says which test file covers what. Turn state, controller and parser have no test file of their own on purpose: the fake-CLI files that drive a real `doStream` are the test.
- Open work is in `TODO.md`; the maintainer's ideas are in the Future Features note.
