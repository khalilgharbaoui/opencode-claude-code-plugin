/**
 * An opencode without a `webfetch` tool (h #g366): the registry says so and
 * nothing else does, Claude's own WebFetch stands in only on a plain allow,
 * and every opencode that has the tool spawns exactly as before.
 *
 * The last part is read where it lands: the arguments and the `tools/list` a
 * fake `claude` gets from a real `doStream`, over the V1 client shim on a V2
 * context shaped like opencode 2.6.7 and `dev` 16cf4bee.
 *
 * Its own file because `setOpencodeClient` is process-wide.
 *
 * Usage: npx tsx --test test/webfetch-route.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, beforeEach, test } from "node:test"

import { detectCliVersion } from "../src/cli-version.js"
import { createRedactionContext, sanitizeLogData } from "../src/diagnostic-bundle.js"
import { formatWebfetchRoute } from "../src/doctor.js"
import { createClaudeCode } from "../src/index.js"
import { PLUGIN_LOG_MESSAGES } from "../src/log-messages.js"
import { configureLogger, _resetLoggerForTests } from "../src/logger.js"
import { opencodeConfigLayers, opencodeSystemConfig } from "../src/mcp-bridge.js"
import { fetchPermissionRules, setOpencodeClient, type PermissionRule } from "../src/runtime-status.js"
import { killAllActiveProcesses } from "../src/session-manager.js"
import { createV1ClientShim } from "../src/v2-client.js"
import {
  _resetWebfetchRoute,
  hostLacksWebfetch,
  noteWebfetchRoute,
  policiesLimitWebfetch,
  reachableEffects,
  resolveWebfetchRoute,
  snapshotWebfetchRoute,
} from "../src/webfetch-route.js"

const ids = (...names: string[]) => names.map((id) => ({ id }))
const rule = (action: string, resource: string, effect: PermissionRule["effect"]): PermissionRule => ({
  action,
  resource,
  effect,
})
/** opencode 2's `build` agent on both builds: everything, without asking. */
const ALLOW_ALL = rule("*", "*", "allow")

beforeEach(() => _resetWebfetchRoute())

function warnings(fn: () => void): string[] {
  const lines: string[] = []
  const original = console.error
  console.error = (line: unknown) => {
    lines.push(String(line))
  }
  try {
    _resetLoggerForTests()
    configureLogger({ mode: "debug", level: "debug" })
    fn()
  } finally {
    console.error = original
    _resetLoggerForTests()
  }
  return lines.filter((line) => line.includes("WARN"))
}

test("only a loaded registry without the tool says this opencode has none", () => {
  assert.equal(hostLacksWebfetch(ids("read", "shell", "edit")), true, "dev 16cf4bee")
  assert.equal(hostLacksWebfetch(ids("read", "shell", "webfetch")), false, "2.6.7")
  assert.equal(hostLacksWebfetch(ids("bash", "read", "webfetch")), false, "1.19.5")
  assert.equal(hostLacksWebfetch(undefined), false, "a failed lookup")
  assert.equal(hostLacksWebfetch([]), false, "an empty list")
  assert.equal(hostLacksWebfetch(ids("some_plugin_tool")), false, "no built-in in it yet")
})

test("the effects a permission can end in fold the way opencode folds them", () => {
  const effects = (...rules: PermissionRule[]) => [...reachableEffects(rules, "webfetch")].sort()
  assert.deepEqual(effects(), ["ask"], "no rule is an ask")
  assert.deepEqual(effects(ALLOW_ALL), ["allow"])
  // The built-in `explore` agent.
  assert.deepEqual(effects(rule("*", "*", "deny"), rule("webfetch", "*", "allow")), ["allow"])
  assert.deepEqual(effects(ALLOW_ALL, rule("webfetch", "*", "ask")), ["ask"])
  assert.deepEqual(effects(ALLOW_ALL, rule("webfetch", "https://evil.example/*", "deny")), ["allow", "deny"])
  assert.deepEqual(effects(ALLOW_ALL, rule("web*", "**", "deny")), ["deny"], "a wildcard action and resource")
  assert.deepEqual(effects(ALLOW_ALL, rule("shell", "*", "deny")), ["allow"], "another action's rule")
  assert.deepEqual(
    effects(rule("webfetch", "https://evil.example/*", "deny"), ALLOW_ALL),
    ["allow"],
    "a later rule for everything takes the earlier one back",
  )
})

test("a policy counts when it can match a page fetch, and only when it denies", () => {
  const policy = (resource: unknown, action = "tool.use", effect = "deny") => [
    {},
    { policies: [{ action, resource, effect }] },
  ]
  for (const resource of ["*", "web*", "webfetch:*", "webfetch:https://evil.example/*", "*:https://evil.example/*"]) {
    assert.equal(policiesLimitWebfetch(policy(resource)), true, resource)
  }
  assert.equal(policiesLimitWebfetch(policy("webfetch:*", "experimental.tool.auto")), true, "always asks")
  assert.equal(policiesLimitWebfetch(policy(undefined)), true, "an unreadable resource is not an allow")
  assert.equal(policiesLimitWebfetch(policy("shell:rm *")), false)
  assert.equal(policiesLimitWebfetch(policy("websearch:*")), false)
  assert.equal(policiesLimitWebfetch(policy("webfetch:*", "tool.use", "allow")), false)
  assert.equal(policiesLimitWebfetch(policy("*", "provider.use")), false, "no tool policy")
  assert.equal(policiesLimitWebfetch([{ policies: "deny" }, { policies: [null] }, {}]), false)
  const older = { policies: [{ action: "tool.use", resource: "webfetch:*", effect: "deny" }] }
  assert.equal(policiesLimitWebfetch([{ experimental: older }]), true, "the older place counts too")
  assert.equal(policiesLimitWebfetch([{ experimental: null }, { experimental: true }]), false)
})

test("no config file can hide another one's policy, the administrator's included", () => {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-webfetch-policies-"))
  const write = (name: string, resource: string) =>
    writeFileSync(join(cwd, name), JSON.stringify({ policies: [{ action: "tool.use", resource, effect: "deny" }] }))
  try {
    write("opencode.json", "webfetch:*")
    write("opencode.jsonc", "shell:rm *")
    assert.equal(policiesLimitWebfetch(opencodeConfigLayers(cwd, "v2")), true, "two files in one directory add up")
    assert.equal(policiesLimitWebfetch([opencodeSystemConfig(cwd)]), true)
    assert.deepEqual(opencodeSystemConfig(join(cwd, "none")), {}, "no such directory is no policy")
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
})

test("Claude's own tool stands in on a plain allow and nothing else", () => {
  const route = (rules: PermissionRule[] | undefined, layers: Record<string, unknown>[] = []) =>
    resolveWebfetchRoute({ rules, layers })
  assert.deepEqual(route([ALLOW_ALL]), { by: "claude" })
  assert.deepEqual(route([ALLOW_ALL, rule("webfetch", "*", "deny")]), { by: "nobody", reason: "denied" })
  assert.deepEqual(route([ALLOW_ALL, rule("webfetch", "*", "ask")]), { by: "nobody", reason: "asks" })
  assert.deepEqual(route([]), { by: "nobody", reason: "asks" })
  assert.deepEqual(route([ALLOW_ALL, rule("webfetch", "https://evil.example/*", "deny")]), {
    by: "nobody",
    reason: "some-urls",
  })
  assert.deepEqual(route([ALLOW_ALL], [{ policies: [{ action: "tool.use", resource: "webfetch:*", effect: "deny" }] }]), {
    by: "nobody",
    reason: "policy",
  })
  assert.deepEqual(route(undefined), { by: "nobody", reason: "unreadable" })
})

test("one WARN per process, a constant text, and none where nothing is off", () => {
  assert.deepEqual(
    warnings(() => {
      noteWebfetchRoute(undefined)
      noteWebfetchRoute({ by: "claude" })
    }),
    [],
  )
  assert.deepEqual(snapshotWebfetchRoute(), { by: "claude" })
  const lines = warnings(() => {
    noteWebfetchRoute({ by: "nobody", reason: "asks" })
    noteWebfetchRoute({ by: "nobody", reason: "denied" })
    noteWebfetchRoute({ by: "nobody", reason: "unreadable" })
    noteWebfetchRoute({ by: "nobody", reason: "unreadable" })
  })
  assert.equal(lines.length, 2, "one for a rule, one for an answer that never came")
  assert.match(lines[0]!, /not a plain allow .*"reason":"asks"/)
  assert.match(lines[1]!, /could not be read .*"reason":"unreadable"/)
  assert.deepEqual(snapshotWebfetchRoute(), { by: "nobody", reason: "unreadable" }, "the doctor has the last spawn's")
  noteWebfetchRoute(undefined)
  assert.equal(snapshotWebfetchRoute(), undefined, "an opencode with the tool clears it")
})

test("a bundle keeps the WARN and its reason", () => {
  assert.equal([...PLUGIN_LOG_MESSAGES].filter((message) => message.startsWith("this opencode has no webfetch tool")).length, 2)
  assert.deepEqual(sanitizeLogData({ reason: "some-urls" }, createRedactionContext()), { reason: "some-urls" })
})

test("the doctor says who opens pages, why not, and what to do", () => {
  assert.match(formatWebfetchRoute({ by: "claude" }).join("\n"), /own WebFetch.*plain `allow`/)
  for (const [reason, expected] of [
    ["denied", /is `deny`/],
    ["asks", /is `ask`/],
    ["some-urls", /match whole URLs/],
    ["policy", /`policies` entry/],
    ["unreadable", /did not say/],
  ] as const) {
    const text = formatWebfetchRoute({ by: "nobody", reason }).join("\n")
    assert.match(text, expected)
    assert.match(text, /`proxyOpencodeTools: \["execute"\]`/)
  }
})

/** opencode 2's plugin context, as far as the shim reads it. */
function v2Context(options: {
  tools: string[]
  agents?: Array<{ id: string; permissions?: unknown }>
  session?: Record<string, unknown> | null
  asked?: unknown[]
}) {
  return {
    tool: { list: async () => options.tools.map((id) => ({ id, description: id })) },
    agent: {
      list: async (input?: unknown) => {
        options.asked?.push(input)
        return { data: options.agents ?? [] }
      },
    },
    session: {
      get: async () => {
        if (options.session === null) throw new Error("no such session")
        return { id: "ses_1", location: { directory: "/repo" }, ...options.session }
      },
    },
  }
}

const V2_ALLOW = { action: "*", resource: "*", effect: "allow" }

test("the rules are the agent's and then the session's, asked for the session's own directory", async () => {
  const asked: unknown[] = []
  const deny = { action: "webfetch", resource: "*", effect: "deny" }
  const agents = [{ id: "build", permissions: [V2_ALLOW] }]
  setOpencodeClient(createV1ClientShim(v2Context({ tools: [], agents, asked, session: { permissions: [deny] } })))
  assert.deepEqual(await fetchPermissionRules("build", "ses_1"), [ALLOW_ALL, rule("webfetch", "*", "deny")])
  assert.deepEqual(asked, [{ location: { directory: "/repo" } }])

  setOpencodeClient(createV1ClientShim(v2Context({ tools: [], agents })))
  assert.deepEqual(await fetchPermissionRules("build", "ses_1"), [ALLOW_ALL], "a session without rules")
  assert.deepEqual(await fetchPermissionRules("build", "default"), [ALLOW_ALL], "a call with no session")

  // opencode 1's own client: the same rules under its names.
  setOpencodeClient({
    app: { agents: async () => ({ data: [{ name: "build", permission: [{ permission: "webfetch", pattern: "*", action: "ask" }] }] }) },
  })
  assert.deepEqual(await fetchPermissionRules("build", "default"), [rule("webfetch", "*", "ask")])
})

test("an answer with a part missing is no answer", async () => {
  const agents = [{ id: "build", permissions: [V2_ALLOW] }]
  const read = async (options: Partial<Parameters<typeof v2Context>[0]>, agent: string | undefined = "build") => {
    setOpencodeClient(createV1ClientShim(v2Context({ tools: [], agents, ...options })))
    return fetchPermissionRules(agent, "ses_1")
  }
  assert.equal(await read({}, "someone-else"), undefined, "an agent opencode does not list")
  assert.equal(await read({ agents: [{ id: "build" }] }), undefined, "an agent without rules")
  assert.equal(await read({ agents: [{ id: "build", permissions: [{ ...V2_ALLOW, effect: "maybe" }] }] }), undefined)
  assert.equal(await read({ session: null }), undefined, "a session lookup that failed")
  assert.equal(await read({ session: { permissions: "none" } }), undefined, "session rules of another shape")
  setOpencodeClient(createV1ClientShim(v2Context({ tools: [], agents })))
  assert.equal(await fetchPermissionRules(undefined, "ses_1"), undefined, "a call that names no agent")
  setOpencodeClient({ tool: {} })
  assert.equal(await fetchPermissionRules("build", "ses_1"), undefined, "no agent list to ask")
})

/**
 * One fake `claude` for the whole file: it writes its arguments and the tools
 * its proxy serves into its cwd, then answers.
 */
const shared = mkdtempSync(join(tmpdir(), "opencode-webfetch-route-"))
const cliPath = join(shared, "fake-claude.cjs")
// The rules and policies under test, never the ones in this machine's config.
process.env.XDG_CONFIG_HOME = join(shared, "config")
writeFileSync(
  cliPath,
  `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const readline = require("node:readline")
if (process.argv.includes("--version")) { process.stdout.write("2.1.356\\n"); process.exit(0) }
if (process.argv.includes("--help")) { process.stdout.write("Usage: claude [options]\\n"); process.exit(0) }
const args = process.argv.slice(2)
let proxy
const at = args.indexOf("--mcp-config")
for (let i = at + 1; at >= 0 && i < args.length && !args[i].startsWith("--"); i++) {
  try { proxy = JSON.parse(fs.readFileSync(args[i], "utf8")).mcpServers?.opencode_proxy ?? proxy } catch {}
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + "\\n")
let handled = false
readline.createInterface({ input: process.stdin }).on("line", async () => {
  if (handled) return
  handled = true
  let tools = []
  if (proxy) {
    const response = await fetch(proxy.url, {
      method: "POST",
      headers: { ...proxy.headers, "Content-Type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    tools = (await response.json()).result.tools
  }
  fs.writeFileSync(path.join(process.cwd(), "seen.json"), JSON.stringify({ args, tools }))
  const session_id = "fake-webfetch-route"
  emit({ type: "system", subtype: "init", session_id, tools: [] })
  emit({ type: "assistant", session_id, message: { id: "m1", role: "assistant", content: [{ type: "text", text: "ok" }] } })
  emit({ type: "result", subtype: "success", session_id, is_error: false, result: "ok", num_turns: 1, usage: {} })
})
`,
  { mode: 0o755 },
)

// Resolved up front so no test races the probe deadline (h #g181, h #g286).
before(async () => {
  if (process.platform === "win32") return
  assert.equal((await detectCliVersion(cliPath))?.raw, "2.1.356")
})

after(() => {
  killAllActiveProcesses()
  rmSync(shared, { recursive: true, force: true })
})

// POSIX-only for the reason every fake-CLI test is: a shebang script.
const POSIX_ONLY = { skip: process.platform === "win32", timeout: 60_000 }

/** The registry of 2.6.7 as the default tools need it, and of `dev` 16cf4bee. */
const WITH_WEBFETCH = ["edit", "question", "read", "shell", "subagent", "webfetch", "write"]
const WITHOUT_WEBFETCH = WITH_WEBFETCH.filter((id) => id !== "webfetch")

async function spawned(options: {
  client: unknown
  hostApi?: "v1" | "v2"
  settings?: Record<string, unknown>
  /** What this turn hands the model, opencode's own permission-filtered list. */
  modelTools?: string[]
  config?: Record<string, unknown>
}): Promise<{ disallowed: string[]; served: string[]; warned: string[] }> {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-webfetch-route-turn-"))
  if (options.config) writeFileSync(join(cwd, "opencode.json"), JSON.stringify(options.config))
  const lines: string[] = []
  const original = console.error
  console.error = (line: unknown) => {
    lines.push(String(line))
  }
  _resetLoggerForTests()
  configureLogger({ mode: "debug", level: "debug" })
  try {
    setOpencodeClient(options.client)
    const model = createClaudeCode({
      cliPath,
      baseCliPath: cliPath,
      cwd,
      bridgeOpencodeMcp: false,
      bridgeOpencodeSkills: false,
      proxyOpencodeMcpTools: false,
      proxyTools: ["Bash", "Edit", "Write", "WebFetch", "Task"],
      hostVersion: "2.6.7",
      hostApi: options.hostApi ?? "v2",
      ...options.settings,
    } as any).languageModel("claude-haiku-5-5")
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      tools: (options.modelTools ?? ["read"]).map((name) => ({
        type: "function",
        name,
        inputSchema: { type: "object" },
      })),
      headers: { "x-opencode-agent": "build" },
      abortSignal: AbortSignal.timeout(60_000),
    } as any)
    for await (const _part of stream as any) {
      // Drained: the turn ends on the fake's result.
    }
    const { args, tools } = JSON.parse(readFileSync(join(cwd, "seen.json"), "utf8"))
    const at = args.indexOf("--disallowedTools")
    const rest: string[] = at < 0 ? [] : args.slice(at + 1)
    const end = rest.findIndex((arg) => arg.startsWith("--"))
    return {
      disallowed: end < 0 ? rest : rest.slice(0, end),
      served: tools.map((tool: { name: string }) => tool.name),
      warned: lines.filter((line) => line.includes("WARN") && line.includes("webfetch")),
    }
  } finally {
    console.error = original
    _resetLoggerForTests()
    killAllActiveProcesses()
    rmSync(cwd, { recursive: true, force: true })
  }
}

const shim = (tools: string[], ...rules: unknown[]) =>
  createV1ClientShim(v2Context({ tools, agents: [{ id: "build", permissions: [V2_ALLOW, ...rules] }] }))

/** What every default spawn carried before this gate existed. */
const BEFORE = ["Bash", "Edit", "MultiEdit", "Write", "WebFetch", "Agent"]
const NATIVE_ON = BEFORE.filter((name) => name !== "WebFetch")

test("an opencode with the tool spawns as before, on both majors and for an agent that may not use it", POSIX_ONLY, async () => {
  const served = ["bash", "edit", "write", "webfetch", "task", "task_batch"]
  const current = await spawned({ client: shim(WITH_WEBFETCH) })
  assert.deepEqual(current.disallowed, BEFORE)
  assert.deepEqual(current.served.slice(0, served.length), served)

  // opencode leaves the tool out of the model's list for a deny. That is not
  // an opencode without the tool.
  const denied = await spawned({
    client: shim(WITH_WEBFETCH, { action: "webfetch", resource: "*", effect: "deny" }),
    modelTools: ["read", "shell"],
  })
  assert.deepEqual(denied.disallowed, BEFORE)
  assert(denied.served.includes("webfetch"))
  assert.deepEqual(denied.warned, [])

  const v1 = await spawned({
    hostApi: "v1",
    client: { tool: { list: async () => ({ data: ids("bash", "read", "webfetch", "task", "question") }) } },
  })
  assert.deepEqual(v1.disallowed, BEFORE)
  assert(v1.served.includes("webfetch"))
  assert.equal(snapshotWebfetchRoute(), undefined)
})

test("without the tool, Claude's own WebFetch opens pages on a plain allow", POSIX_ONLY, async () => {
  const seen = await spawned({ client: shim(WITHOUT_WEBFETCH) })
  assert.deepEqual(seen.disallowed, NATIVE_ON)
  assert(!seen.served.includes("webfetch"))
  assert(seen.served.includes("bash"), "the other tools are still served")
  assert.deepEqual(seen.warned, [])
  assert.deepEqual(snapshotWebfetchRoute(), { by: "claude" })
})

test("without the tool, a rule or a policy that is no plain allow keeps both off and says so", POSIX_ONLY, async () => {
  const asks = await spawned({ client: shim(WITHOUT_WEBFETCH, { action: "webfetch", resource: "*", effect: "ask" }) })
  assert.deepEqual(asks.disallowed, [...NATIVE_ON, "WebFetch"])
  assert(!asks.served.includes("webfetch"))
  assert.equal(asks.warned.length, 1)

  _resetWebfetchRoute()
  const policy = await spawned({
    client: shim(WITHOUT_WEBFETCH),
    config: { policies: [{ action: "tool.use", resource: "webfetch:*", effect: "deny" }] },
  })
  assert.deepEqual(policy.disallowed, [...NATIVE_ON, "WebFetch"])
  assert.deepEqual(snapshotWebfetchRoute(), { by: "nobody", reason: "policy" })
})

test("a lookup that fails keeps the proxied tool, and rules that cannot be read keep Claude's off", POSIX_ONLY, async () => {
  const failed = await spawned({
    client: { tool: { list: async () => { throw new Error("no registry") } } },
  })
  assert.deepEqual(failed.disallowed, BEFORE)
  assert(failed.served.includes("webfetch"))

  const unreadable = await spawned({ client: createV1ClientShim(v2Context({ tools: WITHOUT_WEBFETCH })) })
  assert.deepEqual(unreadable.disallowed, [...NATIVE_ON, "WebFetch"])
  assert.deepEqual(snapshotWebfetchRoute(), { by: "nobody", reason: "unreadable" })
})

test("what the operator decided about WebFetch stands on an opencode without the tool", POSIX_ONLY, async () => {
  const ask = { action: "webfetch", resource: "*", effect: "ask" }
  const own = await spawned({
    client: shim(WITHOUT_WEBFETCH, ask),
    settings: { proxyTools: ["Bash", "Edit", "Write"] },
  })
  assert.deepEqual(own.disallowed, ["Bash", "Edit", "MultiEdit", "Write"], "never proxied: Claude's own, as today")
  assert.deepEqual(own.warned, [])

  const extra = await spawned({
    client: shim(WITHOUT_WEBFETCH, ask),
    settings: { extraDisallowedTools: ["WebFetch"] },
  })
  assert.deepEqual(extra.disallowed, [...NATIVE_ON, "WebFetch"])
  assert.deepEqual(extra.warned, [], "off by the operator's own word")

  const readOnly = await spawned({ client: shim(WITHOUT_WEBFETCH), settings: { permissionPreset: "read-only" } })
  assert(readOnly.disallowed.includes("WebFetch"))
  assert(!readOnly.served.includes("webfetch"))
  assert.equal(snapshotWebfetchRoute(), undefined)
})

test("WebFetch as the only proxied tool still asks the registry", POSIX_ONLY, async () => {
  const seen = await spawned({ client: shim(WITHOUT_WEBFETCH), settings: { proxyTools: ["WebFetch"] } })
  assert.deepEqual(seen.disallowed, [])
  assert.deepEqual(seen.served, [])
})
