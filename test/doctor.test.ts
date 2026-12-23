/**
 * `/claude-code-doctor`: the pure report formatter against a fixed report, the
 * command-registration guard, the parser, the loopback auth self-check, and
 * the strip that keeps the whole exchange out of a rebuilt transcript.
 *
 * Usage: npx tsx --test test/doctor.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  DOCTOR_COMMAND,
  DOCTOR_MARKER,
  checkProxyAuth,
  formatApiCredits,
  formatDoctorReport,
  formatModelCatalog,
  parseDoctorCommand,
  parseDoctorCommandContent,
  withholdFreeText,
  type DoctorReport,
} from "../src/doctor.js"
import {
  PLAN_USAGE_MAX_CHARS,
  parsePlanUsage,
  wantsPlanUsage,
  fetchPlanUsage,
} from "../src/plan-usage.js"
import { EventEmitter } from "node:events"
import { registerDoctorCommand } from "../src/index.js"
import { filterSideQuestionHistory } from "../src/message-builder.js"
import {
  deleteActiveProcess,
  describeSessionKey,
  setActiveProcess,
  snapshotActiveProcesses,
} from "../src/session-manager.js"
import { buildTurnModel, CALIBRATION_PRIOR_RESIDUALS, MIN_TURN_SAMPLES } from "../src/turn-model.js"

/** 2026-09-22 20:56 local, the shape of the stale process that started #g192. */
const LOADED_AT = new Date(2026, 8, 22, 20, 56).getTime()

const report: DoctorReport = {
  plugin: "0.18.3",
  build: {
    loaded: {
      version: "0.18.3",
      entryPath: "/Users/you/code/plugin/dist/index.js",
      mtimeMs: 1_000,
      size: 100,
      loadedAt: LOADED_AT,
    },
    onDisk: { version: "0.18.3", mtimeMs: 1_000, size: 100 },
    stale: null,
    verdict: "current",
  },
  opencode: "1.18.29",
  claudeCli: { path: "/usr/local/bin/claude", version: "2.1.263 (Claude Code)" },
  cwd: { resolved: "/Users/you/code/app", source: "process" },
  providers: ["claude-code-default", "claude-code-work"],
  accounts: ["default", "work"],
  accountGroups: ["work=work"],
  proxyTools: ["Bash", "Edit", "Write", "WebFetch", "Task"],
  mcpServers: ["github"],
  permissionPresets: [
    { provider: "claude-code-default", preset: "none", applied: false, overrides: [] },
    {
      provider: "claude-code-work",
      preset: "read-only",
      applied: true,
      overrides: ["skipPermissions: forced to false; the CLI exits with ..."],
    },
  ],
  transport: "headless",
  transportInUse: "headless",
  planModeQuestion: false,
  turnStats: true,
  anthropicApiKeyInEnv: false,
  processes: [
    {
      sessionKey: "/Users/you/code/app::claude-opus-5::full::ses_abc::context=[]",
      session: "ses_abc",
      model: "claude-opus-5",
      compaction: false,
      pid: 4242,
      inFlight: true,
      ageMs: 125_000,
      effort: "high",
      attached: true,
      transport: "headless",
      proxyUrl: "http://127.0.0.1:51234/mcp",
      lastStderr: "warning: something happened\n",
    },
  ],
  pendingCalls: [
    { sessionKey: "sk", toolCallId: "call_1", toolName: "task", ageMs: 30_000, deadlineMs: 3_600_000, emitted: true, channelClosed: false },
  ],
  proxyServers: [{ url: "http://127.0.0.1:51234/mcp", auth: { status: "ok", code: 401 } }],
  readRules: undefined,
  mcpServerErrors: [],
  pluginLoadFailures: [],
  hookFailures: [],
  planUsage: { status: "not-requested" },
  backgroundSubagents: { gate: undefined, ledgers: [] },
  budgets: { warnAt: [], subagentDefaults: {}, sessions: [] },
}

test("the enableTodoTools row says when opencode's environment decides instead (h #g260)", () => {
  // A report built without the field (an older fixture) prints no row at all.
  assert.ok(!formatDoctorReport(report).includes("enableTodoTools"))
  assert.ok(
    formatDoctorReport({ ...report, todoTools: { option: true, envSet: false } }).includes(
      "| enableTodoTools | true |",
    ),
  )
  const overridden = formatDoctorReport({ ...report, todoTools: { option: false, envSet: true } })
  assert.ok(
    overridden.includes(
      "| enableTodoTools | false (CLAUDE_CODE_ENABLE_TODO_TOOLS is set in opencode's environment and decides) |",
    ),
  )
})

test("the report names every field a bug report needs, and nothing secret", () => {
  const text = formatDoctorReport(report)
  assert.ok(text.startsWith(DOCTOR_MARKER), "must lead with the strippable marker")

  for (const expected of [
    "| plugin | 0.18.3 |",
    "| plugin build | 0.18.3, loaded 2026-09-22 20:56, current |",
    "| opencode | 1.18.29 |",
    "| claude CLI | `/usr/local/bin/claude` (2.1.263 (Claude Code)) |",
    "| cwd | `/Users/you/code/app` (process) |",
    "| providers | claude-code-default, claude-code-work |",
    "| accounts | default, work |",
    "| proxyTools | Bash, Edit, Write, WebFetch, Task |",
    "| MCP servers (on disk) | github |",
    "| permissionPreset | claude-code-default: none, claude-code-work: read-only |",
    "| transport | headless; this conversation: headless |",
    "| turnStats | true |",
    "| ANTHROPIC_API_KEY in env | no |",
    "| ses_abc | claude-opus-5 | headless | 4242 | yes | 2m | high |",
    "| task | `call_1` | 30.0s | 1h 0m |",
    "| http://127.0.0.1:51234/mcp | 401, good |",
    "warning: something happened",
  ]) {
    assert.ok(text.includes(expected), `report is missing: ${expected}`)
  }

  // Nothing that identifies a credential may appear, by value or by name.
  assert.equal(/authToken|bearer|sk-ant|Authorization/i.test(text), false)
})

// --- the plugin build row -------------------------------------------------

// The row the operator reads when a fix they installed is not taking effect.
// It is built from an unthrottled read that marks no session (`describe`), so
// running the doctor can never consume the note a conversation is owed; that
// half is asserted in test/stale-build.test.ts, which owns the watch.
test("the plugin build row names the verdict, and never the entry file", () => {
  const stale = (over: Partial<DoctorReport["build"]>): string =>
    formatDoctorReport({ ...report, build: { ...report.build, ...over } })

  assert.ok(
    stale({
      onDisk: { version: "0.36.5", mtimeMs: 2_000, size: 120 },
      stale: {
        kind: "version",
        loadedVersion: "0.18.3",
        onDiskVersion: "0.36.5",
        loadedAt: LOADED_AT,
      },
      verdict: "version",
    }).includes(
      "| plugin build | 0.18.3, loaded 2026-09-22 20:56; on disk 0.36.5. Restart opencode to run it |",
    ),
  )

  const rebuiltAt = new Date(2026, 9, 3, 14, 21).getTime()
  assert.ok(
    stale({
      onDisk: { version: "0.18.3", mtimeMs: rebuiltAt, size: 120 },
      stale: {
        kind: "rebuilt",
        loadedVersion: "0.18.3",
        onDiskVersion: "0.18.3",
        loadedAt: LOADED_AT,
        rebuiltAt,
      },
      verdict: "rebuilt",
    }).includes("the same version was rebuilt on disk at 2026-10-03 14:21. Restart opencode"),
  )

  // A disk we could not read is its own answer. It must never read as stale
  // (a deleted package cache is not evidence of anything) and must never read
  // as current either.
  const unreadable = stale({ onDisk: undefined, stale: null, verdict: "unreadable" })
  assert.ok(unreadable.includes("the build on disk could not be read"))
  assert.equal(unreadable.includes("Restart opencode"), false)

  // No path in any of the four, so a bundle has nothing new to redact.
  for (const text of [formatDoctorReport(report), unreadable]) {
    assert.equal(text.includes("dist/index.js"), false)
  }
})

// --- background subagents ------------------------------------------------

test("background subagents: not read yet is an answer, not a no", () => {
  const text = formatDoctorReport(report)
  assert.ok(text.includes("**Background subagents**"), text)
  assert.ok(text.includes("Not read yet this process"), text)
  // A gate nobody has read must never print as if the host refused.
  assert.equal(text.includes("| `background` offered to Claude | no |"), false)
  assert.ok(
    text.includes("No background task has been collected or cancelled by this process."),
    text,
  )
})

test("an unsupported 1.x host is told the flag is opencode's, not the plugin's", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: { supported: false, hostApi: "v1", registryResolved: true, at: Date.now() - 5_000 },
      ledgers: [],
    },
  })
  assert.ok(text.includes("| `background` offered to Claude | no |"), text)
  assert.ok(text.includes("| `task_status` / `task_cancel` | not registered |"), text)
  assert.ok(text.includes("| decided from | opencode's live `task` schema |"), text)
  assert.ok(text.includes("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true"), text)
  assert.ok(text.includes("restart"), "the variable is read at opencode's own startup")
})

// A registry that never answered is not the same as a host that said no, and
// the difference is exactly what an operator needs to debug it.
test("a registry that did not answer says so rather than blaming the host", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: { supported: false, hostApi: "v1", registryResolved: false, at: Date.now() },
      ledgers: [],
    },
  })
  assert.ok(text.includes("did not answer"), text)
})

test("on opencode 2.3 the report says every subagent runs in the background (h #g321)", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: {
        supported: true,
        hostApi: "v2",
        registryResolved: true,
        everyDispatch: true,
        hostVersion: "2.3.2",
        at: Date.now(),
      },
      ledgers: [],
    },
  })
  assert.ok(text.includes("| every subagent runs in the background | yes (opencode 2.3.0 and later) |"), text)
  assert.ok(text.includes("| `background` offered to Claude | no (there is no foreground dispatch to choose) |"), text)
  assert.ok(text.includes("| `task_status` / `task_cancel` | registered |"), text)
  assert.ok(text.includes("| opencode version | 2.3.2 |"), text)
  assert.ok(text.includes("2.3.0 and later run every subagent in the background"), text)
  assert.equal(text.includes("unconditionally"), false)
  assert.equal(text.includes("| `background` offered to Claude | yes |"), false)
})

test("on opencode 2 the report says the registry is not consulted", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: { supported: true, hostApi: "v2", registryResolved: false, at: Date.now() },
      ledgers: [],
    },
  })
  assert.ok(text.includes("| opencode API | v2 |"), text)
  assert.ok(text.includes("| `background` offered to Claude | yes |"), text)
  assert.ok(text.includes("unconditionally"), text)
  // The 1.x env-var advice must never appear on a host that has no such flag.
  assert.equal(text.includes("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS"), false)
})

test("collected and cancelled tasks are listed per opencode session", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: { supported: true, hostApi: "v1", registryResolved: true, at: Date.now() },
      ledgers: [
        {
          sessionKey: "/Users/you/code/app::claude-opus-5::full::ses_abc::context=[]",
          collected: ["ses_child1"],
          cancelled: ["ses_child2"],
        },
        // A key with nothing on it must not take a row.
        { sessionKey: "/x::m::full::ses_empty::context=[]", collected: [], cancelled: [] },
      ],
    },
  })
  assert.ok(text.includes("| ses_abc | ses_child1 | ses_child2 |"), text)
  assert.equal(text.includes("ses_empty"), false)
})

test("the running count leads the background section", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: { supported: true, hostApi: "v1", registryResolved: true, at: Date.now() },
      ledgers: [],
      running: { running: 2, started: 5, unreadable: 0 },
    },
  })
  const section = text.slice(text.indexOf("**Background subagents**"))
  const firstLine = section.split("\n").filter(Boolean)[1]
  assert.equal(firstLine, "running now: 2 (of 5 started by this process)")
  assert.equal(text.includes("could not be read"), false)
})

test("the running count says none, and names the ones it could not read", () => {
  const none = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: undefined,
      ledgers: [],
      running: { running: 0, started: 0, unreadable: 0 },
    },
  })
  assert.ok(none.includes("running now: 0 (none started by this process)"), none)

  const partial = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: undefined,
      ledgers: [],
      running: { running: 1, started: 3, unreadable: 2 },
    },
  })
  assert.ok(partial.includes("running now: 1 (of 3 started by this process)"), partial)
  assert.ok(partial.includes("2 could not be read from opencode"), partial)

  // Not counted (an older caller) prints no count rather than a zero.
  assert.equal(formatDoctorReport(report).includes("running now"), false)
})

// The report is pasted into bug reports, so the whole-report secret check has
// to hold with the new section populated too.
test("the background section adds nothing secret", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: {
      gate: { supported: true, hostApi: "v2", registryResolved: true, at: Date.now() },
      ledgers: [
        { sessionKey: "/x::m::full::ses_abc::context=[]", collected: ["ses_c"], cancelled: [] },
      ],
    },
  })
  assert.equal(/authToken|bearer|sk-ant|Authorization/i.test(text), false)
})

test("skipped MCP entries get their own section, and only when there are some", () => {
  // The clean case must not print an empty table: a skipped entry is an
  // exception, and a permanent empty section trains people to skip the report.
  assert.equal(formatDoctorReport(report).includes("Claude Code skipped"), false)

  const text = formatDoctorReport({
    ...report,
    mcpServerErrors: [
      { name: "github", type: "url_missing_type", message: "Skipped - no type" },
      { name: "opencode_proxy", type: "invalid_config", message: "" },
    ],
  })
  assert.ok(text.includes("**MCP config entries Claude Code skipped**"), text)
  assert.ok(text.includes("| github | `url_missing_type` | Skipped - no type |"), text)
  assert.ok(text.includes("| opencode_proxy | `invalid_config` | no detail |"), text)
})

test("never-connected claude.ai connectors are listed in the doctor, and only when there are some (h #g272)", () => {
  assert.equal(formatDoctorReport(report).includes("never connected"), false)
  const text = formatDoctorReport({
    ...report,
    unconnectedConnectors: [{ name: "claude.ai Asana", status: "needs-auth" }],
  })
  assert.ok(text.includes("**claude.ai connectors this account never connected**"), text)
  assert.ok(text.includes("| claude.ai Asana | `needs-auth` |"), text)
})

test("plugins Claude Code did not load get their own section, and only when there are some", () => {
  assert.equal(formatDoctorReport(report).includes("did not load"), false)
  const text = formatDoctorReport({
    ...report,
    pluginLoadFailures: [
      { kind: "error", plugin: "probe-dep@inline", type: "dependency-unsatisfied", message: "Dependency missing" },
      { kind: "warning", plugin: "workspace@settings", type: "suppressed", message: "" },
    ],
  })
  assert.ok(text.includes("**Plugins Claude Code did not load**"), text)
  assert.ok(text.includes("| probe-dep@inline | error | `dependency-unsatisfied` | Dependency missing |"), text)
  assert.ok(text.includes("| workspace@settings | warning | `suppressed` | no detail |"), text)
})

test("hooks that failed get their own section, with their stderr and not their stdout", () => {
  assert.equal(formatDoctorReport(report).includes("Hooks Claude Code ran"), false)

  const text = formatDoctorReport({
    ...report,
    hookFailures: [
      {
        hookName: "SessionStart:startup",
        hookEvent: "SessionStart",
        exitCode: 3,
        outcome: "error",
        stderr: "probe-hook-stderr",
      },
      {
        hookName: "PreToolUse:Bash",
        hookEvent: "PreToolUse",
        exitCode: undefined,
        outcome: "error",
        stderr: "",
      },
    ],
  })
  assert.ok(text.includes("**Hooks Claude Code ran that failed**"), text)
  assert.ok(
    text.includes("| SessionStart:startup | SessionStart | 3 | error | probe-hook-stderr |"),
    text,
  )
  assert.ok(text.includes("| PreToolUse:Bash | PreToolUse | n/a | error | nothing |"), text)
  // The hook's stdout is model context; the report says so and never holds it.
  assert.ok(text.includes("its stdout is spliced into the model's context"), text)
})

test("plan usage is off unless asked for, and says how to ask", () => {
  const text = formatDoctorReport(report)
  assert.ok(text.includes("**Plan usage**"), text)
  assert.ok(text.includes("/claude-code-doctor usage"), "the default must say how to get it")
  // The cost that is not tokens has to be stated, or nobody can consent to it.
  assert.ok(text.includes("SessionStart"), text)
})

test("plan usage renders the CLI's own text, and a failure does not eat the report", () => {
  const ok = formatDoctorReport({
    ...report,
    planUsage: {
      status: "ok",
      text: "Current session: 82% used\nCurrent week (all models): 57% used",
      costUsd: 0,
      numTurns: 0,
    },
  })
  assert.ok(ok.includes("Current session: 82% used"), ok)
  assert.ok(ok.includes("```text"), "quoted, not reinterpreted")

  const failed = formatDoctorReport({
    ...report,
    planUsage: { status: "failed", error: "spawn claude ENOENT" },
  })
  assert.ok(failed.includes("Could not read it from the CLI: spawn claude ENOENT"), failed)
  // The rest of the report still has to be there.
  assert.ok(failed.includes("| plugin | 0.18.3 |"), failed)
})

test("only the documented argument asks for plan usage", () => {
  for (const argument of ["usage", "cost", "stats", "limits", " USAGE ", "Cost"]) {
    assert.equal(wantsPlanUsage(argument), true, argument)
  }
  for (const argument of ["", "everything", "usages", "plan usage"]) {
    assert.equal(wantsPlanUsage(argument), false, argument)
  }
})

/**
 * The reply shape measured on 2.1.280: `num_turns: 0`, `total_cost_usd: 0` and
 * `local_command: "cost"`, which is what makes the probe free.
 */
const planUsageReply = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 0,
  duration_api_ms: 0,
  total_cost_usd: 0,
  local_command: "cost",
  result: "You are currently using your subscription\n\nCurrent session: 82% used",
})

test("parsePlanUsage reads the free reply and refuses anything it cannot trust", () => {
  const parsed = parsePlanUsage(planUsageReply)
  assert.equal(parsed.status, "ok")
  assert.ok(parsed.status === "ok" && parsed.text.includes("Current session: 82% used"))
  assert.equal(parsed.status === "ok" && parsed.costUsd, 0)
  assert.equal(parsed.status === "ok" && parsed.numTurns, 0)

  // Leading noise on its own lines is tolerated: the result object is last.
  const noisy = parsePlanUsage(`some warning\n${planUsageReply}`)
  assert.equal(noisy.status, "ok")

  for (const bad of ["", "   ", "not json at all", "{}", '{"type":"result"}']) {
    assert.equal(parsePlanUsage(bad).status, "failed", JSON.stringify(bad))
  }

  const errored = parsePlanUsage(
    JSON.stringify({ type: "result", is_error: true, result: "not logged in" }),
  )
  assert.equal(errored.status, "failed")
  assert.ok(errored.status === "failed" && errored.error.includes("not logged in"))
})

test("a runaway reply is truncated rather than filling the report", () => {
  const huge = JSON.stringify({ type: "result", result: "x".repeat(PLAN_USAGE_MAX_CHARS + 500) })
  const parsed = parsePlanUsage(huge)
  assert.equal(parsed.status, "ok")
  assert.ok(parsed.status === "ok" && parsed.text.endsWith("[truncated]"))
  assert.ok(parsed.status === "ok" && parsed.text.length < PLAN_USAGE_MAX_CHARS + 100)
})

test("fetchPlanUsage asks for /cost as json and never throws", async () => {
  const calls: Array<{ cliPath: string; args: string[] }> = []
  const ok = await fetchPlanUsage("/usr/local/bin/claude", {
    runImpl: async (cliPath, args) => {
      calls.push({ cliPath, args })
      return planUsageReply
    },
  })
  assert.equal(ok.status, "ok")
  assert.deepEqual(calls, [
    {
      cliPath: "/usr/local/bin/claude",
      args: ["-p", "/cost", "--output-format", "json"],
    },
  ])

  // A CLI that is missing, wedged or killed by the timeout is a row, not a crash.
  const thrown = await fetchPlanUsage("/nope", {
    runImpl: async () => {
      throw new Error("spawn /nope ENOENT")
    },
  })
  assert.equal(thrown.status, "failed")
  assert.ok(thrown.status === "failed" && thrown.error.includes("ENOENT"))
})

test("fetchPlanUsage spawns with the turn spawn's env, key strip included", async () => {
  // `-p` is a full CLI start, so it must not auto-update the binary behind the
  // version cache, and `ignoreAnthropicApiKey` must hold here as on a turn.
  const saved = {
    DISABLE_AUTOUPDATER: process.env.DISABLE_AUTOUPDATER,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  }
  delete process.env.DISABLE_AUTOUPDATER
  process.env.ANTHROPIC_API_KEY = "sk-test-not-a-real-key"
  try {
    const envs: Array<Record<string, string | undefined>> = []
    const runImpl = async (
      _cliPath: string,
      _args: string[],
      _timeoutMs: number,
      env: Record<string, string | undefined>,
    ) => {
      envs.push(env)
      return planUsageReply
    }
    await fetchPlanUsage("claude", { runImpl })
    await fetchPlanUsage("claude", { runImpl, ignoreAnthropicApiKey: true })
    assert.equal(envs[0].DISABLE_AUTOUPDATER, "1")
    assert.equal(envs[0].ANTHROPIC_API_KEY, "sk-test-not-a-real-key", "kept unless asked")
    assert.equal(envs[1].DISABLE_AUTOUPDATER, "1")
    assert.equal(envs[1].ANTHROPIC_API_KEY, undefined, "stripped like a turn's spawn")
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test("an applied preset lists the options it replaced", () => {
  const text = formatDoctorReport(report)
  assert.ok(text.includes("**Permission preset overrides**"), text)
  assert.ok(text.includes("`claude-code-work` (read-only) replaced:"), text)
  assert.ok(text.includes("- skipPermissions: forced to false"), text)
  // The provider that has no preset gets no override block of its own.
  assert.equal(text.includes("`claude-code-default` (none)"), false)
})

test("an unrecognised preset is never shown as if it took effect", () => {
  const text = formatDoctorReport({
    ...report,
    permissionPresets: [
      { provider: "claude-code", preset: "readonly", applied: false, overrides: [] },
    ],
  })
  assert.ok(
    text.includes("| permissionPreset | claude-code: readonly (unknown, nothing applied) |"),
    text,
  )
  assert.equal(text.includes("**Permission preset overrides**"), false)
})

test("a pending call with no deadline reads as none, not as 0.0s", () => {
  const text = formatDoctorReport({
    ...report,
    pendingCalls: [{ ...report.pendingCalls[0]!, toolCallId: "call_2", deadlineMs: 0 }],
  })
  assert.ok(text.includes("| task | `call_2` | 30.0s | none |"), text)
})

test("an empty runtime reads as empty rather than as broken", () => {
  const text = formatDoctorReport({
    ...report,
    processes: [],
    pendingCalls: [],
    proxyServers: [],
    providers: [],
    accounts: [],
    accountGroups: [],
    proxyTools: [],
    mcpServers: [],
    permissionPresets: [],
  })
  assert.ok(text.includes("None. The next message in a Claude Code session spawns one."))
  assert.ok(text.includes("None running."))
  assert.ok(text.includes("| providers | none |"))
  assert.ok(text.includes("| permissionPreset | none |"))
  assert.equal(text.includes("**Permission preset overrides**"), false)
  assert.equal(text.includes("Last stderr"), false)
})

test("an unauthenticated proxy is called out as unsafe, not reported as fine", () => {
  const text = formatDoctorReport({
    ...report,
    proxyServers: [{ url: "http://127.0.0.1:1/mcp", auth: { status: "unsafe", code: 200 } }],
  })
  assert.match(text, /200, UNSAFE/)
  assert.match(text, /Restart every opencode window/)
})

test("checkProxyAuth calls initialize unauthenticated and reads 401 as good", async () => {
  const seen: Array<{ url: string; init: RequestInit }> = []
  const fake = (async (url: any, init: any) => {
    seen.push({ url: String(url), init })
    return new Response("", { status: 401 })
  }) as unknown as typeof fetch

  const ok = await checkProxyAuth("http://127.0.0.1:51234/mcp", fake)
  assert.deepEqual(ok, { status: "ok", code: 401 })
  assert.equal(seen[0]!.init.method, "POST")
  const headers = seen[0]!.init.headers as Record<string, string>
  assert.equal(headers["content-type"], "application/json")
  assert.equal(headers.host, "127.0.0.1:51234")
  assert.equal("origin" in headers, false, "an Origin would make the probe meaningless")
  assert.equal("authorization" in headers, false, "the probe must be unauthenticated")
  assert.match(String(seen[0]!.init.body), /"method":"initialize"/)
  assert.equal(
    /tools\/call/.test(String(seen[0]!.init.body)),
    false,
    "a tools/call probe would execute something",
  )

  const unsafe = await checkProxyAuth(
    "http://127.0.0.1:51234/mcp",
    (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch,
  )
  assert.deepEqual(unsafe, { status: "unsafe", code: 200 })

  const down = await checkProxyAuth(
    "http://127.0.0.1:51234/mcp",
    (async () => {
      throw new Error("ECONNREFUSED")
    }) as unknown as typeof fetch,
  )
  assert.equal(down.status, "unreachable")
})

test("the command is parsed only off the newest user message", () => {
  assert.deepEqual(parseDoctorCommandContent(`/${DOCTOR_COMMAND}`), { rest: "" })
  assert.deepEqual(parseDoctorCommandContent(`/${DOCTOR_COMMAND} verbose`), { rest: "verbose" })
  assert.equal(parseDoctorCommandContent("tell me about /claude-code-doctor"), null)
  assert.equal(parseDoctorCommandContent(null), null)

  // opencode appends reminder blocks as extra text parts on the same message.
  assert.deepEqual(
    parseDoctorCommandContent([
      { type: "text", text: `/${DOCTOR_COMMAND}` },
      { type: "text", text: "<system-reminder>be careful</system-reminder>" },
    ]),
    { rest: "" },
  )

  assert.equal(
    parseDoctorCommand([
      { role: "user", content: `/${DOCTOR_COMMAND}` },
      { role: "assistant", content: "report" },
    ]),
    null,
    "a historical report must not re-run",
  )
  assert.deepEqual(
    parseDoctorCommand([
      { role: "assistant", content: "hi" },
      { role: "user", content: `/${DOCTOR_COMMAND}` },
    ]),
    { rest: "" },
  )
})

test("registration never overwrites a user-defined command of the same name", () => {
  const fresh: any = {}
  assert.equal(registerDoctorCommand(fresh), true)
  assert.equal(fresh.command[DOCTOR_COMMAND].template, `/${DOCTOR_COMMAND} $ARGUMENTS`)
  assert.equal(DOCTOR_COMMAND.includes(" "), false, "opencode splits a command name on space")

  const mine: any = { command: { [DOCTOR_COMMAND]: { template: "mine" } } }
  assert.equal(registerDoctorCommand(mine), false)
  assert.equal(mine.command[DOCTOR_COMMAND].template, "mine")
})

test("the doctor exchange is kept out of a transcript rebuilt for the CLI", () => {
  const prompt = [
    { role: "user", content: [{ type: "text", text: "real question" }] },
    { role: "assistant", content: [{ type: "text", text: "real answer" }] },
    { role: "user", content: [{ type: "text", text: `/${DOCTOR_COMMAND}` }] },
    { role: "assistant", content: [{ type: "text", text: formatDoctorReport(report) }] },
    { role: "user", content: [{ type: "text", text: "next question" }] },
  ] as any

  const filtered = filterSideQuestionHistory(prompt)
  assert.deepEqual(
    filtered.map((message: any) => message.content[0]?.text),
    ["real question", "real answer", "next question"],
  )
})

test("snapshotActiveProcesses reports age, in-flight state and a stderr tail if one exists", () => {
  const key = "/w::claude-opus-5::full::ses_snap::context=[]"
  const entry: any = {
    proc: { pid: 777, kill: () => true },
    lineEmitter: new EventEmitter(),
    // What `spawnClaudeProcess` stamps on every child; without it the report
    // can only say "unknown".
    startedAt: Date.now() - 5_000,
    effort: "max",
    turnInFlight: true,
    opencodeSessionID: "ses_snap",
    proxyServer: { url: "http://127.0.0.1:9/mcp", close: async () => {} },
    // Written by nothing in this lane; read defensively so the report works
    // whether or not the field exists on the running build.
    lastStderr: "boom\n",
  }
  setActiveProcess(key, entry)
  try {
    const row = snapshotActiveProcesses().find((candidate) => candidate.sessionKey === key)
    assert.ok(row)
    assert.equal(row!.session, "ses_snap")
    assert.equal(row!.model, "claude-opus-5")
    assert.equal(row!.pid, 777)
    assert.equal(row!.inFlight, true)
    assert.equal(row!.effort, "max")
    assert.ok(row!.ageMs !== undefined && row!.ageMs >= 5_000, "age comes from startedAt")
    assert.equal(row!.attached, false)
    assert.equal(row!.proxyUrl, "http://127.0.0.1:9/mcp")
    assert.equal(row!.lastStderr, "boom\n")

    // A build carrying neither field must still produce a usable row.
    delete entry.startedAt
    delete entry.lastStderr
    const bare = snapshotActiveProcesses().find((candidate) => candidate.sessionKey === key)
    assert.equal(bare!.ageMs, undefined)
    assert.equal(bare!.lastStderr, undefined)
  } finally {
    deleteActiveProcess(key)
  }
})

test("describeSessionKey pulls the model and opencode session back out", () => {
  assert.deepEqual(describeSessionKey("/w::claude-opus-5::full::ses_abc::context=[]"), {
    cwd: "/w",
    model: "claude-opus-5",
    session: "ses_abc",
    compaction: false,
  })
  assert.deepEqual(describeSessionKey("/w::claude-haiku-4-5::compaction::ses_abc"), {
    cwd: "/w",
    model: "claude-haiku-4-5",
    session: "ses_abc",
    compaction: true,
  })
  assert.equal(describeSessionKey("garbage").model, "unknown")
})

test("the transport row says what was asked for and what this conversation is on", () => {
  const plain = formatDoctorReport(report)
  assert.match(plain, /\| transport \| headless; this conversation: headless \|/)
  assert.doesNotMatch(plain, /measured on/, "no PTY requested or running: no measured-version row")

  const auto = formatDoctorReport({
    ...report,
    transport: "auto",
    interactiveMeasured: { measured: "2.1.288", unmeasured: false },
  })
  assert.match(auto, /auto \(headless until claude refuses `--print`\); this conversation: headless/)
  assert.match(auto, /\| interactive transport measured on \| Claude Code 2\.1\.288 \|/)

  const newer = formatDoctorReport({
    ...report,
    transport: "interactive",
    transportInUse: "interactive",
    claudeCli: { ...report.claudeCli, version: "2.1.300" },
    interactiveMeasured: { measured: "2.1.288", unmeasured: true },
    processes: [{ ...report.processes[0], transport: "interactive" }],
  })
  assert.match(newer, /this CLI, 2\.1\.300, is newer and unmeasured/)
  assert.match(newer, /\| ses_abc \| claude-opus-5 \| interactive \|/)
})

// ---------------------------------------------------------------------------
// opencode's read rules on Claude's own Read (h #g243)
// ---------------------------------------------------------------------------

test("the read-rules section tells 'no spawn yet' from 'nothing denied'", () => {
  // Never "none": a doctor run before the first spawn must not read as if
  // the operator's deny rules were considered and found empty.
  const notYet = formatDoctorReport({ ...report, readRules: undefined })
  assert.match(notYet, /\*\*opencode read rules on Claude's own Read\*\*/)
  assert.match(notYet, /Not mapped yet/)

  const nothing = formatDoctorReport({
    ...report,
    readRules: { enabled: true, deny: [], ask: [], unmapped: [], shadowedAllows: [] },
  })
  assert.match(nothing, /No `deny` rule to map/)
  assert.doesNotMatch(nothing, /Not mapped yet/)
})

test("the read-rules section prints the denies, the unenforced asks and the shadowed allows", () => {
  const text = formatDoctorReport({
    ...report,
    readRules: {
      enabled: true,
      deny: ["Read(*.env)", "Read(secrets/**)"],
      ask: ["*.env.*"],
      unmapped: [{ pattern: "../outside/*", reason: "contains-dotdot" }],
      shadowedAllows: ["*.env.example"],
    },
  })
  assert.match(text, /Denied on Claude's own Read \(2\)/)
  assert.match(text, /Read\(\*\.env\)/)
  assert.match(text, /Read\(secrets\/\*\*\)/)
  assert.match(text, /they are `ask` rules \(1\)/)
  assert.match(text, /could NOT be mapped \(1\)/)
  // The doctor is where the refusal PROSE lives; the log gets the token.
  assert.match(text, /it contains `\.\.`/)
  assert.match(text, /shadows \(1\)/)
})

test("the option being off is reported as off, not as nothing to map", () => {
  const text = formatDoctorReport({
    ...report,
    readRules: { enabled: false, deny: [], ask: [], unmapped: [], shadowedAllows: [] },
  })
  assert.match(text, /Off \(`mapReadRules: false`\)/)
})

test("a bundle withholds the operator's own patterns but keeps the counts", () => {
  const withheld = withholdFreeText({
    ...report,
    readRules: {
      enabled: true,
      deny: ["Read(/Users/you/code/app/secrets/**)"],
      ask: ["*.env"],
      unmapped: [{ pattern: "../outside/*", reason: "contains-dotdot" }],
      shadowedAllows: ["*.env.example"],
    },
  })
  const text = formatDoctorReport(withheld)
  for (const secret of ["secrets/**", "*.env.example", "../outside/*"]) {
    assert.ok(!text.includes(secret), `a bundle must not carry ${secret}`)
  }
  // The shape survives: a maintainer still sees how many rules there were.
  assert.match(text, /Denied on Claude's own Read \(1\)/)
  assert.match(text, /\[redacted, \d+ chars\]/)
  // The kebab reason is a fixed vocabulary and stays readable.
  assert.equal(withheld.readRules?.unmapped[0]?.reason, "contains-dotdot")
})

// ---------------------------------------------------------------------------
// Account usage (h #g244)
// ---------------------------------------------------------------------------

test("the account usage section lists every reading with its reset, age and noted thresholds", () => {
  const now = Date.now()
  const inTwoHours = new Date(now + 2 * 60 * 60 * 1000)
  const text = formatDoctorReport({
    ...report,
    accountUsage: new Map([
      [
        "appical",
        new Map([
          [
            "five_hour",
            {
              utilization: 0.91,
              resetsAt: inTwoHours.getTime(),
              status: "allowed_warning",
              observedAt: now - 90_000,
              noted: [50, 75, 90],
            },
          ],
          [
            "seven_day",
            { utilization: null, resetsAt: now - 1000, status: "allowed", observedAt: now - 60_000, noted: [] },
          ],
        ]),
      ],
      [
        "default",
        new Map([
          [
            "unknown",
            { utilization: null, resetsText: "3pm (Europe/Amsterdam)", status: "rejected", observedAt: now, noted: [] },
          ],
        ]),
      ],
    ]),
  })
  assert.match(text, /\*\*Account usage\*\*/)
  assert.match(text, /\| account \| window \| used \| status \| resets \| observed \| noted at \|/)
  const pad = (value: number) => String(value).padStart(2, "0")
  const clock = `${pad(inTwoHours.getHours())}:${pad(inTwoHours.getMinutes())}`
  assert.match(text, new RegExp(`\\| appical \\| five_hour \\| 91% \\| allowed_warning \\| \\d{4}-\\d\\d-\\d\\d ${clock} \\| 1m ago \\| 50%, 75%, 90% \\|`))
  // Unknown is said as unknown, never as 0%, and a window that is over says so.
  assert.match(text, /\| appical \| seven_day \| unknown \| allowed \| .* \(window over\) \| .* \| none \|/)
  assert.match(text, /\| default \| unknown \| out \| rejected \| 3pm \(Europe\/Amsterdam\) \|/)
})

test("with no reading the account usage section says why, and a bundle withholds the TUI's reset phrase", () => {
  const empty = formatDoctorReport({ ...report, accountUsage: new Map() })
  assert.match(empty, /\*\*Account usage\*\*\n\nNo reading yet\./)

  const withheld = withholdFreeText({
    ...report,
    accountUsage: new Map([
      [
        "default",
        new Map([
          [
            "five_hour",
            { utilization: null, resetsText: "3pm (Europe/Amsterdam)", status: "rejected", observedAt: Date.now(), noted: [] },
          ],
        ]),
      ],
    ]),
  })
  const text = formatDoctorReport(withheld)
  assert.ok(!text.includes("Europe/Amsterdam"))
  assert.match(text, /\| default \| five_hour \| out \| rejected \| \[redacted, \d+ chars\]/)
})

// ---------------------------------------------------------------------------
// Account logins (h #g301)
// ---------------------------------------------------------------------------

test("the account logins section lists each login's end, what is left and the note's state", () => {
  const now = Date.now()
  const day = 24 * 60 * 60 * 1000
  const text = formatDoctorReport({
    ...report,
    loginExpiry: new Map([
      ["appical", { expiresAt: now + 9 * day + 60_000, observedAt: now - 90_000, warnDays: 10, notedFor: now + 9 * day + 60_000 }],
      // A minute over each whole day: the formatter reads its own clock a
      // little later than this test's, and the days shown are floored.
      ["default", { expiresAt: now + 20 * day + 60_000, observedAt: now - 60_000, warnDays: 10 }],
      ["old", { expiresAt: now - day, observedAt: now - 2 * day, warnDays: 10 }],
      ["quiet", { expiresAt: now + 2 * day + 60_000, observedAt: now, warnDays: 0 }],
    ]),
  })
  assert.match(text, /\*\*Account logins\*\*/)
  assert.match(text, /\| account \| login ends \| left \| observed \| note \|/)
  assert.match(text, /\| appical \| \d{4}-\d\d-\d\d \d\d:\d\d \| 9 days \| 1m ago \| said \|/)
  assert.match(text, /\| default \| .* \| 20 days \| .* \| from 10 days out \|/)
  assert.match(text, /\| old \| .* \| passed, may have ended \| .* \| due on the next served turn \|/)
  assert.match(text, /\| quiet \| .* \| 2 days \| .* \| off \|/)
  assert.match(text, /can end up to 3 days sooner/)

  const empty = formatDoctorReport({ ...report, loginExpiry: new Map() })
  assert.match(empty, /\*\*Account logins\*\*\n\nNo date yet\. Claude Code 2\.1\.318/)
  // A hand-built report without the field prints no section.
  assert.doesNotMatch(formatDoctorReport(report), /Account logins/)
})

// ---------------------------------------------------------------------------
// Extra usage (h #g342)
// ---------------------------------------------------------------------------

test("the extra usage section lists each reading and each kept consent, and nothing when there are none", () => {
  const now = Date.now()
  const text = formatDoctorReport({
    ...report,
    funds: {
      extra: new Map([
        ["appical", { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR", observedAt: now - 120_000 }],
        ["default", { enabled: false, decimals: 2, observedAt: now }],
      ]),
      consents: new Map([["appical", { until: now + 3_600_000, at: now }]]),
      reads: new Map(),
    },
  })
  assert.match(text, /\*\*Extra usage\*\*/)
  assert.match(text, /\| appical \| on \| €147\.29 \| €300 \| 2m ago \|/)
  assert.match(text, /\| default \| off \| - \| - \|/)
  assert.match(text, /\| appical \| \d{4}-\d\d-\d\d \d\d:\d\d \|/)
  assert.doesNotMatch(
    formatDoctorReport({ ...report, funds: { extra: new Map(), consents: new Map(), reads: new Map() } }),
    /Extra usage\*\*/,
  )
  assert.doesNotMatch(formatDoctorReport(report), /Extra usage\*\*/)
})

test("the extra usage section says when each account was read, the last refusal and when it is read next (h #g344)", () => {
  const now = Date.now()
  const text = formatDoctorReport({
    ...report,
    funds: {
      extra: new Map([
        // Kept through a backoff, past its freshUntil: marked old.
        ["appical", { enabled: true, usedMinor: 14729, limitMinor: 30000, decimals: 2, currency: "EUR", observedAt: now - 40 * 60_000, freshUntil: now - 10 * 60_000 }],
      ]),
      consents: new Map(),
      reads: new Map([
        ["appical", { attemptedAt: now - 5 * 60_000, refusal: "http-429", refusedAt: now - 5 * 60_000, failures: 2, notBefore: now + 25 * 60_000 }],
        ["default", { attemptedAt: now - 3 * 60_000 }],
        ["api", { attemptedAt: now - 60 * 60_000, apiKeyAt: now - 30 * 60_000 }],
      ]),
    },
    extraUsageIntervalMs: 15 * 60_000,
  })
  assert.match(text, /\| appical \| on \| €147\.29 \| €300 \| 40m ago, old \|/)
  assert.match(text, /\| account \| last read \| last refusal \| next read \|/)
  assert.match(text, /\| appical \| 5m ago \| http-429, 5m ago \(2 in a row\) \| in 2[45]m \(backoff\) \|/)
  assert.match(text, /\| default \| 3m ago \| - \| in 1[12]m \|/)
  assert.match(text, /\| api \| 1h 0m ago \| - \| never \(API-key login\) \|/)

  // With the watch off in this process, nothing is read next; a read state alone still prints the section.
  const off = formatDoctorReport({
    ...report,
    funds: { extra: new Map(), consents: new Map(), reads: new Map([["default", { attemptedAt: now - 60_000 }]]) },
    extraUsageIntervalMs: null,
  })
  assert.match(off, /\*\*Extra usage\*\*/)
  assert.match(off, /\| default \| 1m ago \| - \| off \|/)
})

// ---------------------------------------------------------------------------
// Progress estimate (h #g251)
// ---------------------------------------------------------------------------

test("the progress estimate section reports each key's leave-one-out errors and what the calibration is fitted on", () => {
  assert.equal(formatDoctorReport(report).includes("**Progress estimate**"), false, "no assessment, no section")
  const now = Date.now()
  const turns = (key: string, durations: number[], over: Record<string, unknown> = {}) =>
    [key, durations.map((ms, index) => ({ ms, at: now - index * 60_000, ...over }))] as const
  const assessment = buildTurnModel(
    new Map([
      turns("explore/claude-haiku-5-5", [24_000, 25_000, 21_000, 48_000, 23_000, 26_000]),
      turns("build/claude-fable-5-1", [300_000, 900_000]),
      ["plan/claude-opus-5-5", [{ ms: 6_000, at: now, failed: true }]],
    ]),
    now,
  ).assess()
  const text = formatDoctorReport({ ...report, turnEstimate: assessment })
  assert.match(text, /\*\*Progress estimate\*\*/)
  assert.match(text, /\| agent\/model \| turns \| failed \| typical \| assessed \| off by \| outran \| in band \|/)
  // Six turns, each estimated from the other five.
  assert.match(text, /\| explore\/claude-haiku-5-5 \| 6 \| 0 \| \S+ \| 6 \| ×\d+\.\d \| \d+% \| \d+% \|/)
  // Two turns leave one to estimate each from, under the minimum: none assessed.
  assert.match(text, /\| build\/claude-fable-5-1 \| 2 \| 0 \| \S+ \| 0 \| n\/a \| n\/a \| n\/a \|/)
  // A failed turn is counted and never read.
  assert.match(text, /\| plan\/claude-opus-5-5 \| 0 \| 1 \| n\/a \| 0 \| n\/a \| n\/a \| n\/a \|/)
  assert.match(text, new RegExp(`The band is calibrated on 6 leave-one-out errors, which weigh \\d+% against the normal curve: the curve counts as ${CALIBRATION_PRIOR_RESIDUALS}`))
})

test("with no turns recorded the progress estimate section says when a bar appears, and with no error yet the band is the normal curve's", () => {
  const empty = formatDoctorReport({ ...report, turnEstimate: { keys: [], residuals: 0, calibrationWeight: 0 } })
  assert.match(empty, new RegExp(`\\*\\*Progress estimate\\*\\*\\n\\nNo turns recorded yet\\..*${MIN_TURN_SAMPLES} under one model`))
  const uncalibrated = formatDoctorReport({
    ...report,
    turnEstimate: {
      keys: [{ key: "build/claude-opus-5-5", turns: 2, failed: 0, typicalMs: 60_000, assessed: 0 }],
      residuals: 0,
      calibrationWeight: 0,
    },
  })
  assert.match(uncalibrated, /No leave-one-out error to calibrate on yet, so the band is the normal curve's\./)
  // Nothing in the section is free text (keys are agent and model names, like
  // the account names the usage section keeps), so a bundle keeps it whole.
  const now = Date.now()
  const turnEstimate = buildTurnModel(
    new Map([["explore/claude-haiku-5-5", [24_000, 25_000, 21_000, 48_000].map((ms) => ({ ms, at: now }))]]),
    now,
  ).assess()
  const bundled = formatDoctorReport(withholdFreeText({ ...report, turnEstimate }))
  assert.match(bundled, /\| explore\/claude-haiku-5-5 \| 4 \| 0 \|/)
  assert.equal(bundled.includes("[redacted"), false)
})

// --- budgets and caps (h #g245) -------------------------------------------

test("budgets and caps read as off on a default install", () => {
  const text = formatDoctorReport(report)
  assert.match(text, /\*\*Budgets and caps\*\*/)
  assert.match(text, /\| maxBudgetUsd \| off \(no cap\) \|/)
  assert.match(text, /\| defaultSubagentMaxTurns \| unset \|/)
  assert.match(text, /maxBackgroundSubagents: off \(no cap\)/)
  assert.equal(text.includes("budgetWarnAt"), false)
})

test("a set budget prints the cap, the thresholds, each conversation's spend and what is not kept", () => {
  const text = formatDoctorReport({
    ...report,
    backgroundSubagents: { ...report.backgroundSubagents, cap: 3 },
    budgets: {
      maxBudgetUsd: 2,
      warnAt: [50, 80],
      subagentDefaults: { maxTurns: 10, maxBudgetUsd: 0.5 },
      sessions: [{ session: "ses_big", spentUsd: 1.5, children: 2 }],
    },
  })
  assert.match(text, /\| maxBudgetUsd \| \$2\.00 \|/)
  assert.match(text, /\| budgetWarnAt \| 50%, 80% \|/)
  assert.match(text, /\| defaultSubagentMaxTurns \| 10 \|/)
  assert.match(text, /\| defaultSubagentMaxBudgetUsd \| \$0\.5000 \|/)
  assert.match(text, /\| ses_big \| \$1\.50 \| 75% \| 2 \|/)
  assert.match(text, /In memory only/)
  assert.match(text, /maxBackgroundSubagents: 3 at once/)
  // The running count still leads the background section when there is one.
  const withCount = formatDoctorReport({
    ...report,
    backgroundSubagents: { ...report.backgroundSubagents, cap: 3, running: { running: 1, started: 1, unreadable: 0 } },
  })
  const section = withCount.slice(withCount.indexOf("**Background subagents**"))
  assert.ok(section.indexOf("running now: 1") < section.indexOf("maxBackgroundSubagents: 3"))
})

// --- the model catalog from the CLI (h #g279) ------------------------------

test("the model catalog section says what the probe changed, added and found unknown", () => {
  assert.equal(formatDoctorReport(report).includes("Model catalog from the Claude CLI"), false)
  const off = formatModelCatalog({ enabled: false, cliPath: "claude", changed: [], added: [], unknown: [] })
  assert.match(off.join("\n"), /Off \(`cliModelCatalog: false`\)/)
  const none = formatModelCatalog({
    enabled: true,
    cliPath: "claude",
    changed: [],
    added: [],
    unknown: [],
    refresh: { status: "learned", spawns: 16, ms: 2983, changed: false },
  }).join("\n")
  assert.match(none, /No answer stored for the installed `claude` yet/)
  assert.match(none, /Probed in this process \(16 spawns, 3\.0s\)/)
  const refused = formatModelCatalog({
    enabled: true,
    cliPath: "claude",
    entry: { cliVersion: "2.1.100", probedAt: Date.now(), refused: "request-refused" },
    changed: [],
    added: [],
    unknown: [],
  }).join("\n")
  assert.match(refused, /Claude Code 2\.1\.100 refused the probe \(`request-refused`\)/)
  const agreeing = formatModelCatalog({
    enabled: true,
    cliPath: "claude",
    entry: { cliVersion: "2.1.314", probedAt: Date.now() - 90_000 },
    changed: [],
    added: [],
    unknown: [],
  }).join("\n")
  assert.match(agreeing, /Registered as Claude Code 2\.1\.314 describes it \(probed 1m ago\)/)
  assert.match(agreeing, /agrees with the built-in catalog/)

  const modelCatalog = {
    enabled: true,
    cliPath: "claude",
    entry: { cliVersion: "2.1.288", probedAt: Date.now() },
    changed: [{ id: "claude-opus-4-7", field: "context" as const, catalog: "1000000", cli: "300000" }],
    added: ["claude-opus-6"],
    unknown: ["claude-haiku-5-5"],
  }
  const text = formatDoctorReport({ ...report, modelCatalog })
  assert.match(text, /\*\*Model catalog from the Claude CLI\*\*/)
  assert.match(text, /\| `claude-opus-4-7` \| context \| 1000000 \| 300000 \|/)
  assert.match(text, /Added from the CLI's own picker, with no price \(cost 0 means unknown\): `claude-opus-6`\./)
  assert.match(text, /`claude-haiku-5-5` \(needs 2\.1\.293\)/)
  // Ids, versions, numbers and reason tokens only, so a bundle keeps it whole.
  const bundled = formatDoctorReport(withholdFreeText({ ...report, modelCatalog }))
  assert.match(bundled, /`claude-haiku-5-5` \(needs 2\.1\.293\)/)
})

test("the doctor lists the model limits the operator set, and nothing when there are none (h #g336)", () => {
  assert.doesNotMatch(formatDoctorReport(report), /Model limits you set/)
  assert.doesNotMatch(formatDoctorReport({ ...report, userModelLimits: new Map() }), /Model limits you set/)
  const userModelLimits = new Map([
    ["claude-sonnet-5-5@work", { context: 654_321, output: 7_777 }],
    ["claude-haiku-5-5", { context: 123_456 }],
  ])
  const text = formatDoctorReport({ ...report, userModelLimits })
  assert.match(text, /\*\*Model limits you set\*\*/)
  assert.match(text, /\| `claude-haiku-5-5` \| 123456 \| built-in \| built-in \|/)
  assert.match(text, /\| `claude-sonnet-5-5@work` \| 654321 \| built-in \| 7777 \|/)
  // Model ids and numbers only, so a bundle keeps the table whole.
  assert.match(formatDoctorReport(withholdFreeText({ ...report, userModelLimits })), /\| 123456 \|/)
})

// ---------------------------------------------------------------------------
// API credit (h #g343)
// ---------------------------------------------------------------------------

test("the API credit section shows each configured account's figure, or why its line is off", () => {
  const local = (year: number, month: number, day: number, hour = 0) => new Date(year, month - 1, day, hour).getTime()
  const now = local(2026, 12, 12, 21)
  const tally = { spentUsd: 4.5321, calls: 24, unpriced: 0 }
  const month = { start: Date.UTC(2026, 11, 1), ...tally }
  const calibration = { balanceUsd: 95.47, at: local(2026, 12, 11, 9) }
  const entry = (plan: Record<string, unknown>, figure: Record<string, unknown>) => ({
    configured: true,
    accounts: [
      {
        account: "api",
        plan: { account: "api", configDir: "/config/api", ...plan },
        login: "api-key" as const,
        figure: { ...tally, month, computedAt: now, ...figure } as any,
        transcripts: 3,
      },
    ],
    problems: [],
  })
  const read = (value: Parameters<typeof formatApiCredits>[0], at = now) => formatApiCredits(value, at).join("\n")

  // A Console balance with everything set: nothing more to say.
  const balance = entry(
    { grantUsd: 100, renewalDay: 26, calibration },
    { basis: "balance", leftUsd: 94.4679, unpriced: 1, since: calibration.at, until: local(2026, 12, 26), grantUsd: 100, renewalDay: 26 },
  )
  const text = read(balance)
  assert.match(text, /\| api \| ≤\$94\.47 of \$100 left \| since the Console balance, until 2026-12-26 \| 24, 1 unpriced \| grant \$100; renews on day 26; Console balance \$95\.47 at 2026-12-11 09:00 \| shown, 3 transcripts read, login: api-key \|/)
  assert.doesNotMatch(text, /unconfirmed|never guesses/)
  // From the renewal on it is the operator's grant again, and says so.
  const renewed = read(balance, local(2026, 12, 27))
  assert.match(renewed, /\| api \| \$100\.00 of \$100 left, unconfirmed \| 2026-12-26 to 2027-01-26, from the grant \| 0 \|/)
  assert.match(renewed, /`unconfirmed`: no balance read since the last renewal .*Billing page and set `consoleBalanceUsd`/)

  // Nothing set: what was spent, and one sentence on what to set and where to read it.
  const spent = read(entry({}, { basis: "spent", since: month.start, until: Date.UTC(2027, 0, 1) }))
  assert.match(spent, /\| api \| \$4\.53 spent \| 2026-12 \(calendar month, UTC\) \| 24 \| none \|/)
  assert.match(spent, /read the remaining balance, the total and "Expires on" on the Claude Console's Billing page and set `consoleBalanceUsd` with `consoleBalanceAt` \(when you read it\), `grantUsd`, and `renewalDay`/)
  assert.doesNotMatch(spent, /\d left/)
  const open = read(entry({ calibration }, { basis: "balance", leftUsd: -2, since: calibration.at }))
  assert.match(open, /\| api \| \$2\.00 over \| since the Console balance \|/)

  const refused = {
    configured: true,
    accounts: [
      { account: "work", plan: { account: "work", configDir: "/config/work" }, login: "subscription" as const, refused: "not-an-api-key" as const, transcripts: 0 },
    ],
    problems: [{ account: "api", field: "grantUsd", reason: "not-a-positive-amount" }],
  }
  const off = read(refused)
  assert.match(off, /\| work \| - \| - \| - \| none \| not shown: it logs in with a claude\.ai account, not an API key \|/)
  assert.match(off, /Ignored `apiCredits` setting: account `api`, `grantUsd` \(not-a-positive-amount\)/)
  assert.doesNotMatch(off, /never guesses/)

  // In the report: the section, and nothing at all when nothing is configured.
  assert.match(formatDoctorReport({ ...report, apiCredits: refused }), /\*\*API credit\*\*/)
  assert.doesNotMatch(formatDoctorReport(report), /API credit/)
  assert.doesNotMatch(formatDoctorReport({ ...report, apiCredits: { configured: false, accounts: [], problems: [] } }), /API credit/)
  // Amounts, dates and names only, so a bundle keeps the row. An open balance never ends, whatever today is.
  const kept = entry({ calibration }, { basis: "balance", leftUsd: 90, since: calibration.at })
  assert.match(formatDoctorReport(withholdFreeText({ ...report, apiCredits: kept })), /\| api \| \$90\.00 left \| since the Console balance \|/)
})

// h #g361.
test("oh-my-opencode's task has a section only when the last turn found it", () => {
  const heading = "**oh-my-opencode's `task` tool**"
  assert.ok(!formatDoctorReport(report).includes(heading))
  const text = formatDoctorReport({ ...report, ohMyOpencode: { background: true, dispatchForm: false } })
  assert.ok(text.includes(heading))
  assert.match(text, /"disabled_tools": \["task"\]/)
})
