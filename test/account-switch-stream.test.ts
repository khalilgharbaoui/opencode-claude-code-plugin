/**
 * `--allow-account-switch` through real `doStream` turns (h #g340): a fake CLI
 * reached through two account providers' wrappers over one opencode session,
 * read for the argv every spawn got.
 *
 * Claude Code 2.1.341 began rolling out a refusal to continue another
 * account's session in `claude -p`, and the account carry (h #g218, h #g226,
 * h #g236) resumes exactly that. A real refusal cannot be produced on demand,
 * so this pins where the flag goes: beside a plain `--resume` of a transcript
 * the plugin carried here from another account (by hand, by `"auto"`, after an
 * eviction, after a restart), and nowhere else (a fresh spawn, a same-account
 * resume, a binary whose `--help` does not list it, `crossAccountResume:
 * false`, a cross-group start).
 *
 * Every account runtime lands under a throwaway HOME and `XDG_CACHE_HOME`, as
 * in `test/account-groups.test.ts`. POSIX only: the fake CLI is a node script
 * behind the generated bash wrappers.
 *
 * Usage: npx tsx --test test/account-switch-stream.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"

const HOME = mkdtempSync(join(tmpdir(), "opencode-account-switch-home-"))
const originalHome = process.env.HOME
const originalCache = process.env.XDG_CACHE_HOME
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.HOME = HOME
process.env.XDG_CACHE_HOME = join(HOME, "cache")
delete process.env.CLAUDE_CONFIG_DIR

const { ensureAccountRuntime } = await import("../src/accounts.js")
const { ALLOW_ACCOUNT_SWITCH_FLAG, _resetCarriedTranscripts } = await import(
  "../src/account-switch.js"
)
const { _resetAccountOverrides } = await import("../src/account-failover.js")
const { _setResumeStorePath } = await import("../src/session-resume-store.js")
const { encodeCwd } = await import("../src/claude-session-bun.js")
const {
  deleteActiveProcessAndWait,
  deleteClaudeSessionId,
  getClaudeSessionId,
  releaseIdleForHandover,
  sessionKey,
} = await import("../src/session-manager.js")
const { _clearCache, detectCliSupportsFlag, detectCliVersion } = await import(
  "../src/cli-version.js"
)
const { createClaudeCode } = await import("../src/index.js")

after(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalCache
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  rmSync(HOME, { recursive: true, force: true })
})

const ACCOUNTS = ["alpha", "beta"]
const MODEL = "claude-test-account-switch"

const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const assistantText = (text: string) =>
  ({ role: "assistant", content: [{ type: "text", text }] }) as any

const BEFORE = [
  { role: "system", content: "You are a helpful assistant." },
  userText("The project codename is MARLIN. Reply OK."),
] as any
const AFTER = [...BEFORE, assistantText("MARLIN"), userText("What is the codename?")] as any
const LATER = [...AFTER, assistantText("MARLIN"), userText("And once more?")] as any

const contextFor = (provider: string) => `context=${JSON.stringify([provider, null])}`

/**
 * A fake `claude` whose `--help` lists `--allow-account-switch` or not, as
 * 2.1.346 and 2.1.332 do, and whose alpha account is out of usage for any
 * message holding LIMITME (`"auto"` moves that one to beta).
 */
async function createFixture(opts: { helpListsFlag?: boolean; extra?: Record<string, unknown> } = {}) {
  const helpListsFlag = opts.helpListsFlag !== false
  const cwd = mkdtempSync(join(tmpdir(), "opencode-account-switch-e2e-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const eventsPath = join(cwd, "events.jsonl")
  writeFileSync(eventsPath, "")
  const help = [
    "Usage: claude [options] [command] [prompt]",
    "",
    "Options:",
    ...(helpListsFlag ? ["  --allow-account-switch  When resuming, let your claude.ai account continue (only works with --print)"] : []),
    "  -p, --print  Print response and exit",
    "  --input-format <format>  \"text\" (default), or \"stream-json\"",
    "  --output-format <format>  \"text\", \"json\" or \"stream-json\"",
    "",
  ].join("\n")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")
const args = process.argv.slice(2)
const record = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(event) + "\\n")
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
if (args.includes("--version")) {
  process.stdout.write("2.1.346\\n")
  process.exit(0)
}
if (args.includes("--help")) {
  process.stdout.write(${JSON.stringify(help)})
  process.exit(0)
}
const configDir = process.env.CLAUDE_CONFIG_DIR || ""
const at = args.indexOf("--resume")
const sessionId = at >= 0 ? args[at + 1] : "claude-on-" + (configDir.endsWith(".claude-beta") ? "beta" : "alpha")
record({ type: "spawn", args, sessionId, configDir })
emit({ type: "system", subtype: "init", session_id: sessionId })
let replies = 0
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type !== "user") return
  record({ type: "input", sessionId, envelope })
  if (JSON.stringify(envelope).includes("LIMITME") && configDir.endsWith(".claude-alpha")) {
    const text = "You've hit your session limit · resets 11pm"
    emit({ type: "assistant", uuid: sessionId + "-a" + (++replies), session_id: sessionId, error: "rate_limit", is_api_error_message: true, message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text }] } })
    emit({ type: "result", subtype: "success", session_id: sessionId, is_error: true, num_turns: 1, result: text, usage: { input_tokens: 0, output_tokens: 0 } })
    return
  }
  emit({ type: "assistant", uuid: sessionId + "-a" + (++replies), session_id: sessionId, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "MARLIN" }] } })
  emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, usage: { input_tokens: 9, output_tokens: 4 } })
})
`,
    { mode: 0o755 },
  )
  // The wrappers live at one path per account for the whole file, so a flag
  // answer cached for an earlier fixture's binary must not answer for this one.
  _clearCache()
  _resetCarriedTranscripts()
  _resetAccountOverrides()
  _setResumeStorePath(join(cwd, "state", "claude-sessions.json"))

  const runtimes: Record<string, { cliPath: string; configDir: string }> = {}
  const providers: Record<string, ReturnType<typeof createClaudeCode>> = {}
  for (const account of ACCOUNTS) {
    const runtime = await ensureAccountRuntime(account, cliPath)
    runtimes[account] = { cliPath: runtime.cliPath, configDir: runtime.configDir! }
    providers[account] = createClaudeCode({
      cliPath: runtime.cliPath,
      baseCliPath: cliPath,
      configDir: runtime.configDir,
      providerID: `claude-code-${account}`,
      account,
      failoverAccounts: [...ACCOUNTS],
      cwd,
      bridgeOpencodeMcp: false,
      proxyOpencodeMcpTools: false,
      proxyTools: [],
      interactive: false,
      autoContinueIncompleteTurns: false,
      ...(opts.extra ?? {}),
    } as any)
  }

  const keys: string[] = []
  const key = (account: string) => {
    const k = sessionKey(cwd, `${MODEL}::tools::ses_switch::${contextFor(`claude-code-${account}`)}`)
    if (!keys.includes(k)) keys.push(k)
    return k
  }
  const events = () =>
    readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as any)

  return {
    key,
    configDir: (account: string) => runtimes[account]!.configDir,
    spawns: () => events().filter((event) => event.type === "spawn"),
    lastInput: () => JSON.stringify(events().filter((e) => e.type === "input").at(-1)?.envelope),
    transcriptPath: (account: string, id: string) =>
      join(runtimes[account]!.configDir, "projects", encodeCwd(cwd), `${id}.jsonl`),
    /** What the real CLI leaves behind after a turn: its transcript. */
    writeTranscript(account: string, id: string) {
      const dir = join(runtimes[account]!.configDir, "projects", encodeCwd(cwd))
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${id}.jsonl`), '{"type":"user"}\n')
    },
    async turn(account: string, prompt: any[]) {
      key(account)
      const call: LanguageModelV3CallOptions = {
        prompt,
        headers: { "x-session-affinity": "ses_switch" },
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }],
        abortSignal: AbortSignal.timeout(60_000),
      } as any
      const response = await providers[account]!.languageModel(MODEL).doStream(call)
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of response.stream) {
        if (part.type === "error") throw (part as any).error
        parts.push(part)
      }
      return parts
    },
    /** A child that went away (idle eviction, a crash): the id stays. */
    async evict(account: string) {
      await deleteActiveProcessAndWait(key(account))
    },
    /** A new opencode process: no child, nothing in memory, the records on disk. */
    async restart() {
      await releaseIdleForHandover()
      _resetCarriedTranscripts()
      for (const k of keys) assert.equal(getClaudeSessionId(k), undefined)
    },
    async warm() {
      for (const account of ACCOUNTS) {
        let ok = false
        for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
          ok = !!(await detectCliVersion(runtimes[account]!.cliPath))
        }
        if (!ok) throw new Error(`the fake CLI never answered --version for ${account}`)
        // Warmed here, outside the window a test measures (h #g286).
        await detectCliSupportsFlag(runtimes[account]!.cliPath, ALLOW_ACCOUNT_SWITCH_FLAG)
      }
    },
    async cleanup() {
      for (const k of keys) {
        await deleteActiveProcessAndWait(k)
        deleteClaudeSessionId(k)
      }
      _setResumeStorePath(null)
      _resetCarriedTranscripts()
      _resetAccountOverrides()
      _clearCache()
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

const E2E = {
  timeout: 90_000,
  skip: process.platform === "win32" ? "the fake-CLI and wrapper harness is POSIX-only" : false,
} as const

/** The session a spawn resumed, and whether it said the account may differ. */
function resumeOf(spawn: { args: string[] }): { resumed?: string; allowed: boolean; fork: boolean } {
  const at = spawn.args.indexOf("--resume")
  return {
    resumed: at >= 0 ? spawn.args[at + 1] : undefined,
    allowed: spawn.args.includes(ALLOW_ACCOUNT_SWITCH_FLAG),
    fork: spawn.args.includes("--fork-session"),
  }
}

test("a by-hand switch resumes the carried conversation with --allow-account-switch", E2E, async () => {
  const fake = await createFixture()
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    await fake.turn("beta", [...AFTER])

    const [first, second] = fake.spawns()
    // The conversation began on alpha with a fresh spawn: nothing to allow.
    assert.deepEqual(resumeOf(first), { resumed: undefined, allowed: false, fork: false })
    // Carried to beta and resumed there, saying so.
    assert.equal(second.configDir, fake.configDir("beta"))
    assert.deepEqual(resumeOf(second), { resumed: "claude-on-alpha", allowed: true, fork: false })
    const at = second.args.indexOf("--resume")
    assert.deepEqual(second.args.slice(at, at + 3), ["--resume", "claude-on-alpha", ALLOW_ACCOUNT_SWITCH_FLAG])
    assert.ok(existsSync(fake.transcriptPath("beta", "claude-on-alpha")))
    assert.ok(!fake.lastInput().includes("conversation_history"))
  } finally {
    await fake.cleanup()
  }
})

test("a carried copy keeps the flag when its child goes away; a same-account resume never had it", E2E, async () => {
  const fake = await createFixture()
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")

    // Same account: alpha's child goes away, and the next turn resumes alpha's
    // own conversation, which began there.
    await fake.evict("alpha")
    await fake.turn("alpha", [...AFTER])
    assert.deepEqual(resumeOf(fake.spawns()[1]), { resumed: "claude-on-alpha", allowed: false, fork: false })

    // Carried to beta, then beta's child goes away: the next spawn on beta
    // resumes the same carried copy and still says so.
    await fake.turn("beta", [...LATER])
    assert.deepEqual(resumeOf(fake.spawns()[2]), { resumed: "claude-on-alpha", allowed: true, fork: false })
    await fake.evict("beta")
    await fake.turn("beta", [...LATER, assistantText("MARLIN"), userText("Last one?")])
    const fourth = fake.spawns()[3]
    assert.equal(fourth.configDir, fake.configDir("beta"))
    assert.deepEqual(resumeOf(fourth), { resumed: "claude-on-alpha", allowed: true, fork: false })
  } finally {
    await fake.cleanup()
  }
})

test("after a restart the carried copy is still resumed with the flag, from its resume record", E2E, async () => {
  const fake = await createFixture()
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    await fake.turn("beta", [...AFTER])
    assert.equal(resumeOf(fake.spawns()[1]).allowed, true)

    await fake.restart()
    await fake.turn("beta", [...LATER])
    const third = fake.spawns()[2]
    assert.equal(third.configDir, fake.configDir("beta"))
    assert.deepEqual(resumeOf(third), { resumed: "claude-on-alpha", allowed: true, fork: false })
    assert.ok(!fake.lastInput().includes("conversation_history"), "resumed, not replayed")
  } finally {
    await fake.cleanup()
  }
})

test("the same restart on the account the conversation began on resumes without the flag", E2E, async () => {
  const fake = await createFixture()
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    await fake.restart()
    await fake.turn("alpha", [...AFTER])
    assert.deepEqual(resumeOf(fake.spawns()[1]), { resumed: "claude-on-alpha", allowed: false, fork: false })
  } finally {
    await fake.cleanup()
  }
})

test("accountFailover \"auto\" resumes the carried conversation on the next account with the flag", E2E, async () => {
  const fake = await createFixture({ extra: { accountFailover: "auto" } })
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    const limited = [...BEFORE, assistantText("MARLIN"), userText("LIMITME what next?")] as any
    const parts = await fake.turn("alpha", limited)
    const finish = parts.find((part) => part.type === "finish") as any
    assert.equal(finish.finishReason.unified, "stop", "beta served the turn alpha could not")

    const spawns = fake.spawns()
    assert.equal(spawns.length, 2)
    assert.equal(spawns[1].configDir, fake.configDir("beta"))
    assert.deepEqual(resumeOf(spawns[1]), { resumed: "claude-on-alpha", allowed: true, fork: false })
  } finally {
    await fake.cleanup()
  }
})

test("a claude whose --help does not list the flag never gets it, and the carry still happens", E2E, async () => {
  const fake = await createFixture({ helpListsFlag: false })
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    await fake.turn("beta", [...AFTER])
    // 2.1.332 dies at startup on the flag (measured), so it must not be sent.
    assert.deepEqual(resumeOf(fake.spawns()[1]), { resumed: "claude-on-alpha", allowed: false, fork: false })
    assert.ok(existsSync(fake.transcriptPath("beta", "claude-on-alpha")))
  } finally {
    await fake.cleanup()
  }
})

test("crossAccountResume: false replays the switch, so nothing is resumed or allowed", E2E, async () => {
  const fake = await createFixture({ extra: { crossAccountResume: false } })
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    await fake.turn("beta", [...AFTER])
    assert.deepEqual(resumeOf(fake.spawns()[1]), { resumed: undefined, allowed: false, fork: false })
    assert.ok(fake.lastInput().includes("conversation_history"), "the thread is replayed")
  } finally {
    await fake.cleanup()
  }
})

test("a switch across account groups starts fresh, so nothing is resumed or allowed", E2E, async () => {
  const fake = await createFixture({ extra: { accountGroups: { beta: "work" } } })
  try {
    await fake.warm()
    await fake.turn("alpha", [...BEFORE])
    fake.writeTranscript("alpha", "claude-on-alpha")
    await fake.turn("beta", [...AFTER])
    assert.deepEqual(resumeOf(fake.spawns()[1]), { resumed: undefined, allowed: false, fork: false })
    assert.ok(!existsSync(fake.transcriptPath("beta", "claude-on-alpha")), "nothing was copied")
  } finally {
    await fake.cleanup()
  }
})
