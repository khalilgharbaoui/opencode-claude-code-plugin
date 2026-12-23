/**
 * Claude Code settings that silently do nothing on a proxied tool (h #g354):
 * (a) a PreToolUse / PostToolUse hook whose matcher names the Claude tool, and
 * (b) `sandbox.enabled` beside a proxied bash. Only those two keys are read;
 * the doctor section and the startup WARN, once per finding per process.
 *
 * Usage: npx tsx --test test/claude-settings-check.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  _resetClaudeSettingsReports,
  checkClaudeSettings,
  claudeSettingsFiles,
  findingsFor,
  hookMatcherMatches,
  proxiedToolsFrom,
  reportClaudeSettingsFindings,
  settingsFactsFromText,
  snapshotClaudeSettingsFindings,
} from "../src/claude-settings-check.js"
import { formatClaudeSettingsFindings, withholdFreeText } from "../src/doctor.js"
import { configureLogger, _resetLoggerForTests } from "../src/logger.js"
import { claudeSettingsInputsFor, logStartupDiagnostics, _resetStartupDiagnostics } from "../src/startup-diagnostics.js"
import { DEFAULT_PROXY_TOOL_NAMES } from "../src/types.js"

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "claude-settings-check-"))
  _resetClaudeSettingsReports()
})

afterEach(() => {
  _resetClaudeSettingsReports()
  rmSync(home, { recursive: true, force: true })
})

function writeSettings(file: string, value: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2))
}

function hooks(event: string, ...matchers: (string | undefined)[]) {
  return {
    hooks: {
      [event]: matchers.map((matcher) => ({
        ...(matcher === undefined ? {} : { matcher }),
        hooks: [{ type: "command", command: "echo secret-command-text" }],
      })),
    },
  }
}

async function captureLogs(fn: () => unknown): Promise<string[]> {
  const lines: string[] = []
  const original = console.error
  console.error = (line: unknown) => {
    lines.push(String(line))
  }
  try {
    _resetLoggerForTests()
    configureLogger({ mode: "debug", level: "debug" })
    await fn()
  } finally {
    console.error = original
    _resetLoggerForTests()
  }
  return lines
}

test("hookMatcherMatches follows Claude Code's rules: all, an exact name list, else a regex", () => {
  assert.equal(hookMatcherMatches("", "Bash"), true)
  assert.equal(hookMatcherMatches("*", "mcp__opencode_proxy__bash"), true)
  assert.equal(hookMatcherMatches("Bash", "Bash"), true)
  assert.equal(hookMatcherMatches("Bash", "mcp__opencode_proxy__bash"), false, "case-sensitive, exact")
  assert.equal(hookMatcherMatches("Edit|Write", "Write"), true)
  assert.equal(hookMatcherMatches("Edit|Write", "WriteFile"), false)
  assert.equal(hookMatcherMatches("Notebook.*", "NotebookEdit"), true)
  assert.equal(hookMatcherMatches("mcp__opencode_proxy__.*", "mcp__opencode_proxy__bash"), true)
  assert.equal(hookMatcherMatches("(", "Bash"), false, "a regex that does not compile matches nothing")
})

test("only the two keys are read, comments and trailing commas allowed, junk ignored", () => {
  const facts = settingsFactsFromText(`{
    // a comment
    "env": { "ANTHROPIC_API_KEY": "sk-ant-not-read" },
    "hooks": {
      "PreToolUse": [{ "matcher": "Bash", "hooks": [] }, { "hooks": [] }, "junk"],
      "PostToolUse": [{ "matcher": 3 }],
      "Stop": [{ "matcher": "Bash" }],
    },
    "sandbox": { "enabled": true },
  }`)
  assert.deepEqual(facts, {
    matchers: [
      { event: "PreToolUse", matcher: "Bash" },
      { event: "PreToolUse", matcher: "" },
      { event: "PostToolUse", matcher: "" },
    ],
    sandboxEnabled: true,
  })
  assert.deepEqual(settingsFactsFromText("not json"), { matchers: [], sandboxEnabled: false })
  assert.deepEqual(settingsFactsFromText('{"sandbox": {"enabled": "yes"}}').sandboxEnabled, false)
})

test("a matcher naming a proxied Claude tool is a finding; one that also covers the proxy name is not", () => {
  const proxied = proxiedToolsFrom(DEFAULT_PROXY_TOOL_NAMES)
  assert.deepEqual(proxied, ["bash", "edit", "write", "webfetch", "task"])
  const facts = {
    matchers: [
      { event: "PreToolUse" as const, matcher: "Bash" },
      { event: "PostToolUse" as const, matcher: "Edit|MultiEdit|Write" },
      { event: "PreToolUse" as const, matcher: "Bash|mcp__opencode_proxy__bash" },
      { event: "PreToolUse" as const, matcher: "" },
      { event: "PreToolUse" as const, matcher: "Read" },
      { event: "PreToolUse" as const, matcher: "Task" },
    ],
    sandboxEnabled: false,
  }
  const findings = findingsFor("~/.claude/settings.json", facts, proxied)
  assert.deepEqual(
    findings.map((finding) => finding.kind === "hook-matcher" && [finding.matcher, finding.tool, finding.spelling]),
    [
      ["Bash", "Bash", "mcp__opencode_proxy__bash"],
      ["Edit|MultiEdit|Write", "Edit", "mcp__opencode_proxy__edit"],
      ["Edit|MultiEdit|Write", "Write", "mcp__opencode_proxy__write"],
      ["Task", "Task", "mcp__opencode_proxy__task|mcp__opencode_proxy__task_batch"],
    ],
  )
  // Bash not proxied: its matcher is fine.
  assert.deepEqual(findingsFor("x", facts, ["webfetch"]), [])
})

test("sandbox.enabled is a finding only while bash is proxied", () => {
  const facts = { matchers: [], sandboxEnabled: true }
  assert.deepEqual(findingsFor("~/.claude/settings.json", facts, ["bash"]), [
    { kind: "sandbox", path: "~/.claude/settings.json", proxyTool: "mcp__opencode_proxy__bash" },
  ])
  assert.deepEqual(findingsFor("~/.claude/settings.json", facts, ["edit", "write"]), [])
})

test("the files read: user, CLAUDE_CONFIG_DIR, each account's config dir and the project's two", () => {
  const files = claudeSettingsFiles({
    accounts: ["default", "work"],
    cwd: "/repo",
    proxyTools: [],
    home,
    env: { CLAUDE_CONFIG_DIR: join(home, ".claude"), HOME: home },
  })
  assert.equal(files[0], join(home, ".claude", "settings.json"))
  assert.equal(files.filter((file) => file === join(home, ".claude", "settings.json")).length, 1, "no duplicates")
  assert.ok(files.some((file) => file.endsWith(join(".claude-work", "settings.json"))))
  assert.ok(files.includes(join("/repo", ".claude", "settings.json")))
  assert.ok(files.includes(join("/repo", ".claude", "settings.local.json")))
})

// h #g361: every account's settings.json is a link to ~/.claude/settings.json,
// so one matcher was reported once per account. `configDir` stands in for an
// account's directory, which `accountConfigDirPath` takes from $HOME.
function findingPaths(configDir: string): string[] {
  return checkClaudeSettings({
    accounts: [],
    proxyTools: ["Bash"],
    home,
    env: { CLAUDE_CONFIG_DIR: configDir },
  }).map((finding) => finding.path)
}

test("a settings file reached by a second path is reported once, under the first", (t) => {
  const shared = join(home, ".claude", "settings.json")
  writeSettings(shared, hooks("PreToolUse", "Bash"))
  const account = join(home, ".claude-work")
  mkdirSync(account)
  const linked = join(account, "settings.json")
  const first = join("~", ".claude", "settings.json")

  linkSync(shared, linked)
  assert.deepEqual(findingPaths(account), [first], "a hard link")
  rmSync(linked)

  // A copy is a file of its own: that account reads it, and it has to be fixed itself.
  copyFileSync(shared, linked)
  assert.deepEqual(findingPaths(account), [first, join("~", ".claude-work", "settings.json")], "a copy")
  rmSync(linked)

  try {
    symlinkSync(shared, linked, "file")
  } catch {
    t.diagnostic("this machine refuses file symlinks")
    return
  }
  assert.deepEqual(findingPaths(account), [first], "a symlink")
})

test("a settings path that does not resolve is kept as it is, and a dangling link never throws", (t) => {
  const account = join(home, ".claude-work")
  mkdirSync(account)
  try {
    symlinkSync(join(home, "missing.json"), join(account, "settings.json"), "file")
  } catch {
    t.diagnostic("this machine refuses file symlinks")
    return
  }
  const inputs = { accounts: [], proxyTools: ["Bash"], home, env: { CLAUDE_CONFIG_DIR: account } }
  assert.deepEqual(claudeSettingsFiles(inputs), [
    join(home, ".claude", "settings.json"),
    join(account, "settings.json"),
  ])
  assert.deepEqual(checkClaudeSettings(inputs), [])
})

test("checkClaudeSettings reads real files, shows home as ~, and reads nothing with nothing proxied", () => {
  const project = join(home, "repo")
  writeSettings(join(home, ".claude", "settings.json"), hooks("PreToolUse", "Bash"))
  writeSettings(join(project, ".claude", "settings.local.json"), { sandbox: { enabled: true } })
  writeSettings(join(project, ".claude", "settings.json"), "{ broken")
  const findings = checkClaudeSettings({ accounts: [], cwd: project, proxyTools: ["Bash"], home, env: {} })
  assert.deepEqual(findings, [
    {
      kind: "hook-matcher",
      path: join("~", ".claude", "settings.json"),
      event: "PreToolUse",
      matcher: "Bash",
      tool: "Bash",
      proxyTool: "mcp__opencode_proxy__bash",
      spelling: "mcp__opencode_proxy__bash",
    },
    { kind: "sandbox", path: join("~", "repo", ".claude", "settings.local.json"), proxyTool: "mcp__opencode_proxy__bash" },
  ])
  assert.deepEqual(checkClaudeSettings({ accounts: [], cwd: project, proxyTools: [], home, env: {} }), [])
})

test("one WARN per finding per process, nothing else from the file, two constant texts", async () => {
  const findings = findingsFor(
    "~/.claude/settings.json",
    { matchers: [{ event: "PreToolUse", matcher: "Bash" }], sandboxEnabled: true },
    ["bash"],
  )
  const lines = await captureLogs(() => {
    reportClaudeSettingsFindings(findings)
    reportClaudeSettingsFindings(findings)
  })
  const warns = lines.filter((line) => /WARN/.test(line))
  assert.equal(warns.length, 2, warns.join("\n"))
  assert.match(warns[0]!, /hook matcher names a tool this plugin proxies/)
  assert.match(warns[0]!, /"event":"PreToolUse","matcher":"Bash","tool":"Bash","proxyTool":"mcp__opencode_proxy__bash"/)
  assert.match(warns[1]!, /sandbox\.enabled in Claude Code settings does not cover the proxied bash/)
  assert.equal(snapshotClaudeSettingsFindings().length, 2)
})

test("the startup pass reads the providers' resolved proxy lists, a read-only preset's included", async () => {
  const project = join(home, "repo")
  writeSettings(join(project, ".claude", "settings.json"), {
    ...hooks("PostToolUse", "Write|Bash"),
    sandbox: { enabled: true },
  })
  const inputs = claudeSettingsInputsFor({
    "claude-code": { options: { cwd: project, permissionPreset: "read-only" } },
  })
  assert.deepEqual(inputs.proxyTools, [], "the read-only preset serves none of the five")
  assert.deepEqual(checkClaudeSettings({ ...inputs, home, env: {} }), [])

  const defaults = claudeSettingsInputsFor({ "claude-code": { options: { cwd: project } } })
  assert.deepEqual(defaults.proxyTools, [...DEFAULT_PROXY_TOOL_NAMES])

  // The startup pass reads the real home directory's settings, so point it at the scratch one.
  const saved = { HOME: process.env.HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR }
  process.env.HOME = home
  delete process.env.CLAUDE_CONFIG_DIR
  _resetStartupDiagnostics()
  let lines: string[] = []
  try {
    lines = await captureLogs(() =>
      logStartupDiagnostics({ "claude-code": { options: { cwd: project, proxyTools: ["Bash"] } } }, "1.19.4"),
    )
  } finally {
    process.env.HOME = saved.HOME
    if (saved.CLAUDE_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved.CLAUDE_CONFIG_DIR
  }
  const warns = lines.filter((line) => /WARN/.test(line) && /mcp__opencode_proxy__/.test(line))
  assert.equal(warns.length, 2, "the matcher and the sandbox")
  assert.ok(warns.every((line) => !/echo secret-command-text/.test(line)), "nothing but the two keys")
  _resetStartupDiagnostics()
})

test("the doctor section names the file, matcher and spelling, and a bundle withholds the matcher", () => {
  const findings = findingsFor(
    "~/.claude/settings.json",
    { matchers: [{ event: "PreToolUse", matcher: "Bash" }], sandboxEnabled: true },
    ["bash"],
  )
  const text = formatClaudeSettingsFindings(findings).join("\n")
  assert.match(text, /\| `~\/\.claude\/settings\.json` \| PreToolUse \| `Bash` \| Bash \| `mcp__opencode_proxy__bash` \|/)
  assert.match(text, /`sandbox\.enabled` is set in `~\/\.claude\/settings\.json`/)
  const withheld = withholdFreeText({
    mcpServerErrors: [],
    pluginLoadFailures: [],
    hookFailures: [],
    readRules: undefined,
    claudeSettings: findings,
  } as never) as unknown as { claudeSettings: typeof findings }
  const hook = withheld.claudeSettings.find((finding) => finding.kind === "hook-matcher")
  assert.equal(hook?.kind === "hook-matcher" && hook.matcher, "[redacted, 4 chars]")
})
