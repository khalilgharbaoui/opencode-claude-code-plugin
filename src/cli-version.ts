import { execFile, type ExecFileOptions } from "node:child_process"
import { promisify } from "node:util"
import { log } from "./logger.js"
import { planClaudeSpawn } from "./windows-spawn.js"

const execFileAsync = promisify(execFile)

/**
 * Every probe spawn goes through the Windows plan.
 *
 * `execFile` is `CreateProcess`, which cannot start a `.cmd` at all, and
 * `claude` on Windows is normally the `claude.cmd` npm shim. So before this
 * the three probes below failed on every such install, which withheld every
 * version-gated flag, the skill bridge and `/btw` for the whole process: the
 * exact failure (h #g181) went to such lengths to make temporary.
 */
function probeExec(cliPath: string, args: string[], options: ExecFileOptions) {
  const plan = planClaudeSpawn(cliPath, args)
  return execFileAsync(plan.file, plan.args, {
    ...options,
    // utf8 is already `execFile`'s default; naming it is what keeps the
    // promisified overload returning strings rather than Buffers.
    encoding: "utf8",
    windowsVerbatimArguments: plan.windowsVerbatimArguments,
  })
}

export interface CliVersion {
  major: number
  minor: number
  patch: number
  raw: string
}

const cache = new Map<string, Promise<CliVersion | null>>()

/**
 * The newest version a `claude --version` probe answered in this process, for
 * readers that must not spawn or wait (the model aliases, h #g354). Every
 * account runs the same binary behind its wrapper, so one value is enough.
 */
let lastDetected: string | undefined

/** The last version `detectCliVersion` read, without spawning or waiting. */
export function lastDetectedCliVersion(): string | undefined {
  return lastDetected
}

/** How long a probe spawn may take before we stop waiting for it. */
const PROBE_TIMEOUT_MS = 5000
let probeTimeoutMs = PROBE_TIMEOUT_MS

/**
 * How many times in a row a probe killed by its own deadline is forgotten and
 * asked again, per probe key. The third consecutive kill is cached like any
 * other failure: a `claude` (or a wrapper) that is always slower than the
 * deadline would otherwise make every turn wait the full five seconds again.
 * A probe that answers resets the count.
 */
export const MAX_DEADLINE_REPROBES = 2
const deadlineReprobes = new Map<string, number>()

/**
 * True when our own deadline killed the probe rather than the binary
 * answering. That distinction decides whether the answer may be cached: every
 * other failure (missing binary, non-zero exit, output we cannot parse) is a
 * property of the binary and will repeat, so caching it saves a spawn per
 * turn. A deadline kill is a property of how busy the machine was for those
 * five seconds and says nothing about the binary at all.
 *
 * `killed` is true only when this process killed the child, which for
 * `execFile` means the timeout or `maxBuffer` did it. A `maxBuffer` overflow
 * carries a string `code` (`ERR_CHILD_PROCESS_STDIO_MAXBUFFER`) and a plain
 * non-zero exit carries a numeric one, so a deadline kill is the case with a
 * signal and no code at all.
 */
function killedByDeadline(error: unknown): boolean {
  const failure = error as { killed?: boolean; signal?: unknown; code?: unknown } | null
  return (
    failure?.killed === true &&
    typeof failure.signal === "string" &&
    typeof failure.code !== "string"
  )
}

/**
 * Drop a cached answer that only described how loaded the machine was.
 *
 * Measured on 2026-10-01 at a load average of 66 to 76, with 40 concurrent
 * copies of `test/side-question.test.ts`: 6 of 40 `claude --version` probes were
 * killed by the deadline. Each `null` was then cached for the life of the
 * opencode process, and because every version gate reads that one answer, a
 * single busy moment during the first turn silently and permanently withheld
 * `--thinking-display summarized`, fast mode, `--restricted`,
 * `--permission-prompts` and `/btw` from the whole session. Forgetting the
 * entry costs at most one more spawn on a later turn and restores all of them.
 *
 * The entry is only removed while it is still ours: a caller that already
 * re-probed owns the slot now.
 */
function forgetDeadlineKill<T>(
  entries: Map<string, Promise<T>>,
  key: string,
  probe: Promise<T>,
  killed: () => boolean,
): void {
  void probe.then(() => {
    if (entries.get(key) !== probe) return
    if (!killed()) {
      deadlineReprobes.delete(key)
      return
    }
    const reprobes = deadlineReprobes.get(key) ?? 0
    if (reprobes >= MAX_DEADLINE_REPROBES) {
      log.warn("claude kept missing the probe deadline; keeping the conservative answer for this process", {
        key: key.replace("\x00", " "),
        deadlineMs: probeTimeoutMs,
        attempts: reprobes + 1,
      })
      return
    }
    deadlineReprobes.set(key, reprobes + 1)
    entries.delete(key)
  })
}

/**
 * Env vars set on every `claude` child so the binary we detected stays the
 * binary we run.
 *
 * `detectCliVersion` resolves once per cliPath and caches that answer (unless
 * its own deadline killed the probe) for the life of the opencode process,
 * and several flags are gated on it:
 * `--thinking-display summarized`, `--plugin-dir`, and fast mode via
 * `--settings`. If the CLI autoupdates underneath a long-running opencode the
 * cached version stops describing the binary actually being spawned, so a gated
 * flag can be passed to a CLI that rejects it or withheld from one that
 * supports it. A binary swapped mid-session is a plain correctness hazard
 * besides.
 *
 * Both names were read out of the Claude Code 2.1.263 bundle rather than
 * assumed (`rg -a` over the Mach-O, the technique AGENTS.md records for the CLI
 * stream events). `DISABLE_AUTOUPDATER` is read as an update blocker, and
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` both suppresses non-essential
 * network traffic and counts as a second, independent update blocker.
 * Anthropic's own runner sets `DISABLE_AUTOUPDATER: "1"` on the children it
 * spawns, which is the same use we are putting it to here.
 *
 * `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` is the third, for a different reason:
 * after a safety refusal Claude Code otherwise moves the whole process to
 * another model (Opus 5.5 to Opus 4.8, measured on 2.1.322) and keeps it
 * there, while the session key, the spawn record and the operator's picker
 * all still name the model they chose. With it the refusal ends the turn as
 * the error it is (`model_refusal_no_fallback`, an `is_error` result), which is
 * what opencode's built-in Claude provider chose too. An operator who wants the
 * CLI's fallback sets it to `0`, and the plugin then reports the model that
 * answered (`reportRefusalFallback`, h #g300). An older CLI ignores it.
 */
export const CLI_HYGIENE_ENV_VARS = [
  "DISABLE_AUTOUPDATER",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
  "CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK",
] as const

/**
 * The hygiene vars that are missing from `inherited`, each set to "1".
 *
 * Only ever fills a gap: a var the user exported themselves is left exactly as
 * they set it, including an empty string, which both vars read as off. That is
 * the same rule the thinking vars follow in `claudeSpawnEnv`, and it is the
 * escape hatch for anyone who deliberately wants the autoupdater, so this needs
 * no provider option of its own.
 */
export function cliHygieneEnv(
  inherited: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const filled: Record<string, string> = {}
  for (const name of CLI_HYGIENE_ENV_VARS) {
    if (inherited[name] === undefined) filled[name] = "1"
  }
  return filled
}

/**
 * `MCP_TIMEOUT` for every spawned child, both transports, unless the user set
 * one: 120 s instead of the CLI's 30 s (read out of 2.1.293). The plugin's own
 * `opencode_proxy` lives inside opencode's process: measured 2026-10-08,
 * opencode's server worker froze for 35 s while a very long parent session
 * took its next step, and the subagent spawned meanwhile gave up on the proxy
 * at 30 s and ran with none of its tools (h #g235). Waiting longer is the
 * better failure. Fills a gap only, like `cliHygieneEnv`.
 */
export const SPAWN_MCP_TIMEOUT_MS = 120_000

export function spawnMcpTimeoutEnv(
  inherited: Record<string, string | undefined> = process.env,
): Record<string, string> {
  return inherited.MCP_TIMEOUT === undefined ? { MCP_TIMEOUT: String(SPAWN_MCP_TIMEOUT_MS) } : {}
}

/** Claude Code's own fallback for an `MCP_TIMEOUT` that is not a positive number (2.1.293). */
const CLI_DEFAULT_MCP_TIMEOUT_MS = 30_000

/**
 * How long a spawned child may wait for its MCP servers: the plugin's fill
 * when the user set nothing, otherwise the user's value read the way Claude
 * Code reads it (a positive number, capped at the timer maximum, else 30 s).
 * The start watchdog uses it, because the CLI writes its `system`/`init` line
 * only once every server has connected or given up (h #g256).
 */
export function effectiveSpawnMcpTimeoutMs(
  inherited: Record<string, string | undefined> = process.env,
): number {
  const value = inherited.MCP_TIMEOUT
  if (value === undefined) return SPAWN_MCP_TIMEOUT_MS
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 2_147_483_647) : CLI_DEFAULT_MCP_TIMEOUT_MS
}

/**
 * Run `claude --version` once per cliPath and parse the leading semver.
 * Returns null on any failure (binary missing, unparseable output, etc.)
 * so callers can fall back to the most conservative flag set.
 *
 * A probe our own deadline killed is the one failure that is not cached, so
 * the next caller re-probes rather than inheriting a busy moment forever. See
 * `forgetDeadlineKill`.
 */
export function detectCliVersion(cliPath: string): Promise<CliVersion | null> {
  const cached = cache.get(cliPath)
  if (cached) return cached
  let deadlineKill = false
  const promise = (async (): Promise<CliVersion | null> => {
    try {
      const { stdout } = await probeExec(cliPath, ["--version"], {
        timeout: probeTimeoutMs,
      })
      const match = /(\d+)\.(\d+)\.(\d+)/.exec(stdout.trim())
      if (!match) {
        log.warn("claude --version output unparseable", { stdout: stdout.trim() })
        return null
      }
      const v: CliVersion = {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3]),
        raw: stdout.trim(),
      }
      lastDetected = `${v.major}.${v.minor}.${v.patch}`
      log.info("detected claude cli version", { cliPath, version: v.raw })
      if (!cliSupportsThinkingDisplay(v)) {
        log.notice(
          "claude cli < 2.1.142 detected; Opus 4.7 thinking summaries unavailable. Run `npm i -g @anthropic-ai/claude-code` to upgrade.",
          { version: v.raw },
        )
      }
      return v
    } catch (err) {
      deadlineKill = killedByDeadline(err)
      log.warn("failed to detect claude cli version", {
        cliPath,
        error: err instanceof Error ? err.message : String(err),
        deadlineKill,
      })
      return null
    }
  })()
  cache.set(cliPath, promise)
  forgetDeadlineKill(cache, cliPath, promise, () => deadlineKill)
  return promise
}

function gte(v: CliVersion, target: { major: number; minor: number; patch: number }): boolean {
  if (v.major !== target.major) return v.major > target.major
  if (v.minor !== target.minor) return v.minor > target.minor
  return v.patch >= target.patch
}

/**
 * Whether `v` is at least the `major.minor.patch` written in `floor`. An
 * unknown version, or a floor that is not three numbers, is false, the same
 * conservative answer every gate in this file gives.
 */
export function cliVersionAtLeast(v: CliVersion | null, floor: string): boolean {
  if (!v) return false
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(floor.trim())
  if (!match) return false
  return gte(v, { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) })
}

/**
 * `--thinking-display` was introduced in Claude Code 2.1.142 alongside
 * Opus 4.7's "omitted by default" thinking behavior. Older CLIs reject
 * the flag with a parse error, so we gate it. Unknown version → return
 * false so we don't risk crashing the spawn.
 */
export function cliSupportsThinkingDisplay(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 142 })
}

/**
 * Fast mode's headless opt-in. In print mode the CLI reports
 * `fast_mode_disabled_reason: "sdk_opt_in_required"` unless the *flag* settings
 * layer carries `fastMode: true`, which only `--settings` populates (there is
 * no `--fast` flag, and no fast-mode model name the CLI still accepts).
 *
 * 2.1.220 is the floor because it is the oldest binary the opt-in path was
 * confirmed present in, not because 2.1.219 is known to lack it. An unknown
 * settings key is ignored rather than fatal, so the downside of gating too
 * high is only that fast mode stays off.
 */
export function cliSupportsFastMode(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 220 })
}

/**
 * `claudeMdExcludes` in the `--settings` layer, which the plugin uses to keep
 * Claude Code from loading its own copy of an instruction file the system
 * prompt already holds (h #g303). 2.1.239 is the first CHANGELOG entry that
 * names the setting, not a measured floor; an unknown settings key is ignored
 * rather than fatal, so gating too high only keeps the duplicate.
 */
export function cliSupportsClaudeMdExcludes(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 239 })
}

/**
 * `--restricted` (removes the command and code-running built-ins plus
 * WebFetch, confines the file tools to the working directories, refuses
 * bypassPermissions). Claude Code's changelog puts it at 2.1.248; 2.1.258 is
 * the oldest binary on hand whose `--help` was checked and has it, and 2.1.248
 * itself could not be checked, so the gate sits at what was measured. Gating
 * one release line too high costs nothing but the flag; gating too low would
 * hand an older CLI an argument it exits on.
 */
export function cliSupportsRestricted(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 258 })
}

/**
 * `--permission-prompts <host|none>`. Measured absent from 2.1.258's `--help`
 * and present in 2.1.263's, so the introduction is somewhere in between
 * (the changelog says 2.1.259) and the gate again sits at the verified side.
 * Below it the plugin's own `can_use_tool` handler is the only denier, which
 * is why the read-only preset sets `controlRequestBehavior` as well.
 */
export function cliSupportsPermissionPrompts(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 263 })
}

/**
 * `--permission-mode dontAsk`: deny anything not pre-approved, without a
 * prompt. Measured present in 2.1.263, 2.1.280, 2.1.288 and 2.1.293, so the
 * gate sits at the oldest that was checked. (2.1.263 is no longer on this
 * machine, the installer having pruned it; the gate stays where it was
 * measured rather than drifting up with whatever happens to be on disk.) The
 * interactive transport's read-only preset needs it (h #g201): a TUI
 * permission dialog can only be answered with Esc, which ends the whole turn.
 */
export function cliSupportsDontAsk(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 263 })
}

/**
 * The CLI reads `skipDangerousModePermissionPrompt` from the `--settings`
 * layer, so the TUI can run `--dangerously-skip-permissions` without its
 * confirmation dialog. Read out of 2.1.263, 2.1.280, 2.1.288 (h #g210) and
 * 2.1.293, so the gate sits at the oldest that was checked.
 */
export function cliSupportsInteractiveBypass(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 263 })
}

/**
 * `--max-turns`, which `--help` does NOT list on 2.1.293, so the
 * `detectCliSupportsFlag` probe every other help-listed flag uses would always
 * say no and the cap would never be passed. Read out of the 2.1.280 and 2.1.293
 * binaries and run on 2.1.293 (h #g245), so the gate sits at the oldest that
 * was checked. `--max-budget-usd` IS in `--help` and is gated by the probe.
 */
export function cliSupportsMaxTurns(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 280 })
}

/**
 * The newest Claude Code the interactive transport was measured on end to end
 * (h #g205). The PTY reads the TUI's screen and its transcript, and neither is
 * a published contract, so a newer CLI is reported, never refused: the
 * transport exists for the day a new CLI drops `--print`, and refusing
 * unmeasured versions would switch it off exactly then.
 */
export const INTERACTIVE_MEASURED_CLI = "2.1.314"

const INTERACTIVE_MEASURED = { major: 2, minor: 1, patch: 314 }

/** True when `v` is known and newer than `INTERACTIVE_MEASURED_CLI`. */
export function isUnmeasuredInteractiveCli(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, INTERACTIVE_MEASURED) && !(
    v.major === INTERACTIVE_MEASURED.major &&
    v.minor === INTERACTIVE_MEASURED.minor &&
    v.patch === INTERACTIVE_MEASURED.patch
  )
}

const warnedUnmeasuredInteractive = new Set<string>()

/**
 * One WARN per CLI version per process when the interactive transport runs on
 * a Claude Code newer than it was measured on. The turn goes ahead.
 */
export function reportUnmeasuredInteractiveCli(v: CliVersion | null): void {
  if (!v || !isUnmeasuredInteractiveCli(v) || warnedUnmeasuredInteractive.has(v.raw)) return
  warnedUnmeasuredInteractive.add(v.raw)
  log.warn(
    "the interactive transport has not been measured on this Claude Code version; it reads the TUI's screen and transcript, which a new release can change. If a turn hangs or a dialog is not handled, run /claude-code-doctor bundle and report it",
    { cliVersion: v.raw, measuredCli: INTERACTIVE_MEASURED_CLI },
  )
}

/** Test seam. */
export function _resetUnmeasuredInteractiveWarnings(): void {
  warnedUnmeasuredInteractive.clear()
}

/**
 * The live model and effort switch (h #g278): `--effort <level>` at spawn, and
 * the `set_model` and `apply_flag_settings {effortLevel}` control requests.
 * All three run on 2.1.288 and 2.1.314 and are in the 2.1.293 binary, so the
 * gate sits at the oldest that was run. A CLI without `--effort` refuses to
 * start with it, which is why this is a version gate and not a fallback.
 */
export function cliSupportsLiveModelSwitch(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 288 })
}

/**
 * `--resume-session-at <uuid>`, the cut a rewound thread forks at (h #g282).
 * Hidden from `--help`, so the help probe would always say no: a version gate,
 * like `--max-turns`. It is in 2.1.280 (h #g187), but there a cut measured at
 * replay cost (19,625 cache writes); on 2.1.288, 2.1.293 and 2.1.314 it reads
 * the kept turns from the prompt cache (99, 121 and 38 tokens written), so the
 * gate sits at the oldest version measured that way.
 */
export function cliSupportsResumeSessionAt(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 288 })
}

/** 2.1.258 is the oldest verified side_question control protocol, not its introduction date. */
export function cliSupportsSideQuestion(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 258 })
}

/**
 * `--thinking` has been part of Claude Code's CLI since the 2.x line.
 * We require a detected 2.0.0+ before passing it; unknown version → skip
 * to avoid crashing a pre-flag binary. Anyone on the 1.x line should
 * upgrade.
 */
export function cliSupportsThinking(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 0, patch: 0 })
}

/**
 * `claude auth status`, which prints JSON by default and exits 1 when logged
 * out. 2.1.288 is the oldest binary on hand it was run against (2.1.288,
 * 2.1.293 and 2.1.314 all answer it). Below the gate nothing is spawned: a CLI
 * without the `auth` command could read `auth status` as a prompt.
 */
export function cliSupportsAuthStatus(v: CliVersion | null): boolean {
  if (!v) return false
  return gte(v, { major: 2, minor: 1, patch: 288 })
}

/** For tests. */
const flagSupport = new Map<string, Promise<boolean>>()

export type HeadlessSupport = "supported" | "unsupported" | "unknown"
const headlessSupport = new Map<string, Promise<HeadlessSupport>>()

/** A free, input-less parse probe. Never retry a submitted model request. */
export function detectHeadlessSupport(cliPath: string): Promise<HeadlessSupport> {
  const key = `${cliPath}\x00headless`
  const cached = headlessSupport.get(key)
  if (cached) return cached
  let deadlineKill = false
  const promise = (async (): Promise<HeadlessSupport> => {
    try {
      const execution = probeExec(cliPath, [
        "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--help",
      ], { timeout: probeTimeoutMs, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 })
      execution.child.stdin?.end()
      const { stdout } = await execution
      // Empty, garbled or diagnostic output is not proof of removed flags.
      if (!/^\s*Usage:/im.test(stdout) || !/^\s*Options:/im.test(stdout)) return "unknown"
      const flags = ["--print", "--input-format", "--output-format"]
      if (!flags.every((flag) => new RegExp(`^\\s+(?:-[A-Za-z],\\s+)?${flag}(?:\\s|,|$)`, "m").test(stdout))) {
        return "unsupported"
      }
      return stdout.includes("stream-json") ? "supported" : "unknown"
    } catch (error) {
      deadlineKill = killedByDeadline(error)
      const stderr = (error as { stderr?: unknown })?.stderr
      // Accept only a parser's explicit refusal of one of our required flags.
      if (typeof stderr === "string" && /^(?:error: )?(?:unknown|unrecognized|unsupported) option ['"]?--(?:print|input-format|output-format)(?:['"\s]|$)/im.test(stderr)) {
        return "unsupported"
      }
      return "unknown"
    }
  })()
  headlessSupport.set(key, promise)
  forgetDeadlineKill(headlessSupport, key, promise, () => deadlineKill)
  return promise
}

/**
 * Probe whether the binary's own `--help` mentions a flag. For flags with no
 * published version marker (`--plugin-dir`), where an invented semver
 * threshold would be a guess. One `--help` spawn per cliPath+flag, cached for
 * the process lifetime unless our own deadline killed it, in which case the
 * next caller re-probes (`forgetDeadlineKill`: a timed-out probe would
 * otherwise turn the skill bridge off for the whole session). Any failure is
 * false, so the caller skips the flag rather than risking a parse error on
 * spawn. (From @broskees' 68ed142.)
 */
export function detectCliSupportsFlag(cliPath: string, flag: string): Promise<boolean> {
  const key = `${cliPath}\x00${flag}`
  const cached = flagSupport.get(key)
  if (cached) return cached
  let deadlineKill = false
  const promise = (async (): Promise<boolean> => {
    try {
      const execution = probeExec(cliPath, ["--help"], {
        timeout: probeTimeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      })
      // A wrapper may wait for stdin EOF even when asked for help.
      execution.child.stdin?.end()
      const { stdout } = await execution
      return stdout.includes(flag)
    } catch (err) {
      deadlineKill = killedByDeadline(err)
      log.warn("failed to probe claude cli flag support", {
        cliPath,
        flag,
        error: err instanceof Error ? err.message : String(err),
        deadlineKill,
      })
      return false
    }
  })()
  flagSupport.set(key, promise)
  forgetDeadlineKill(flagSupport, key, promise, () => deadlineKill)
  return promise
}

export function _clearCache(): void {
  headlessSupport.clear()
  flagSupport.clear()
  cache.clear()
  deadlineReprobes.clear()
  probeTimeoutMs = PROBE_TIMEOUT_MS
  lastDetected = undefined
}

/** Test-only: what `lastDetectedCliVersion` answers, without a probe. */
export function _setLastDetectedCliVersion(version: string | undefined): void {
  lastDetected = version
}

/** Test-only: forget the consecutive-kill counts without dropping answers. */
export function _resetDeadlineReprobes(): void {
  deadlineReprobes.clear()
}

/** Test-only: a shorter deadline, so the cap can be exercised in milliseconds. */
export function _setProbeTimeoutMs(ms: number): void {
  probeTimeoutMs = ms
}
