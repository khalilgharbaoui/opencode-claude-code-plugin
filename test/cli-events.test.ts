/**
 * Claude CLI stream events the plugin used to drop: `rate_limit_event`,
 * `system`/`init`, `system`/`compact_boundary`, and a `result` whose subtype
 * is not `success`.
 *
 * Every payload here is the shape read out of the CLI's own zod schemas in the
 * installed 2.1.263 bundle, so a parser that stops matching is a real drift
 * signal and not a fixture that went stale on its own.
 *
 * Usage: npx tsx --test test/cli-events.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import {
  API_KEY_SOURCES,
  COMPACT_BOUNDARY_MARKER,
  REFUSAL_FALLBACK_MARKER,
  RESULT_ERROR_MARKER,
  _resetRefusalFallbackReports,
  _resetRateLimitReports,
  _resetSystemInitReports,
  _resetHookEventReports,
  _resetToolProgressReports,
  _resetUnrecognizedModelReports,
  apiKeySourceWarning,
  describeRateLimit,
  describeRateLimitWindow,
  describeResultFailure,
  describeSchemaFailure,
  formatCompactBoundaryNote,
  formatRefusalFallbackNote,
  parseRefusalFallback,
  reportRefusalFallback,
  formatLocalMinute,
  formatResetsAt,
  formatResetsAtLocal,
  formatResultFailureNote,
  resultStartupDetail,
  resultStartupReason,
  isRateLimitRejected,
  isServedOnExtraUsage,
  parseCompactBoundary,
  parseRateLimitEvent,
  parseMcpServerErrors,
  parseSystemInit,
  parseUnrecognizedModel,
  reportUnrecognizedModel,
  snapshotHookFailures,
  snapshotPluginLoadFailures,
  rateLimitKey,
  reportCompactBoundary,
  reportRateLimitEvent,
  reportSystemInit,
  describeHookFailure,
  describeMcpServerError,
  describeToolProgress,
  isHookFailure,
  parseHookEvent,
  parseToolProgress,
  reportHookEvent,
  reportToolProgress,
  HOOK_STDERR_CAP,
  snapshotMcpServerErrors,
  snapshotUnconnectedConnectors,
} from "../src/cli-events.js"
import { _resetLoggerForTests, configureLogger } from "../src/logger.js"
import type { ClaudeStreamMessage } from "../src/types.js"

/** Capture what reaches the TUI: only warn/error are unconditionally on stderr. */
function captureStderr<T>(run: () => T): { value: T; lines: string[] } {
  const lines: string[] = []
  const original = console.error
  console.error = (line: unknown) => {
    lines.push(String(line))
  }
  try {
    return { value: run(), lines }
  } finally {
    console.error = original
  }
}

const rejected: ClaudeStreamMessage = {
  type: "rate_limit_event",
  rate_limit_info: {
    status: "rejected",
    rateLimitType: "five_hour",
    resetsAt: 1_757_000_000,
    overageStatus: "rejected",
    overageDisabledReason: "org_level_disabled",
    isUsingOverage: false,
  },
}

test("parseRateLimitEvent reads the documented rate_limit_info shape", () => {
  const info = parseRateLimitEvent(rejected)
  assert.equal(info?.status, "rejected")
  assert.equal(info?.rateLimitType, "five_hour")
  assert.equal(info?.overageDisabledReason, "org_level_disabled")
  assert.equal(info?.resetsAt, 1_757_000_000)
  assert.equal(parseRateLimitEvent({ type: "result" }), null)
  assert.equal(parseRateLimitEvent({ type: "rate_limit_event" }), null)
})

test("formatResetsAt reads unix seconds and tolerates milliseconds", () => {
  assert.equal(formatResetsAt(1_757_000_000), "2025-09-04T15:33:20.000Z")
  assert.equal(formatResetsAt(1_757_000_000_000), "2025-09-04T15:33:20.000Z")
  assert.equal(formatResetsAt(undefined), undefined)
})

test("a rejection warns, explains the reason, and says what can be done", () => {
  const report = describeRateLimit(parseRateLimitEvent(rejected)!)
  assert.equal(report?.level, "warn")
  assert.match(report!.message, /out of usage in the 5-hour window/)
  assert.match(report!.message, /extra usage is disabled for your organization/)
  assert.match(report!.message, /Resets at 2025-09-04T15:33:20\.000Z/)
  assert.match(report!.message, /wait for the window to reset/)
  // Log-only now: every state this reporter describes is. It dedupes per
  // identity per process, so the paragraph it used to enqueue appeared on the
  // first limited turn of a process and on none of the others, while the
  // turn's own failure text appeared every time. The operator-facing half is
  // `▌ **usage limit:**`, written once per limited turn at the result
  // boundary, where the turn knows whether the switch form or the fallback
  // chain is taking it instead (src/account-failover.ts, h #g194).
  assert.equal(report!.transcript, null)
})

test("formatResetsAtLocal is the operator's own clock, to the minute", () => {
  const resetsAt = 1_791_067_800
  assert.equal(formatResetsAtLocal(resetsAt), formatLocalMinute(resetsAt * 1000))
  assert.equal(formatResetsAtLocal(resetsAt * 1000), formatLocalMinute(resetsAt * 1000))
  assert.equal(formatResetsAtLocal(undefined), undefined)
  // No `T`, no `Z`, no seconds: the UTC form stays `formatResetsAt`'s job.
  assert.doesNotMatch(formatResetsAtLocal(resetsAt)!, /[TZ]/)
})

test("a window has a friendly name when the plugin knows it, the raw token otherwise", () => {
  assert.equal(describeRateLimitWindow("five_hour"), "the 5-hour window")
  assert.equal(describeRateLimitWindow("seven_day_opus"), "the 7-day Opus window")
  assert.equal(describeRateLimitWindow("overage"), "extra usage")
  assert.equal(describeRateLimitWindow("fortnightly_opus"), "fortnightly_opus")
  assert.equal(describeRateLimitWindow(undefined), undefined)
})

test("an overage rejection on an allowed request is not a rejection", () => {
  // Measured on CLI 2.1.280 (2026-09-23) on a turn that was served: extra
  // usage being disabled for the org is a steady state, not a refusal.
  const served = parseRateLimitEvent({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed",
      rateLimitType: "five_hour",
      resetsAt: 1_790_186_400,
      isUsingOverage: false,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
    },
  })!
  assert.equal(isRateLimitRejected(served), false)
  const report = describeRateLimit(served)
  assert.notEqual(report?.level, "warn")
  assert.equal(report?.transcript, null)

  assert.equal(isRateLimitRejected({ ...served, status: "allowed_warning" }), false)
  assert.equal(isRateLimitRejected({ ...served, status: "rejected" }), true)
  // With no verdict of its own, an overage rejection still counts.
  assert.equal(isRateLimitRejected({ overageStatus: "rejected" }), true)
})

test("a warning state is a notice with nothing in the transcript", () => {
  const report = describeRateLimit(
    parseRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.82 },
    })!,
  )
  assert.equal(report?.level, "notice")
  assert.match(report!.message, /82% used/)
  assert.equal(report!.transcript, null)
})

test("rate limits warn once per identity per process", () => {
  _resetLoggerForTests()
  _resetRateLimitReports()
  configureLogger({ file: false, mode: "silent", level: "info" })

  const first = captureStderr(() => reportRateLimitEvent(rejected))
  assert.equal(first.value, null, "nothing goes to the transcript from here")
  assert.equal(first.lines.length, 1, "and the first rejection warns")
  assert.match(first.lines[0], /rejected this request/)

  const second = captureStderr(() => reportRateLimitEvent(rejected))
  assert.equal(second.value, null)
  assert.equal(second.lines.length, 0, "the same rejection is not repeated")

  const other = captureStderr(() =>
    reportRateLimitEvent({
      type: "rate_limit_event",
      rate_limit_info: { status: "rejected", rateLimitType: "seven_day" },
    }),
  )
  assert.equal(other.value, null)
  assert.equal(other.lines.length, 1, "a different window is its own warning")
  _resetLoggerForTests()
})

test("rateLimitKey separates the window, the overage status and the reason", () => {
  assert.notEqual(
    rateLimitKey({ status: "rejected", rateLimitType: "five_hour" }),
    rateLimitKey({ status: "rejected", rateLimitType: "seven_day" }),
  )
  assert.notEqual(
    rateLimitKey({ status: "rejected", overageDisabledReason: "out_of_credits" }),
    rateLimitKey({ status: "rejected", overageDisabledReason: "org_level_disabled" }),
  )
})

const init: ClaudeStreamMessage = {
  type: "system",
  subtype: "init",
  apiKeySource: "ANTHROPIC_API_KEY",
  permissionMode: "default",
  model: "claude-opus-5",
  claude_code_version: "2.1.263",
  tools: ["Bash", "Read", "Write"],
  mcp_servers: [
    { name: "github", status: "connected" },
    { name: "slack", status: "failed" },
  ],
}

test("parseSystemInit reads the init fields worth reporting", () => {
  const info = parseSystemInit(init)
  assert.equal(info?.apiKeySource, "ANTHROPIC_API_KEY")
  assert.equal(info?.permissionMode, "default")
  assert.equal(info?.model, "claude-opus-5")
  assert.equal(info?.cliVersion, "2.1.263")
  assert.equal(info?.toolCount, 3)
  assert.deepEqual(info?.mcpServers, [
    { name: "github", status: "connected" },
    { name: "slack", status: "failed" },
  ])
  assert.equal(parseSystemInit({ type: "system", subtype: "compact_boundary" }), null)
  assert.deepEqual(info?.mcpServerErrors, [], "the key is omitted when nothing was skipped")
})

/**
 * Verbatim from a live 2.1.280 probe: `claude -p --output-format stream-json
 * --verbose --mcp-config bad-mcp.json --strict-mcp-config`, where bad-mcp.json
 * declared a `url` entry with no `type` and an entry with an invented `type`.
 * Both servers were absent from `mcp_servers`, which was `[]`.
 */
const initWithSkips: ClaudeStreamMessage = {
  type: "system",
  subtype: "init",
  apiKeySource: "none",
  claude_code_version: "2.1.280",
  tools: ["Bash"],
  mcp_servers: [],
  mcp_server_errors: [
    {
      name: "no_type_entry",
      type: "url_missing_type",
      message:
        'Skipped - MCP server "no_type_entry" has a "url" but no "type"; add "type": "http" (or "sse" / "ws") to this entry',
    },
    { name: "bogus", type: "unknown_type", message: 'Skipped - unknown MCP server type "nonsense_type" for server "bogus"' },
  ],
}

test("mcp_server_errors is parsed off the init frame and survives junk", () => {
  const errors = parseMcpServerErrors(initWithSkips)
  assert.equal(errors.length, 2)
  assert.deepEqual(
    errors.map((error) => [error.name, error.type]),
    [
      ["no_type_entry", "url_missing_type"],
      ["bogus", "unknown_type"],
    ],
  )
  // The key is optional, so its absence is the common case and never an error.
  assert.deepEqual(parseMcpServerErrors(init), [])
  assert.deepEqual(parseMcpServerErrors({ type: "system", subtype: "init" }), [])
  // Defensive: a future CLI that changes the element shape must not throw.
  assert.deepEqual(
    parseMcpServerErrors({ type: "system", subtype: "init", mcp_server_errors: "nope" as never }),
    [],
  )
  const partial = parseMcpServerErrors({
    type: "system",
    subtype: "init",
    mcp_server_errors: [{}, null as never, { name: "x" }],
  })
  assert.deepEqual(partial, [
    { name: "unknown", type: "unknown", message: "" },
    { name: "x", type: "unknown", message: "" },
  ])
})

test("a skipped server says what to fix, and the plugin's own proxy says more", () => {
  const theirs = describeMcpServerError({
    name: "github",
    type: "url_missing_type",
    message: "Skipped - ...",
  })
  assert.match(theirs, /skipped MCP server "github"/)
  assert.match(theirs, /has a `url` but no `type`/)
  assert.match(theirs, /Fix the entry in your MCP config/)

  // The plugin writes its own --mcp-config, so this one is never the user's
  // fault and the consequence is every proxied tool call, not a few tools.
  const ours = describeMcpServerError({
    name: "opencode_proxy",
    type: "invalid_config",
    message: "Skipped - ...",
  })
  assert.match(ours, /plugin's own MCP server/)
  assert.match(ours, /every proxied tool call this session will fail/)
  assert.doesNotMatch(ours, /your own MCP settings\./)

  // An unrecognised category is a generic skip, as the CLI's schema instructs.
  const unknown = describeMcpServerError({ name: "x", type: "brand_new_thing", message: "" })
  assert.match(unknown, /\(brand_new_thing\)/)
  assert.doesNotMatch(unknown, /because/)
})

test("a skipped server warns once per identity per process and is kept for the doctor", () => {
  _resetLoggerForTests()
  _resetSystemInitReports()
  configureLogger({ file: false, mode: "silent", level: "info" })

  const first = captureStderr(() => reportSystemInit(initWithSkips, {}))
  assert.equal(first.lines.length, 2, "one warning per skipped entry, and no MCP-status noise")
  assert.ok(first.lines.some((line) => line.includes("no_type_entry")))
  assert.ok(first.lines.some((line) => line.includes("bogus")))

  const second = captureStderr(() => reportSystemInit(initWithSkips, {}))
  assert.equal(second.lines.length, 0, "a respawn must not repeat the warning")

  // The WARN only reaches stderr and a log file that is off by default, so the
  // doctor needs its own copy or the diagnostic is unretrievable.
  assert.deepEqual(
    snapshotMcpServerErrors().map((error) => error.name),
    ["no_type_entry", "bogus"],
  )
  _resetSystemInitReports()
  assert.deepEqual(snapshotMcpServerErrors(), [])
  _resetLoggerForTests()
})

test("apiKeySourceWarning fires for a key and stays quiet for the subscription", () => {
  assert.equal(apiKeySourceWarning("oauth", false), null)
  assert.equal(apiKeySourceWarning("none", false), null)
  assert.equal(apiKeySourceWarning(undefined, false), null)
  for (const source of API_KEY_SOURCES) {
    assert.ok(apiKeySourceWarning(source, false), `expected a warning for ${source}`)
  }
  assert.match(apiKeySourceWarning("ANTHROPIC_API_KEY", false)!, /ignoreAnthropicApiKey: true/)
  // Already stripping the env vars, so the key came from the CLI's own config
  // and the option is not the fix to suggest.
  assert.match(apiKeySourceWarning("ANTHROPIC_API_KEY", true)!, /claude config/)
})

test("init warns once per failed MCP server and once per api key source", () => {
  _resetLoggerForTests()
  _resetSystemInitReports()
  configureLogger({ file: false, mode: "silent", level: "info" })

  const first = captureStderr(() => reportSystemInit(init, {}))
  assert.equal(first.lines.length, 2, "one for the failed MCP server, one for the API key")
  assert.ok(first.lines.some((line) => line.includes('"slack" is failed')))
  assert.ok(first.lines.some((line) => line.includes("apiKeySource: ANTHROPIC_API_KEY")))
  assert.equal(
    first.lines.some((line) => line.includes("github")),
    false,
    "a connected server is not a warning",
  )

  const second = captureStderr(() => reportSystemInit(init, {}))
  assert.equal(second.lines.length, 0, "a respawn must not repeat either warning")
  _resetLoggerForTests()
})

test("one init's unavailable MCP servers warn as one line per status, and never-connected claude.ai connectors stay quiet (h #g272)", () => {
  _resetLoggerForTests()
  _resetSystemInitReports()
  configureLogger({ file: false, mode: "silent", level: "info" })
  const configDir = mkdtempSync(join(tmpdir(), "cli-events-connectors-"))
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({ oauthAccount: { emailAddress: "not-read@example.com" }, claudeAiMcpEverConnected: ["claude.ai Slack"] }),
  )
  const burst: ClaudeStreamMessage = {
    type: "system",
    subtype: "init",
    mcp_servers: [
      { name: "github", status: "connected" },
      { name: "claude.ai Slack", status: "needs-auth" },
      { name: "claude.ai Asana", status: "needs-auth" },
      { name: "claude.ai Box", status: "needs-auth" },
      { name: "linear-local", status: "needs-auth" },
      { name: "postgres", status: "failed" },
    ],
  }
  try {
    const first = captureStderr(() => reportSystemInit(burst, { configDir }))
    assert.equal(first.lines.length, 2, "one line per status, not one per server")
    const needsAuth = first.lines.find((line) => line.includes("2 MCP servers are needs-auth"))
    assert.ok(needsAuth, "the needs-auth servers are grouped")
    assert.ok(needsAuth.includes("claude.ai Slack, linear-local"), "a connector connected once still warns")
    assert.ok(first.lines.some((line) => line.includes('MCP server "postgres" is failed')), "a lone server keeps its message")
    assert.equal(
      first.lines.some((line) => line.includes("Asana") || line.includes("Box")),
      false,
      "connectors this account never connected are not warnings",
    )
    assert.deepEqual(snapshotUnconnectedConnectors(), [
      { name: "claude.ai Asana", status: "needs-auth" },
      { name: "claude.ai Box", status: "needs-auth" },
    ])

    const second = captureStderr(() => reportSystemInit(burst, { configDir }))
    assert.equal(second.lines.length, 0, "a respawn repeats nothing")

    // No readable history quiets nothing: every connector warns.
    _resetSystemInitReports()
    const unknown = captureStderr(() => reportSystemInit(burst, { configDir: join(configDir, "missing") }))
    const grouped = unknown.lines.find((line) => line.includes("4 MCP servers are needs-auth"))
    assert.ok(grouped?.includes("claude.ai Asana"), "an unreadable config hides no warning")
    assert.deepEqual(snapshotUnconnectedConnectors(), [])
  } finally {
    rmSync(configDir, { recursive: true, force: true })
    _resetLoggerForTests()
  }
})

test("compact_boundary is parsed from either spelling of its metadata", () => {
  const streamShape = parseCompactBoundary({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "auto", pre_tokens: 180_000, post_tokens: 40_000 },
  })
  assert.deepEqual(streamShape, { trigger: "auto", preTokens: 180_000, postTokens: 40_000 })

  const transcriptShape = parseCompactBoundary({
    type: "system",
    subtype: "compact_boundary",
    compactMetadata: { trigger: "manual" },
  })
  assert.deepEqual(transcriptShape, {
    trigger: "manual",
    preTokens: undefined,
    postTokens: undefined,
  })

  assert.equal(parseCompactBoundary({ type: "system", subtype: "init" }), null)
})

test("a compaction written between turns says it happened while the conversation sat idle", () => {
  // Claude Code 2.1.322's TUI writes its idle compaction with `trigger: "auto"`
  // (h #g304); the interactive transport marks it `betweenTurns` when it
  // skips it. The measured record carries `postTokens`; one without still
  // says how large the conversation was.
  assert.match(
    formatCompactBoundaryNote({ trigger: "auto", preTokens: 120_019, postTokens: 2_855, betweenTurns: true }),
    /sat idle, before its prompt cache expired \(120,019 tokens to 2,855\)\./,
  )
  const boundary = parseCompactBoundary({
    type: "system",
    subtype: "compact_boundary",
    compactMetadata: { trigger: "auto", preTokens: 245_000 },
    betweenTurns: true,
  } as any)
  assert.deepEqual(boundary, { trigger: "auto", preTokens: 245_000, postTokens: undefined, betweenTurns: true })
  const note = formatCompactBoundaryNote(boundary!)
  assert.match(note, /while this conversation sat idle, before its prompt cache expired \(from 245,000 tokens\)\./)
  assert.match(note, /`"idleCompaction": false` in Claude Code's settings\.json turns this off\./)
  // Not a marker a model reply could carry: only the plugin's field counts.
  assert.equal(
    parseCompactBoundary({ type: "system", subtype: "compact_boundary", betweenTurns: "yes" } as any)?.betweenTurns,
    undefined,
  )
  assert.doesNotMatch(formatCompactBoundaryNote({ trigger: "auto", preTokens: 245_000 }), /idle|245,000/)
})

test("a compaction the CLI did on its own is announced in the transcript", () => {
  _resetLoggerForTests()
  configureLogger({ file: false, mode: "silent", level: "info" })
  const note = reportCompactBoundary({
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "auto", pre_tokens: 180_000, post_tokens: 40_000 },
  })
  assert.ok(note?.includes(COMPACT_BOUNDARY_MARKER))
  assert.match(note!, /on its own \(180,000 tokens to 40,000\)/)
  assert.equal(reportCompactBoundary({ type: "result" }), null)
  assert.match(
    formatCompactBoundaryNote({ trigger: "manual" }),
    /on a manual request\. Earlier detail/,
  )
  _resetLoggerForTests()
})

test("a schema mismatch is named only on a result that did not already fail", () => {
  const served = { type: "result", subtype: "success", is_error: false }
  assert.match(describeSchemaFailure(served, "schema_enforcement_failed")!, /`schema_enforcement_failed`/)
  for (const other of ["end_turn", "max_tokens", "refusal", "a_future_reason", null]) {
    assert.equal(describeSchemaFailure(served, other), null)
  }
  // The failure's own note names it; two notes about one turn is one too many.
  assert.equal(describeSchemaFailure({ ...served, is_error: true }, "schema_enforcement_failed"), null)
  assert.equal(describeSchemaFailure({ type: "assistant" }, "schema_enforcement_failed"), null)
})

test("a failing result subtype is named, a successful one is not", () => {
  assert.equal(describeResultFailure({ type: "result", subtype: "success" }), null)
  assert.equal(describeResultFailure({ type: "result" }), null)
  assert.equal(describeResultFailure({ type: "assistant", subtype: "error_max_turns" }), null)

  const known = describeResultFailure({ type: "result", subtype: "error_max_turns" })
  assert.match(known!, /error_max_turns/)
  assert.match(known!, /`--max-turns` cap/)

  const unknown = describeResultFailure({ type: "result", subtype: "error_from_a_future_cli" })
  assert.equal(unknown, "Claude Code ended the turn with `error_from_a_future_cli`.")
  assert.ok(formatResultFailureNote(known!).startsWith(`\n${RESULT_ERROR_MARKER} `))
})

// Claude Code 2.1.356 with a damaged `.claude.json` in its config dir, before
// any `init` (h #g351). Verbatim but for the paths.
const configFileInvalid = {
  type: "result",
  subtype: "error_during_execution",
  is_error: true,
  result: "",
  startup_failure_reason: "config_file_invalid",
  errors: [
    "Configuration error in /home/u/.claude/.claude.json: JSON Parse error: Unterminated string\n" +
      "A backup file exists at: /home/u/.claude/backups/.claude.json.backup.1797990771195\n" +
      'You can manually restore it by running: cp -f "/home/u/.claude/backups/.claude.json.backup.1797990771195" "/home/u/.claude/.claude.json"',
  ],
} as ClaudeStreamMessage

test("a turn the CLI could not start carries its own startup error (h #g351)", () => {
  const detail = resultStartupDetail(configFileInvalid)
  assert.match(detail!, /^Configuration error in \/home\/u\/\.claude\/\.claude\.json: JSON Parse error/)
  assert.match(detail!, /You can manually restore it by running: cp -f/)
  assert.equal(resultStartupReason(configFileInvalid), "config_file_invalid")

  // Only a result naming a startup failure: an ordinary failed turn's
  // `errors` stays out of the note, as it always has.
  const ordinary = { ...configFileInvalid, startup_failure_reason: undefined } as ClaudeStreamMessage
  assert.equal(resultStartupDetail(ordinary), null)
  assert.equal(resultStartupReason(ordinary), undefined)
  assert.equal(resultStartupDetail({ ...configFileInvalid, errors: [] } as ClaudeStreamMessage), null)
  assert.equal(resultStartupDetail({ ...configFileInvalid, errors: "no" } as ClaudeStreamMessage), null)
  assert.equal(resultStartupDetail({ type: "assistant" } as ClaudeStreamMessage), null)
  // A reason that is not a plain token never reaches a log line.
  assert.equal(resultStartupReason({ ...configFileInvalid, startup_failure_reason: "Bad Reason!" } as ClaudeStreamMessage), undefined)

  const long = resultStartupDetail({ ...configFileInvalid, errors: ["x".repeat(5000)] } as ClaudeStreamMessage)
  assert.equal(long!.length, 1200)
  assert.ok(long!.endsWith("..."))
})

// Verbatim from Claude Code 2.1.280 running `claude-sonnet-5-5` in the
// plugin's own mode (`-p`, stream-json, verbose), 2026-09-30. A model the CLI
// knows writes nothing to stderr at all.
const UNRECOGNIZED_MODEL_LINE =
  '[claude-code:unrecognized_model] {"model":"claude-sonnet-5-5","query_source":"sdk"}\n'

test("the CLI's unrecognized_model stderr line names the model", () => {
  assert.deepEqual(parseUnrecognizedModel(UNRECOGNIZED_MODEL_LINE), { model: "claude-sonnet-5-5" })
  assert.deepEqual(
    parseUnrecognizedModel(`some earlier output\n${UNRECOGNIZED_MODEL_LINE}`),
    { model: "claude-sonnet-5-5" },
    "found anywhere in a stderr chunk",
  )
  assert.deepEqual(
    parseUnrecognizedModel("[claude-code:unrecognized_model] {not json"),
    { model: undefined },
    "a payload that does not parse still counts",
  )
  assert.equal(parseUnrecognizedModel("No conversation found with session ID: x"), null)
  assert.equal(parseUnrecognizedModel(""), null)
})

test("an unrecognized model warns once per model per process, with the fix", () => {
  _resetLoggerForTests()
  _resetUnrecognizedModelReports()
  configureLogger({ file: false, mode: "silent", level: "info" })

  const first = captureStderr(() => reportUnrecognizedModel(UNRECOGNIZED_MODEL_LINE))
  assert.equal(first.lines.length, 1, "the first sighting warns")
  assert.match(first.lines[0], /does not recognise the model "claude-sonnet-5-5"/)
  assert.match(first.lines[0], /200k/)
  assert.match(first.lines[0], /2\.1\.284/, "names the release that added it")

  const again = captureStderr(() => reportUnrecognizedModel(UNRECOGNIZED_MODEL_LINE))
  assert.equal(again.lines.length, 0, "the CLI repeats it every turn; the warning does not")

  const other = captureStderr(() =>
    reportUnrecognizedModel('[claude-code:unrecognized_model] {"model":"claude-next-1"}'),
  )
  assert.equal(other.lines.length, 1, "a different model is its own warning")
  assert.match(other.lines[0], /claude update/, "an unknown floor still says how to fix it")
  assert.doesNotMatch(other.lines[0], /2\.1\.284/)

  const fable = captureStderr(() =>
    reportUnrecognizedModel('[claude-code:unrecognized_model] {"model":"claude-fable-5-2"}'),
  )
  assert.match(fable.lines[0], /2\.1\.321/, "Fable 5.2's floor is the CHANGELOG's")

  const unrelated = captureStderr(() => reportUnrecognizedModel("some other stderr"))
  assert.equal(unrelated.lines.length, 0)
  _resetLoggerForTests()
})

// The init fields Claude Code 2.1.280 sent with two `--plugin-dir`s, one of
// them declaring a dependency that is not installed (2026-09-30). The demoted
// plugin is absent from `plugins[]`; a diagnostic names a plugin as
// `name@source`, which is what a loaded entry carries in `source`.
const pluginInit = {
  type: "system",
  subtype: "init",
  session_id: "s",
  tools: [],
  mcp_servers: [],
  plugins: [{ name: "probe-shadow", path: "/tmp/plugprobe/shadow", source: "probe-shadow@inline" }],
  plugin_errors: [
    {
      plugin: "probe-dep@inline",
      type: "dependency-unsatisfied",
      message:
        'Dependency "no-such-plugin-xyz" is not installed \u2014 run `claude plugin install no-such-plugin-xyz`, or check that its marketplace is added',
    },
  ],
} as unknown as ClaudeStreamMessage

test("parseSystemInit reads plugin errors, warnings and the plugins that loaded", () => {
  const info = parseSystemInit(pluginInit)!
  assert.deepEqual(info.pluginErrors.map((d) => [d.plugin, d.type]), [
    ["probe-dep@inline", "dependency-unsatisfied"],
  ])
  assert.deepEqual(info.pluginWarnings, [], "an omitted key is no warnings")
  assert.deepEqual(info.loadedPlugins, ["probe-shadow@inline", "probe-shadow"])

  const clean = parseSystemInit(init)!
  assert.deepEqual(clean.pluginErrors, [])
  assert.deepEqual(clean.loadedPlugins, [])
})

test("a plugin that did not load warns once; an advisory warning for a loaded one does not", () => {
  _resetLoggerForTests()
  _resetSystemInitReports()
  configureLogger({ file: false, mode: "silent", level: "info" })

  const first = captureStderr(() => reportSystemInit(pluginInit))
  const failed = first.lines.filter((line) => line.includes("did not load"))
  assert.equal(failed.length, 1, first.lines.join("\n"))
  assert.match(failed[0], /plugin "probe-dep@inline" \(dependency-unsatisfied\)/)
  assert.match(failed[0], /no-such-plugin-xyz/, "Claude Code's own sentence is kept")

  const again = captureStderr(() => reportSystemInit(pluginInit))
  assert.equal(again.lines.filter((line) => line.includes("did not load")).length, 0)

  // The schema: a warning whose plugin loaded is advisory; one with no match
  // in `plugins[]` describes content that did NOT load.
  const withWarnings = {
    ...(pluginInit as object),
    plugin_errors: undefined,
    plugin_warnings: [
      { plugin: "probe-shadow@inline", type: "folder-shadowed", message: "skills/ is shadowed" },
      { plugin: "workspace@settings", type: "suppressed", message: "suppressed by policy" },
    ],
  } as unknown as ClaudeStreamMessage
  const warned = captureStderr(() => reportSystemInit(withWarnings))
  const loudWarnings = warned.lines.filter((line) => line.includes("did not load"))
  assert.equal(loudWarnings.length, 1, "only the warning whose content did not load")
  assert.match(loudWarnings[0], /workspace@settings/)
  assert.equal(warned.lines.some((line) => line.includes("probe-shadow")), false)

  // The bridge's own plugin is never the user's to fix.
  const bridge = captureStderr(() =>
    reportSystemInit({
      ...(pluginInit as object),
      plugin_errors: [{ plugin: "opencode-skills@inline", type: "invalid-manifest", message: "bad" }],
    } as unknown as ClaudeStreamMessage),
  )
  const bridgeLine = bridge.lines.find((line) => line.includes("opencode-skills"))
  assert.ok(bridgeLine, bridge.lines.join("\n"))
  assert.match(bridgeLine!, /skill bridge/)
  assert.match(bridgeLine!, /report it/)

  const kept = snapshotPluginLoadFailures().map((d) => `${d.kind}:${d.plugin}`)
  assert.deepEqual(kept.sort(), [
    "error:opencode-skills@inline",
    "error:probe-dep@inline",
    "warning:workspace@settings",
  ])
  _resetLoggerForTests()
})

// ---------------------------------------------------------------------------
// system / hook_started, hook_progress, hook_response
// ---------------------------------------------------------------------------

/**
 * Both fixtures below are real frames from Claude Code 2.1.280 driven in the
 * plugin's own argv (`--print --output-format stream-json --input-format
 * stream-json --include-partial-messages --verbose`) on 2026-10-01, with the
 * uuids replaced and the hook's own stdout dropped: the real `output` and
 * `stdout` were the maintainer's SessionStart instruction block, which is
 * exactly the content `reportHookEvent` must never read.
 */
const hookStarted = {
  type: "system",
  subtype: "hook_started",
  hook_id: "hook-0000-0000",
  hook_name: "SessionStart:startup",
  hook_event: "SessionStart",
  uuid: "uuid-0000-0000",
  session_id: "fake-session",
} as unknown as ClaudeStreamMessage

const hookFailed = {
  type: "system",
  subtype: "hook_response",
  hook_id: "hook-0000-0001",
  hook_name: "SessionStart:startup",
  hook_event: "SessionStart",
  output: "probe-hook-stdout\nprobe-hook-stderr\n",
  stdout: "probe-hook-stdout\n",
  stderr: "probe-hook-stderr\n",
  exit_code: 3,
  outcome: "error",
  uuid: "uuid-0000-0001",
  session_id: "fake-session",
} as unknown as ClaudeStreamMessage

const hookSucceeded = {
  ...(hookFailed as object),
  hook_id: "hook-0000-0002",
  output: "",
  stdout: "",
  stderr: "",
  exit_code: 0,
  outcome: "success",
} as unknown as ClaudeStreamMessage

test("parseHookEvent reads all three documented hook subtypes and nothing else", () => {
  assert.equal(parseHookEvent(hookStarted)?.phase, "started")
  assert.equal(parseHookEvent(hookFailed)?.phase, "response")
  assert.equal(
    parseHookEvent({
      type: "system",
      subtype: "hook_progress",
      hook_id: "h",
      hook_name: "SessionStart:startup",
      hook_event: "SessionStart",
      stdout: "",
      stderr: "",
      output: "",
    } as unknown as ClaudeStreamMessage)?.phase,
    "progress",
  )

  const parsed = parseHookEvent(hookFailed)!
  assert.equal(parsed.hookName, "SessionStart:startup")
  assert.equal(parsed.hookEvent, "SessionStart")
  assert.equal(parsed.exitCode, 3)
  assert.equal(parsed.outcome, "error")
  assert.equal(parsed.stderr, "probe-hook-stderr\n")

  // Not a hook frame, and a hook frame the CLI could not name.
  assert.equal(parseHookEvent({ type: "system", subtype: "init" }), null)
  assert.equal(parseHookEvent({ type: "tool_progress" }), null)
  assert.equal(
    parseHookEvent({ type: "system", subtype: "hook_response", hook_id: "h" } as any),
    null,
  )
})

test("isHookFailure follows outcome, and an abort's cancellation is not a failure", () => {
  assert.equal(isHookFailure(parseHookEvent(hookFailed)!), true)
  assert.equal(isHookFailure(parseHookEvent(hookSucceeded)!), false)
  assert.equal(isHookFailure(parseHookEvent(hookStarted)!), false)

  const cancelled = parseHookEvent({
    ...(hookFailed as object),
    outcome: "cancelled",
    exit_code: 143,
  } as unknown as ClaudeStreamMessage)!
  assert.equal(isHookFailure(cancelled), false)

  // `exit_code` is optional in the schema while `outcome` is not, so a
  // non-zero exit with an outcome the CLI did not send still counts.
  const noOutcome = parseHookEvent({
    ...(hookFailed as object),
    outcome: undefined,
  } as unknown as ClaudeStreamMessage)!
  assert.equal(isHookFailure(noOutcome), true)
})

test("a failing hook warns once, names the fix, and never quotes the hook's stdout", () => {
  configureLogger({ logFile: false })
  _resetHookEventReports()

  const first = captureStderr(() => reportHookEvent(hookFailed))
  assert.equal(first.lines.length, 1, first.lines.join("\n"))
  assert.match(first.lines[0], /"SessionStart:startup" hook \(SessionStart\) exited 3/)
  assert.match(first.lines[0], /Fix or remove the hook in your Claude Code settings/)
  assert.match(first.lines[0], /probe-hook-stderr/)
  // The hook's stdout is model context, not a diagnostic.
  assert.equal(first.lines[0].includes("probe-hook-stdout"), false)

  // Same broken hook, new spawn: `hook_id` is a fresh uuid every time, so an
  // identity that included it would warn again on every respawn.
  const again = captureStderr(() =>
    reportHookEvent({ ...(hookFailed as object), hook_id: "hook-0000-0099" } as any),
  )
  assert.equal(again.lines.length, 0, again.lines.join("\n"))

  const quiet = captureStderr(() => {
    reportHookEvent(hookStarted)
    reportHookEvent(hookSucceeded)
    reportHookEvent({ ...(hookFailed as object), outcome: "cancelled" } as any)
  })
  assert.equal(quiet.lines.length, 0, quiet.lines.join("\n"))

  const kept = snapshotHookFailures()
  assert.equal(kept.length, 1)
  assert.equal(kept[0].hookName, "SessionStart:startup")
  assert.equal(kept[0].exitCode, 3)
  assert.equal(kept[0].stderr, "probe-hook-stderr")
  _resetHookEventReports()
  _resetLoggerForTests()
})

test("a hook that writes a wall of stderr is capped before it is logged or kept", () => {
  configureLogger({ logFile: false })
  _resetHookEventReports()
  const noisy = { ...(hookFailed as object), stderr: "x".repeat(5_000) } as any
  const captured = captureStderr(() => reportHookEvent(noisy))
  assert.equal(captured.lines.length, 1)
  assert.ok(captured.lines[0].includes(`${"x".repeat(HOOK_STDERR_CAP)}...`))
  assert.equal(captured.lines[0].includes("x".repeat(HOOK_STDERR_CAP + 1)), false)
  assert.equal(snapshotHookFailures()[0].stderr.length, HOOK_STDERR_CAP)
  _resetHookEventReports()
  _resetLoggerForTests()
})

// ---------------------------------------------------------------------------
// tool_progress
// ---------------------------------------------------------------------------

/**
 * A real heartbeat frame from Claude Code 2.1.280, captured in the plugin's
 * own argv on 2026-10-01 while the CLI ran `sleep 95` through its own Bash
 * tool. Three arrived, at 30, 60 and 90 seconds. Note the id: the frame's own
 * `tool_use_id` is synthetic and only `parent_tool_use_id` names a tool call
 * the rest of the turn has ever seen.
 */
const heartbeat = {
  type: "tool_progress",
  tool_use_id: "toolu_fake0001-heartbeat-1",
  tool_name: "Bash",
  parent_tool_use_id: "toolu_fake0001",
  elapsed_time_seconds: 60,
  heartbeat: true,
  uuid: "uuid-0000-0002",
  session_id: "fake-session",
} as unknown as ClaudeStreamMessage

test("parseToolProgress prefers the parent id and drops what the CLI's own adapter drops", () => {
  const parsed = parseToolProgress(heartbeat)!
  assert.equal(parsed.toolUseId, "toolu_fake0001")
  assert.equal(parsed.frameToolUseId, "toolu_fake0001-heartbeat-1")
  assert.equal(parsed.toolName, "Bash")
  assert.equal(parsed.elapsedSeconds, 60)
  assert.equal(parsed.heartbeat, true)
  assert.equal(parsed.subagentRetry, undefined)

  // Without a parent the frame's own id is the tool call.
  assert.equal(
    parseToolProgress({ ...(heartbeat as object), parent_tool_use_id: null } as any)?.toolUseId,
    "toolu_fake0001-heartbeat-1",
  )

  assert.equal(parseToolProgress({ type: "result" }), null)
  assert.equal(parseToolProgress({ ...(heartbeat as object), tool_name: 7 } as any), null)
  assert.equal(parseToolProgress({ ...(heartbeat as object), tool_use_id: null } as any), null)
  assert.equal(
    parseToolProgress({ ...(heartbeat as object), elapsed_time_seconds: "60" } as any),
    null,
  )
})

test("a heartbeat is a log line and nothing louder, every time it arrives", () => {
  configureLogger({ logFile: false })
  _resetToolProgressReports()
  const captured = captureStderr(() => {
    reportToolProgress(heartbeat)
    reportToolProgress({ ...(heartbeat as object), elapsed_time_seconds: 90 } as any)
  })
  assert.equal(captured.lines.length, 0, captured.lines.join("\n"))
  assert.match(describeToolProgress(parseToolProgress(heartbeat)!), /Bash at 60s/)
  _resetToolProgressReports()
  _resetLoggerForTests()
})

test("a subagent retry says what failed and repeats itself only in the log", () => {
  configureLogger({ logFile: false })
  _resetToolProgressReports()
  const retry = {
    type: "tool_progress",
    tool_use_id: "toolu_fake0002",
    tool_name: "Task",
    parent_tool_use_id: null,
    elapsed_time_seconds: 0,
    subagent_type: "general",
    subagent_retry: {
      agent_id: "agent-0001",
      attempt: 2,
      max_retries: 3,
      retry_delay_ms: 1_000,
      error_status: 529,
      error_category: "overloaded",
    },
  } as unknown as ClaudeStreamMessage
  const parsed = parseToolProgress(retry)!
  assert.equal(parsed.subagentRetry?.errorCategory, "overloaded")
  assert.equal(parsed.subagentRetry?.errorStatus, 529)
  assert.match(describeToolProgress(parsed), /retrying a subagent's API call \(overloaded 529\)/)
  assert.match(describeToolProgress(parsed), /attempt 2 of 3/)

  // NOTICE, not WARN: a retry is the CLI recovering, not something to fix.
  const captured = captureStderr(() => {
    reportToolProgress(retry)
    reportToolProgress(retry)
  })
  assert.equal(captured.lines.length, 0, captured.lines.join("\n"))
  _resetToolProgressReports()
  _resetLoggerForTests()
})

// ---------------------------------------------------------------------------
// model_refusal_fallback (h #g300)
// ---------------------------------------------------------------------------

const refusalFallbackFrame = {
  type: "system",
  subtype: "model_refusal_fallback",
  trigger: "refusal",
  direction: "retry",
  scope: "session",
  original_model: "claude-opus-5-5",
  fallback_model: "claude-opus-4-8",
  request_id: "req_1",
  api_refusal_category: "cyber",
  retracted_message_uuids: ["f44b2162-b4d3-4e4f-99a8-ad4b2a67d725"],
  content: "Opus 5.5's safeguards flagged this session.",
}

test("parseRefusalFallback reads 2.1.322's frame", () => {
  assert.deepEqual(parseRefusalFallback(refusalFallbackFrame as any), {
    scope: "session",
    originalModel: "claude-opus-5-5",
    fallbackModel: "claude-opus-4-8",
    category: "cyber",
    retracted: 1,
  })
})

test("parseRefusalFallback reads an absent scope as session, as the CLI's schema says", () => {
  const { scope: _scope, retracted_message_uuids: _gone, api_refusal_category: _category, ...older } = refusalFallbackFrame
  assert.deepEqual(parseRefusalFallback(older as any), {
    scope: "session",
    originalModel: "claude-opus-5-5",
    fallbackModel: "claude-opus-4-8",
    category: null,
    retracted: 0,
  })
  assert.equal(parseRefusalFallback({ ...refusalFallbackFrame, scope: "local" } as any)?.scope, "local")
})

test("parseRefusalFallback refuses anything else", () => {
  assert.equal(parseRefusalFallback({ ...refusalFallbackFrame, subtype: "model_fallback" } as any), null)
  assert.equal(parseRefusalFallback({ ...refusalFallbackFrame, fallback_model: "" } as any), null)
  assert.equal(parseRefusalFallback({ ...refusalFallbackFrame, original_model: 5 } as any), null)
  assert.equal(parseRefusalFallback({ type: "system", subtype: "model_refusal_no_fallback", original_model: "x" } as any), null)
})

test("the refusal-fallback note names both models and how to turn the fallback off", () => {
  const info = parseRefusalFallback(refusalFallbackFrame as any)!
  const note = formatRefusalFallbackNote(info)
  assert.ok(note.trimStart().startsWith(REFUSAL_FALLBACK_MARKER))
  assert.match(note, /claude-opus-5-5's safety classifier stopped the reply/)
  assert.match(note, /answered on claude-opus-4-8/)
  assert.match(note, /withdrew it/)
  assert.match(note, /CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK/)
  assert.doesNotMatch(note, /\u2014/)
  assert.doesNotMatch(formatRefusalFallbackNote({ ...info, retracted: 0 }), /withdrew/, "nothing was withdrawn, so it says nothing about it")
})

test("reportRefusalFallback warns once per model pair and only for the session", () => {
  _resetRefusalFallbackReports()
  try {
    const info = parseRefusalFallback(refusalFallbackFrame as any)!
    const warned = (run: () => void) => captureStderr(run).lines.filter((line) => line.includes("WARN")).length
    assert.equal(warned(() => reportRefusalFallback(info)), 1, "the first swap is the operator's to know about")
    assert.equal(warned(() => reportRefusalFallback(info)), 0, "the same pair again is logged, not warned")
    assert.equal(warned(() => reportRefusalFallback({ ...info, scope: "local" })), 0, "one side response changed nothing after it")
    assert.equal(warned(() => reportRefusalFallback({ ...info, fallbackModel: "claude-sonnet-5-5" })), 1)
  } finally {
    _resetRefusalFallbackReports()
  }
})

test("a request served on paid extra usage is not a rejection (h #g342)", () => {
  // Measured on Claude Code 2.1.346 on 2026-12-12: the five-hour window was
  // spent and the turn went on to answer, paid from extra usage.
  const served = parseRateLimitEvent({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      rateLimitType: "five_hour",
      utilization: 1.01,
      resetsAt: 1_797_120_000,
      isUsingOverage: true,
      overageStatus: "allowed",
    },
  })!
  assert.equal(isServedOnExtraUsage(served), true)
  assert.equal(isRateLimitRejected(served), false)
  const report = describeRateLimit(served)!
  assert.equal(report.level, "notice")
  assert.equal(report.transcript, null)
  assert.match(report.message, /paid extra usage/)
  assert.doesNotMatch(report.message, /rejected/)
  assert.notEqual(report.key, rateLimitKey(served), "its own dedup key, apart from a refusal's")

  // Extra usage near its own limit still serves.
  assert.equal(isServedOnExtraUsage({ ...served, overageStatus: "allowed_warning" }), true)
  // Extra usage refused, or not in use: a refusal as before.
  assert.equal(isServedOnExtraUsage({ ...served, overageStatus: "rejected" }), false)
  assert.equal(isRateLimitRejected({ ...served, overageStatus: "rejected" }), true)
  assert.equal(isServedOnExtraUsage({ ...served, isUsingOverage: false }), false)
  assert.equal(isRateLimitRejected({ ...served, isUsingOverage: false }), true)
})
