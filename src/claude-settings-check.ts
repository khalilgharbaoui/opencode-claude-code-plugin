/**
 * Claude Code settings that silently stop working once a tool is proxied
 * (h #g354, from h #g241).
 *
 * A proxied tool is Claude Code's own tool disallowed (`--disallowedTools
 * Bash`) and an MCP tool served in its place (`mcp__opencode_proxy__bash`),
 * which runs in opencode. Two settings an operator writes for Claude Code's
 * own tool then do nothing, with no sign of it:
 *
 *   (a) a `PreToolUse` / `PostToolUse` hook whose matcher names the Claude
 *       tool. Measured on 2.1.293 (h #g241): matcher `Bash` did not fire on a
 *       proxied bash, `mcp__opencode_proxy__bash` did.
 *   (b) `sandbox.enabled`, which sandboxes Claude Code's own Bash. The proxied
 *       bash runs in opencode, outside it.
 *
 * Which files: the user settings (`~/.claude/settings.json`, and
 * `$CLAUDE_CONFIG_DIR/settings.json` when that is set), each configured
 * account's config dir, and the project's `.claude/settings.json` and
 * `.claude/settings.local.json` in the spawn's working directory. Only two
 * keys are ever read, `hooks.{PreToolUse,PostToolUse}[].matcher` and
 * `sandbox.enabled`; nothing else in a file is kept, logged or printed.
 * One file reached by several paths is read once, under the first (h #g361).
 *
 * Pure apart from the reads and the WARNs, never throws.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, sep } from "node:path"
import { parse as parseJsonc } from "jsonc-parser"
import { accountConfigDirPath } from "./accounts.js"
import { log } from "./logger.js"

/** The hook events whose matcher names a tool and that a proxied call can skip. */
export const TOOL_HOOK_EVENTS = ["PreToolUse", "PostToolUse"] as const
export type ToolHookEvent = (typeof TOOL_HOOK_EVENTS)[number]

const PROXY_PREFIX = "mcp__opencode_proxy__"

/**
 * Per proxy tool, the Claude Code tools it replaces (`disallowedToolFlags`'
 * map) and the proxy names a matcher has to name instead. `Task` is the
 * subagent tool's older name, which a matcher may still spell.
 */
const PROXIED: Record<string, { claude: string[]; proxy: string[] }> = {
  bash: { claude: ["Bash"], proxy: ["bash"] },
  edit: { claude: ["Edit", "MultiEdit"], proxy: ["edit"] },
  write: { claude: ["Write"], proxy: ["write"] },
  webfetch: { claude: ["WebFetch"], proxy: ["webfetch"] },
  task: { claude: ["Agent", "Task"], proxy: ["task", "task_batch"] },
  question: { claude: ["AskUserQuestion"], proxy: ["question"] },
}

/** What one settings file says, those two keys only. */
export interface ClaudeSettingsFacts {
  matchers: { event: ToolHookEvent; matcher: string }[]
  sandboxEnabled: boolean
}

export type ClaudeSettingsFinding =
  | {
      kind: "hook-matcher"
      /** The settings file, home as `~`. */
      path: string
      event: ToolHookEvent
      matcher: string
      /** The Claude Code tool the matcher names, which never runs. */
      tool: string
      /** The proxy tool's full MCP name, which the matcher has to name. */
      proxyTool: string
      /** Every MCP name the matcher should cover, `|`-joined, for the doctor. */
      spelling: string
    }
  | { kind: "sandbox"; path: string; proxyTool: string }

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Read the two keys out of a settings file's text. Never throws. */
export function settingsFactsFromText(text: string): ClaudeSettingsFacts {
  const facts: ClaudeSettingsFacts = { matchers: [], sandboxEnabled: false }
  let parsed: unknown
  try {
    parsed = parseJsonc(text, [], { allowTrailingComma: true })
  } catch {
    return facts
  }
  if (!isObject(parsed)) return facts
  const hooks = parsed.hooks
  if (isObject(hooks)) {
    for (const event of TOOL_HOOK_EVENTS) {
      const groups = hooks[event]
      if (!Array.isArray(groups)) continue
      for (const group of groups) {
        if (!isObject(group)) continue
        const matcher = typeof group.matcher === "string" ? group.matcher : ""
        facts.matchers.push({ event, matcher })
      }
    }
  }
  const sandbox = parsed.sandbox
  facts.sandboxEnabled = isObject(sandbox) && sandbox.enabled === true
  return facts
}

/**
 * Whether Claude Code would run a hook with `matcher` for `toolName`, as its
 * hooks reference describes it: empty or `*` matches every tool, a plain
 * name list (`Edit|Write`) matches exactly, anything else is a regex. A regex
 * that does not compile matches nothing here.
 */
export function hookMatcherMatches(matcher: string, toolName: string): boolean {
  const trimmed = matcher.trim()
  if (trimmed === "" || trimmed === "*") return true
  if (/^[A-Za-z0-9_|]+$/.test(trimmed)) return trimmed.split("|").includes(toolName)
  try {
    return new RegExp(trimmed).test(toolName)
  } catch {
    return false
  }
}

/** The proxy tool names a resolved `proxyTools` list serves, lowercased. */
export function proxiedToolsFrom(proxyTools: readonly string[]): string[] {
  const out: string[] = []
  for (const name of proxyTools) {
    const key = name.toLowerCase()
    if (Object.hasOwn(PROXIED, key) && !out.includes(key)) out.push(key)
  }
  return out
}

/** The findings one file's facts give against the proxied tools. Pure. */
export function findingsFor(
  path: string,
  facts: ClaudeSettingsFacts,
  proxied: readonly string[],
): ClaudeSettingsFinding[] {
  const findings: ClaudeSettingsFinding[] = []
  for (const { event, matcher } of facts.matchers) {
    for (const key of proxied) {
      const entry = PROXIED[key]!
      const proxyNames = entry.proxy.map((name) => `${PROXY_PREFIX}${name}`)
      // A matcher that also covers the proxy name fires on the proxied call.
      if (proxyNames.some((name) => hookMatcherMatches(matcher, name))) continue
      const tool = entry.claude.find((name) => hookMatcherMatches(matcher, name))
      if (!tool) continue
      findings.push({
        kind: "hook-matcher",
        path,
        event,
        matcher,
        tool,
        proxyTool: proxyNames[0]!,
        spelling: proxyNames.join("|"),
      })
    }
  }
  if (facts.sandboxEnabled && proxied.includes("bash")) {
    findings.push({ kind: "sandbox", path, proxyTool: `${PROXY_PREFIX}bash` })
  }
  return findings
}

/** A path with the home directory written as `~`. */
function displayPath(file: string, home: string): string {
  return home && (file === home || file.startsWith(`${home}${sep}`)) ? `~${file.slice(home.length)}` : file
}

export interface ClaudeSettingsInputs {
  /** Configured account names; `default` and unknown names add no directory. */
  accounts: readonly string[]
  /** The spawn's working directory, whose `.claude/` holds the project settings. */
  cwd?: string
  /** The proxy tool names in effect, as `proxyTools` lists them. */
  proxyTools: readonly string[]
  home?: string
  env?: Record<string, string | undefined>
}

/**
 * What makes two paths the same file. Every account's `settings.json` is a
 * link to `~/.claude/settings.json` (`ensureSharedCapabilities`): a symlink,
 * or on Windows without Developer Mode a hard link, which only the file's
 * device and inode show. Size and modification time are part of that key, so
 * a file system that reuses inode numbers cannot hide a different file. The
 * last Windows fallback is a copy: a file of its own, which that account reads
 * and which has to be edited itself, so it is reported on its own. A path that
 * does not resolve is its own identity.
 */
function fileIdentities(file: string): string[] {
  try {
    const real = realpathSync(file)
    const { dev, ino, size, mtimeNs } = statSync(real, { bigint: true })
    return ino === 0n ? [real] : [real, `inode\x00${dev}\x00${ino}\x00${size}\x00${mtimeNs}`]
  } catch {
    return [file]
  }
}

/** The settings files to read, in order, each file once under its first path. */
export function claudeSettingsFiles(inputs: ClaudeSettingsInputs): string[] {
  const home = inputs.home ?? homedir()
  const env = inputs.env ?? process.env
  const files: string[] = []
  const seen = new Set<string>()
  const add = (file: string) => {
    const identities = fileIdentities(file)
    if (!identities.some((identity) => seen.has(identity))) files.push(file)
    for (const identity of identities) seen.add(identity)
  }
  add(join(home, ".claude", "settings.json"))
  if (env.CLAUDE_CONFIG_DIR) add(join(env.CLAUDE_CONFIG_DIR, "settings.json"))
  for (const account of inputs.accounts) {
    const dir = accountConfigDirPath(account)
    if (dir) add(join(dir, "settings.json"))
  }
  if (inputs.cwd) {
    add(join(inputs.cwd, ".claude", "settings.json"))
    add(join(inputs.cwd, ".claude", "settings.local.json"))
  }
  return files
}

/** Read every settings file and return what silently does not apply. Never throws. */
export function checkClaudeSettings(inputs: ClaudeSettingsInputs): ClaudeSettingsFinding[] {
  const proxied = proxiedToolsFrom(inputs.proxyTools)
  if (proxied.length === 0) return []
  const home = inputs.home ?? homedir()
  const findings: ClaudeSettingsFinding[] = []
  for (const file of claudeSettingsFiles(inputs)) {
    let text: string
    try {
      if (!existsSync(file)) continue
      text = readFileSync(file, "utf8")
    } catch {
      continue
    }
    findings.push(...findingsFor(displayPath(file, home), settingsFactsFromText(text), proxied))
  }
  return findings
}

const reported = new Set<string>()
let lastFindings: ClaudeSettingsFinding[] = []

function findingKey(finding: ClaudeSettingsFinding): string {
  return finding.kind === "sandbox"
    ? `sandbox\x00${finding.path}`
    : `hook\x00${finding.path}\x00${finding.event}\x00${finding.matcher}\x00${finding.proxyTool}`
}

/**
 * WARN once per finding per process. The two texts are constants, so the
 * logger's once-per-text toast rule (h #g193) raises at most one toast per
 * kind however many matchers a machine has; the log keeps one line each.
 */
export function reportClaudeSettingsFindings(findings: readonly ClaudeSettingsFinding[]): void {
  lastFindings = [...findings]
  for (const finding of findings) {
    const key = findingKey(finding)
    if (reported.has(key)) continue
    reported.add(key)
    if (finding.kind === "hook-matcher") {
      log.warn(
        "a Claude Code hook matcher names a tool this plugin proxies, so the hook never runs on it; match the mcp__opencode_proxy__ name instead (/claude-code-doctor lists which)",
        {
          path: finding.path,
          event: finding.event,
          matcher: finding.matcher,
          tool: finding.tool,
          proxyTool: finding.proxyTool,
        },
      )
    } else {
      log.warn(
        "sandbox.enabled in Claude Code settings does not cover the proxied bash, which runs in opencode outside Claude Code's sandbox (/claude-code-doctor has the detail)",
        { path: finding.path, proxyTool: finding.proxyTool },
      )
    }
  }
}

/** What the last check found, for the doctor when it does not read again. */
export function snapshotClaudeSettingsFindings(): ClaudeSettingsFinding[] {
  return [...lastFindings]
}

/** Test-only. */
export function _resetClaudeSettingsReports(): void {
  reported.clear()
  lastFindings = []
}
