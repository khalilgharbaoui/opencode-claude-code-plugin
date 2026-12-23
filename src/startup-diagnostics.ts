import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"

import { describeAccountGroups, resolveAccountGroups } from "./account-groups.js"
import {
  checkClaudeSettings,
  reportClaudeSettingsFindings,
  type ClaudeSettingsInputs,
} from "./claude-settings-check.js"
import { detectCliVersion } from "./cli-version.js"
import { requestedTransport } from "./transport.js"
import { log } from "./logger.js"
import { detectWorktree, mergeOpencodeMcp, opencodeConfigLayers } from "./mcp-bridge.js"
import { resolveReadRuleMapping } from "./read-rules.js"
import {
  isUnknownPreset,
  resolvePermissionPreset,
  summarizePermissionPreset,
  type PermissionPresetSummary,
} from "./permission-presets.js"
import { DEFAULT_PROXY_TOOL_NAMES, type ClaudeCodeProviderSettings } from "./types.js"
import { getOpencodeProjectDirectory, isUsableDirectory } from "./runtime-status.js"

/**
 * One compact status block logged once per process, right after providers are
 * registered. Every field here answers a question that previously cost a live
 * debugging session: which plugin build is loaded, whether the Claude CLI is
 * even reachable, which cwd the spawn will use and why, what is proxied, and
 * how many MCP servers the bridge sees. Keep it cheap and never let it throw:
 * diagnostics must not be able to break provider registration.
 */
export interface StartupDiagnostics {
  plugin: string
  opencode: string
  claudeCli: { path: string; version: string }
  cwd: { resolved: string; source: CwdSource }
  providers: string[]
  accounts: string[]
  /**
   * The resolved `accountGroups` guard as `["<account>=<group>", ...]`, empty
   * when it is unset or nothing in it validated (h #g226). Resolved rather
   * than echoed, so a typo'd entry can never read as if it took effect, which
   * is the same rule `permissionPresets` follows.
   */
  accountGroups: string[]
  proxyTools: string[]
  mcpServers: string[]
  /**
   * `permissionPreset` per provider, `none` where unset, plus the options an
   * applied preset replaced. Per provider rather than first-wins like the
   * fields above: a preset is a safety posture, and two accounts can be
   * configured with different ones, so a single value would name the wrong
   * one for the provider the operator is actually running under.
   */
  permissionPresets: PermissionPresetSummary[]
  /**
   * The transport asked for, as `requestedTransport` resolves it: `transport`
   * first, then the legacy `interactive` flag and its env var. `auto` is a
   * request, not a route: it stays headless until the CLI refuses `--print`,
   * so a spawn's own log line is still what proves which one ran.
   */
  transport: "auto" | "headless" | "interactive" | "invalid"
  /** True when the PTY was requested by either spelling. */
  interactiveTransport: boolean
  /** ExitPlanMode approval routed through opencode's `question` tool. */
  planModeQuestion: boolean
  /**
   * `subagentDispatch`, resolved rather than echoed: `"ask"` only when a
   * provider set exactly that, so a typo can never read as if the form is on
   * (h #g227). `crossGroup` is its account escape hatch.
   */
  subagentDispatch: "ask" | "off"
  subagentDispatchCrossGroup: boolean
  /**
   * Whether opencode's own `read` deny rules are carried onto the Read the
   * CLI runs itself (h #g243), and how many denies that is for this cwd.
   *
   * A COUNT, never the patterns: this block is logged as a NOTICE, which is a
   * level `/claude-code-doctor bundle` prints, and a glob is the operator's
   * own config text rather than anything safe by type. The patterns are in
   * the doctor's own section, which a bundle withholds.
   */
  mapReadRules: boolean
  readRuleDenies: number
  anthropicApiKeyInEnv: boolean
}

/** Which branch of `resolveSpawnCwd` a Claude CLI spawn would take right now. */
export type CwdSource = "configured" | "process" | "captured" | "unresolved"

export interface DiagnosticsProviderEntry {
  name?: string
  options?: Record<string, unknown>
}

let cachedPluginVersion: string | undefined

/** Version of this plugin, read from the package manifest one level up. */
export function pluginVersion(): string {
  if (cachedPluginVersion) return cachedPluginVersion
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const raw = fs.readFileSync(path.join(here, "..", "package.json"), "utf8")
    const version = (JSON.parse(raw) as { version?: unknown }).version
    cachedPluginVersion = typeof version === "string" ? version : "unknown"
  } catch {
    cachedPluginVersion = "unknown"
  }
  return cachedPluginVersion
}

/**
 * Best-effort opencode version from the plugin input. Re-verified on opencode
 * 1.18.5: nothing on the plugin surface carries it. `PluginInput` has no
 * version field, the SDK client's `app` namespace exposes only `log`/`agents`,
 * and the server has no `/version` route. So this probes a couple of plausible
 * shapes for future opencode releases and otherwise returns undefined, leaving
 * the binary probe (`detectOpencodeVersion`) as the fallback. Do not replace it
 * with a `client.app.get()` call — that method does not exist.
 */
export function pickOpencodeVersion(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return undefined
  const app = (input as { app?: unknown }).app
  if (app && typeof app === "object") {
    const version = (app as { version?: unknown }).version
    if (typeof version === "string" && version.length > 0) return version
  }
  const direct = (input as { version?: unknown }).version
  if (typeof direct === "string" && direct.length > 0) return direct
  return undefined
}

const execFileAsync = promisify(execFile)

let opencodeVersionProbe: Promise<string | undefined> | undefined

/**
 * The plugin runs *inside* opencode's process, so `process.execPath` is the
 * opencode binary itself — asking it for `--version` is the only reliable way
 * to name the version, since the plugin API exposes it nowhere (see
 * `pickOpencodeVersion`). Guarded on the basename: when opencode is run from
 * source (`bun run packages/opencode/src/index.ts`) execPath is the Bun binary,
 * and reporting Bun's version as opencode's would be worse than "unknown".
 * Cached, 5s timeout, never throws.
 */
export function detectOpencodeVersion(
  execPath: string = process.execPath,
): Promise<string | undefined> {
  if (opencodeVersionProbe) return opencodeVersionProbe
  opencodeVersionProbe = (async (): Promise<string | undefined> => {
    if (!path.basename(execPath).toLowerCase().includes("opencode")) {
      log.debug("skipping opencode version probe: execPath is not opencode", { execPath })
      return undefined
    }
    try {
      const { stdout } = await execFileAsync(execPath, ["--version"], { timeout: 5000 })
      const match = /\d+\.\d+\.\d+\S*/.exec(stdout.trim())
      return match ? match[0] : undefined
    } catch (err) {
      log.debug("opencode version probe failed", {
        execPath,
        error: err instanceof Error ? err.message : String(err),
      })
      return undefined
    }
  })()
  return opencodeVersionProbe
}

/** Test seam: drop the cached probe so a fresh execPath is honored. */
export function resetOpencodeVersionProbe(): void {
  opencodeVersionProbe = undefined
}

/**
 * Mirror of `resolveSpawnCwd`'s priority order, but reporting *which* branch
 * won. `configured` means `options.cwd` pinned it, `process` is the normal
 * lazy path, `captured` means `process.cwd()` was unusable (macOS GUI launch
 * at `/`) and the captured project directory rescued it — that one is the
 * fingerprint of issue #4.
 */
export function describeSpawnCwd(
  configured: unknown,
  live: string = process.cwd(),
  captured: string | undefined = getOpencodeProjectDirectory(),
): { resolved: string; source: CwdSource } {
  if (typeof configured === "string" && configured.length > 0) {
    return { resolved: configured, source: "configured" }
  }
  if (isUsableDirectory(live)) return { resolved: live, source: "process" }
  if (isUsableDirectory(captured)) return { resolved: captured, source: "captured" }
  return { resolved: live, source: "unresolved" }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === "string")
}

function firstOption(
  providers: Record<string, DiagnosticsProviderEntry>,
  key: string,
): unknown {
  for (const entry of Object.values(providers)) {
    const value = entry?.options?.[key]
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * The proxy tools one provider serves: a read-only preset's filtered list,
 * else `proxyTools`, else the default. The same order `createClaudeCode`
 * resolves, recomputed so nothing here depends on a model having been built.
 */
function resolvedProxyTools(options: Record<string, unknown> | undefined): string[] {
  const settings = (options ?? {}) as ClaudeCodeProviderSettings
  const preset = resolvePermissionPreset(settings, DEFAULT_PROXY_TOOL_NAMES)
  if (preset && !isUnknownPreset(preset)) return [...preset.proxyTools]
  return Array.isArray(settings.proxyTools) ? stringList(settings.proxyTools) : [...DEFAULT_PROXY_TOOL_NAMES]
}

/**
 * What the Claude settings check (h #g354) reads for these providers: every
 * account, the spawn cwd, and the union of the proxy tools any provider serves.
 */
export function claudeSettingsInputsFor(
  providers: Record<string, DiagnosticsProviderEntry>,
): ClaudeSettingsInputs {
  const accounts: string[] = []
  const proxyTools: string[] = []
  for (const entry of Object.values(providers)) {
    const account = entry?.options?.account
    if (typeof account === "string" && account.length > 0 && !accounts.includes(account)) accounts.push(account)
    for (const tool of resolvedProxyTools(entry?.options)) {
      if (!proxyTools.includes(tool)) proxyTools.push(tool)
    }
  }
  return { accounts, proxyTools, cwd: describeSpawnCwd(firstOption(providers, "cwd")).resolved }
}

export function collectStartupDiagnostics(
  providers: Record<string, DiagnosticsProviderEntry>,
  opencodeVersion?: string,
): Omit<StartupDiagnostics, "claudeCli"> & { claudeCliPath: string } {
  const accounts: string[] = []
  for (const entry of Object.values(providers)) {
    const account = entry?.options?.account
    if (typeof account === "string" && account.length > 0) accounts.push(account)
  }

  const cwd = describeSpawnCwd(firstOption(providers, "cwd"))

  let mcpServers: string[] = []
  try {
    // Disk-only view: opencode's runtime MCP status isn't settled at plugin
    // init (servers are still connecting), so the per-turn overlay is not
    // applied here. This is what the bridge would ship on a cold start.
    const hostApi = firstOption(providers, "hostApi") === "v2" ||
      opencodeVersion?.replace(/^v/, "").startsWith("2.") ? "v2" : "v1"
    mcpServers = mergeOpencodeMcp(cwd.resolved, undefined, hostApi).enabledServerNames
  } catch (err) {
    log.debug("startup diagnostics could not read MCP config", {
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // The same resolution a spawn does, for this cwd, so the block says what
  // the next turn will really send. Wrapped like the MCP read above it: a
  // malformed config layer must never be able to break registration.
  const mapReadRules = firstOption(providers, "mapReadRules") !== false
  let readRuleDenies = 0
  if (mapReadRules) {
    try {
      const hostApi = firstOption(providers, "hostApi") === "v2" ? "v2" : "v1"
      readRuleDenies = resolveReadRuleMapping({
        layers: opencodeConfigLayers(cwd.resolved, hostApi),
        hostApi,
        worktree: detectWorktree(cwd.resolved),
        cwd: cwd.resolved,
      }).deny.length
    } catch (err) {
      log.debug("startup diagnostics could not resolve opencode read rules", {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  let transport: StartupDiagnostics["transport"]
  try {
    transport = requestedTransport({
      transport: firstOption(providers, "transport") as never,
      interactive: firstOption(providers, "interactive") as boolean | undefined,
    })
  } catch {
    transport = "invalid"
  }

  return {
    plugin: pluginVersion(),
    opencode: opencodeVersion ?? process.env.OPENCODE_VERSION ?? "unknown",
    claudeCliPath: String(firstOption(providers, "cliPath") ?? "claude"),
    cwd,
    providers: Object.keys(providers),
    accounts,
    // One guard per install, so the first provider that declares one answers
    // for all of them; it is validated against the accounts the expansion
    // produced, which is the same list every provider carries.
    accountGroups: describeAccountGroups(
      resolveAccountGroups(
        firstOption(providers, "accountGroups"),
        stringList(firstOption(providers, "failoverAccounts")),
      ),
    ),
    proxyTools: stringList(firstOption(providers, "proxyTools")),
    mcpServers,
    permissionPresets: Object.entries(providers).map(([name, entry]) =>
      summarizePermissionPreset(name, entry?.options),
    ),
    transport,
    interactiveTransport: transport === "interactive",
    planModeQuestion: firstOption(providers, "planModeQuestion") === true,
    subagentDispatch:
      firstOption(providers, "subagentDispatch") === "ask" ? "ask" : "off",
    subagentDispatchCrossGroup:
      firstOption(providers, "subagentDispatchCrossGroup") === true,
    mapReadRules,
    readRuleDenies,
    anthropicApiKeyInEnv: Boolean(
      process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN,
    ),
  }
}

let logged = false
let lastProviders: Record<string, DiagnosticsProviderEntry> = {}
let lastOpencodeVersion: string | undefined

/**
 * The providers the config hook last registered, so `/claude-code-doctor` can
 * re-run `collectStartupDiagnostics` on demand instead of reporting a snapshot
 * frozen at startup. Kept here rather than in the doctor because this is
 * already the module that owns the shape.
 */
export function lastDiagnosticsProviders(): Record<string, DiagnosticsProviderEntry> {
  return lastProviders
}

export function lastKnownOpencodeVersion(): string | undefined {
  return lastOpencodeVersion
}

/**
 * Emit the startup block once per process. Fire-and-forget: the Claude CLI
 * version probe is async (`claude --version`, 5s timeout, cached), and a slow
 * or missing binary must never delay provider registration.
 */
export function logStartupDiagnostics(
  providers: Record<string, DiagnosticsProviderEntry>,
  opencodeVersion?: string,
): void {
  // Recorded before the once-per-process guard: an account expansion calls
  // this a second time with the real provider set, and the doctor should read
  // that one rather than the pre-expansion view.
  lastProviders = providers
  if (opencodeVersion) lastOpencodeVersion = opencodeVersion
  // Before the once-per-process guard, so the pass after the account
  // expansion reads the accounts' own settings too; each finding is reported
  // once per process however often this runs (h #g354).
  try {
    reportClaudeSettingsFindings(checkClaudeSettings(claudeSettingsInputsFor(providers)))
  } catch (err) {
    log.debug("could not check the claude settings files", {
      error: err instanceof Error ? err.message : String(err),
    })
  }
  if (logged) return
  logged = true
  void (async () => {
    try {
      // Probe the binary only when the plugin input and env gave us nothing,
      // so a future opencode that reports its version costs no spawn.
      const version =
        opencodeVersion ?? process.env.OPENCODE_VERSION ?? (await detectOpencodeVersion())
      const { claudeCliPath, ...rest } = collectStartupDiagnostics(providers, version)
      const cli = await detectCliVersion(claudeCliPath)
      const diagnostics: StartupDiagnostics = {
        ...rest,
        claudeCli: { path: claudeCliPath, version: cli?.raw ?? "not detected" },
      }
      log.notice("claude-code plugin ready", { ...diagnostics })
    } catch (err) {
      log.debug("startup diagnostics failed", {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  })()
}

/** For tests. */
export function _resetStartupDiagnostics(): void {
  logged = false
  lastProviders = {}
  lastOpencodeVersion = undefined
}
