/**
 * The resume record's account after an opencode restart (h #g341).
 *
 * A failover override (the switch form's pick, `"auto"`, a by-hand override)
 * lives in memory only. While it holds, a conversation that began on account
 * alpha is carried into beta's config dir and continued there, and the resume
 * record written at each result names beta: its binary, its config dir, its
 * account. A restart forgets the override, so the next turn on alpha's
 * provider spawns as alpha again, and the restart lookup (`findResumePoint`)
 * reads a record that names the OTHER account.
 *
 * What that lookup used to do, measured here before the fix with a fake CLI
 * that keeps real transcripts per config dir:
 *
 *  - POSIX (one wrapper per account): the record's `cliPath` is beta's
 *    wrapper, so the lookup refused it as `another-claude-binary` and the
 *    whole thread was replayed as text into a fresh session on alpha.
 *  - Windows (one `cliPath` for every account, h #g221): the binary matched,
 *    the lookup asked for the transcript under ALPHA's config dir, found the
 *    stale original the carry had left there (a carry never moves or deletes
 *    its source, h #g218), and resumed it: Claude continued without the turns
 *    it had answered on beta.
 *
 * Both now carry beta's copy home first (longest copy wins, a taken path takes
 * a fresh id) and resume that, with `--allow-account-switch` because the copy
 * came from another account's dir (h #g340). Every refusal replays, and none
 * of them resumes the stale copy.
 *
 * Every account runtime lands under a throwaway HOME and `XDG_CACHE_HOME`, as
 * in `test/account-switch-stream.test.ts`. The fake is a node script, run
 * behind the generated bash wrappers on the POSIX plan and directly on the
 * Windows plan (`_setAccountRuntimePlatform("win32")`), so the file is POSIX
 * only.
 *
 * Usage: npx tsx --test test/resume-record-account.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"

const HOME = mkdtempSync(join(tmpdir(), "opencode-resume-account-home-"))
const originalHome = process.env.HOME
const originalCache = process.env.XDG_CACHE_HOME
const originalConfigDir = process.env.CLAUDE_CONFIG_DIR
process.env.HOME = HOME
process.env.XDG_CACHE_HOME = join(HOME, "cache")
delete process.env.CLAUDE_CONFIG_DIR

const { _setAccountRuntimePlatform, ensureAccountRuntime } = await import("../src/accounts.js")
const { ALLOW_ACCOUNT_SWITCH_FLAG, _resetCarriedTranscripts } = await import(
  "../src/account-switch.js"
)
const { _resetAccountOverrides, setAccountOverride } = await import("../src/account-failover.js")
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
const { _resetLoggerForTests, configureLogger } = await import("../src/logger.js")
const { createClaudeCode } = await import("../src/index.js")

after(() => {
  _setAccountRuntimePlatform(null)
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  if (originalCache === undefined) delete process.env.XDG_CACHE_HOME
  else process.env.XDG_CACHE_HOME = originalCache
  if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
  else process.env.CLAUDE_CONFIG_DIR = originalConfigDir
  rmSync(HOME, { recursive: true, force: true })
})

const ACCOUNTS = ["alpha", "beta"]
const MODEL = "claude-test-resume-account"

const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const assistantText = (text: string) =>
  ({ role: "assistant", content: [{ type: "text", text }] }) as any

// One codeword per turn, so the transcript a resume reads says which turns it
// holds: MARLIN was answered on alpha, PIKE on beta.
const FIRST = [
  { role: "system", content: "You are a helpful assistant." },
  userText("The first codeword is MARLIN. Reply OK."),
] as any
const SECOND = [...FIRST, assistantText("OK"), userText("The second codeword is PIKE. Reply OK.")] as any
const THIRD = [...SECOND, assistantText("OK"), userText("Name both codewords.")] as any

const contextFor = (provider: string) => `context=${JSON.stringify([provider, null])}`

type Platform = "posix" | "win32"

/**
 * A fake `claude` that behaves like the real one where this question lives: a
 * session is a transcript under `CLAUDE_CONFIG_DIR/projects/<encoded cwd>/`, a
 * `--resume` reads that file (and fails the way 2.1.x does when it is not
 * there), and every message and reply is appended to it. Each spawn records
 * the user texts the transcript it resumed already held.
 */
async function createFixture(opts: { platform: Platform; extra?: Record<string, unknown> }) {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-resume-account-e2e-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const eventsPath = join(cwd, "events.jsonl")
  writeFileSync(eventsPath, "")
  const encoded = encodeCwd(cwd)
  const help = [
    "Usage: claude [options] [command] [prompt]",
    "",
    "Options:",
    "  --allow-account-switch  When resuming, let your claude.ai account continue (only works with --print)",
    "  -p, --print  Print response and exit",
    "",
  ].join("\n")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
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
const account = configDir.endsWith(".claude-beta") ? "beta" : configDir.endsWith(".claude-alpha") ? "alpha" : "none"
const at = args.indexOf("--resume")
const sessionId = at >= 0 ? args[at + 1] : "claude-on-" + account
const file = path.join(configDir, "projects", ${JSON.stringify(encoded)}, sessionId + ".jsonl")
let history = []
if (at >= 0) {
  if (!fs.existsSync(file)) {
    record({ type: "spawn", args, sessionId, configDir, account, history: null })
    process.stderr.write("No conversation found with session ID: " + sessionId + "\\n")
    process.exit(1)
  }
  history = fs.readFileSync(file, "utf8").trim().split("\\n").filter(Boolean)
    .map((line) => JSON.parse(line)).filter((entry) => entry.type === "user").map((entry) => entry.text)
}
record({ type: "spawn", args, sessionId, configDir, account, history })
fs.mkdirSync(path.dirname(file), { recursive: true })
emit({ type: "system", subtype: "init", session_id: sessionId })
let replies = 0
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type !== "user") return
  const content = envelope.message && envelope.message.content
  const text = typeof content === "string" ? content : (content || []).map((block) => block.text || "").join("\\n")
  record({ type: "input", sessionId, account, text })
  fs.appendFileSync(file, JSON.stringify({ type: "user", text }) + "\\n")
  fs.appendFileSync(file, JSON.stringify({ type: "assistant", text: "OK" }) + "\\n")
  emit({ type: "assistant", uuid: sessionId + "-a" + (++replies), session_id: sessionId, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "OK" }] } })
  emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, usage: { input_tokens: 9, output_tokens: 4 } })
})
`,
    { mode: 0o755 },
  )
  _setAccountRuntimePlatform(opts.platform === "win32" ? "win32" : null)
  _clearCache()
  _resetCarriedTranscripts()
  _resetAccountOverrides()
  const storePath = join(cwd, "state", "claude-sessions.json")
  _setResumeStorePath(storePath)

  const runtimes: Record<string, { cliPath: string; configDir: string; accountInProcess?: boolean }> = {}
  let providers: Record<string, ReturnType<typeof createClaudeCode>> = {}
  for (const account of ACCOUNTS) {
    const runtime = await ensureAccountRuntime(account, cliPath)
    runtimes[account] = {
      cliPath: runtime.cliPath,
      configDir: runtime.configDir!,
      ...(runtime.accountInProcess ? { accountInProcess: true } : {}),
    }
  }
  const build = (extra: Record<string, unknown>) => {
    providers = {}
    for (const account of ACCOUNTS) {
      providers[account] = createClaudeCode({
        cliPath: runtimes[account]!.cliPath,
        baseCliPath: cliPath,
        configDir: runtimes[account]!.configDir,
        accountInProcess: runtimes[account]!.accountInProcess,
        providerID: `claude-code-${account}`,
        account,
        failoverAccounts: [...ACCOUNTS],
        cwd,
        bridgeOpencodeMcp: false,
        proxyOpencodeMcpTools: false,
        proxyTools: [],
        interactive: false,
        autoContinueIncompleteTurns: false,
        ...extra,
      } as any)
    }
  }
  build(opts.extra ?? {})

  const keys: string[] = []
  const key = (account: string) => {
    const k = sessionKey(cwd, `${MODEL}::tools::ses_resume::${contextFor(`claude-code-${account}`)}`)
    if (!keys.includes(k)) keys.push(k)
    return k
  }
  const events = () =>
    readFileSync(eventsPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as any)
  const projectsDir = (account: string) => join(runtimes[account]!.configDir, "projects", encoded)

  return {
    runtimes,
    configDir: (account: string) => runtimes[account]!.configDir,
    spawns: () => events().filter((event) => event.type === "spawn"),
    inputs: () => events().filter((event) => event.type === "input"),
    transcriptPath: (account: string, id: string) => join(projectsDir(account), `${id}.jsonl`),
    transcripts: (account: string) =>
      existsSync(projectsDir(account)) ? readdirSync(projectsDir(account)).sort() : [],
    async turn(account: string, prompt: any[]) {
      key(account)
      const call: LanguageModelV3CallOptions = {
        prompt,
        headers: { "x-session-affinity": "ses_resume" },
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
    /**
     * A new opencode process: no child, no session id, no carried-copy memory
     * and no failover override in memory, the resume records on disk only.
     * `extra` is the new process's provider options, for a config change made
     * across the restart.
     */
    async restart(extra?: Record<string, unknown>) {
      await releaseIdleForHandover()
      _resetCarriedTranscripts()
      _resetAccountOverrides()
      _setResumeStorePath(storePath)
      for (const k of keys) assert.equal(getClaudeSessionId(k), undefined)
      if (extra) build(extra)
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
      _setAccountRuntimePlatform(null)
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

/** The session a spawn resumed, and whether it said the account may differ. */
function resumeOf(spawn: { args: string[] }): { resumed?: string; allowed: boolean } {
  const at = spawn.args.indexOf("--resume")
  return {
    resumed: at >= 0 ? spawn.args[at + 1] : undefined,
    allowed: spawn.args.includes(ALLOW_ACCOUNT_SWITCH_FLAG),
  }
}

/**
 * Alpha answers the first turn, an override moves the second to beta (the
 * carry copies alpha's transcript there), then opencode restarts.
 */
async function failOverThenRestart(
  fake: Awaited<ReturnType<typeof createFixture>>,
  opts: { restartExtra?: Record<string, unknown> } = {},
) {
  await fake.warm()
  await fake.turn("alpha", [...FIRST])
  setAccountOverride("alpha", "beta")
  await fake.turn("alpha", [...SECOND])
  const [first, second] = fake.spawns()
  assert.equal(first.account, "alpha")
  assert.equal(second.account, "beta", "the override moved the second turn to beta")
  await fake.restart(opts.restartExtra)
}

/** The restart turn: alpha's provider again, with no override. */
async function turnAfterRestart(fake: Awaited<ReturnType<typeof createFixture>>) {
  await fake.turn("alpha", [...THIRD])
  return fake.spawns().at(-1)!
}

const E2E = {
  timeout: 90_000,
  skip: process.platform === "win32" ? "the fake-CLI and wrapper harness is POSIX-only" : false,
} as const

for (const platform of ["posix", "win32"] as const) {
  const plan = platform === "win32" ? "on the Windows plan" : "with POSIX wrappers"

  test(`${plan}: the turn on beta was a carried resume, and the record names beta`, E2E, async () => {
    const fake = await createFixture({ platform })
    try {
      await failOverThenRestart(fake)
      const second = fake.spawns()[1]
      assert.deepEqual(resumeOf(second), { resumed: "claude-on-alpha", allowed: true })
      assert.deepEqual(second.history, ["The first codeword is MARLIN. Reply OK."])
      // The carry copied, it never moved: alpha still holds the original,
      // which now lacks the turn beta answered.
      assert.deepEqual(fake.transcripts("alpha"), ["claude-on-alpha.jsonl"])
      assert.deepEqual(fake.transcripts("beta"), ["claude-on-alpha.jsonl"])
      const stale = readFileSync(fake.transcriptPath("alpha", "claude-on-alpha"), "utf8")
      assert.doesNotMatch(stale, /PIKE/)
    } finally {
      await fake.cleanup()
    }
  })

  test(`${plan}: after a restart drops the override, alpha resumes beta's copy carried home, not its own stale one`, E2E, async () => {
    const fake = await createFixture({ platform })
    try {
      await failOverThenRestart(fake)
      const third = await turnAfterRestart(fake)
      assert.equal(third.account, "alpha", "no override after the restart")
      // Resumed, not replayed, and resumed from the copy that holds beta's turn.
      const { resumed, allowed } = resumeOf(third)
      assert.ok(resumed, `the restart turn resumed a session (args: ${third.args.join(" ")})`)
      assert.deepEqual(third.history, [
        "The first codeword is MARLIN. Reply OK.",
        "The second codeword is PIKE. Reply OK.",
      ])
      assert.doesNotMatch(fake.inputs().at(-1)!.text, /conversation_history/)
      // Alpha's own path was taken by the stale original, so the carried copy
      // took a fresh id (h #g218), and the original is left as it was.
      assert.notEqual(resumed, "claude-on-alpha")
      assert.ok(existsSync(fake.transcriptPath("alpha", resumed!)))
      assert.doesNotMatch(readFileSync(fake.transcriptPath("alpha", "claude-on-alpha"), "utf8"), /PIKE/)
      // A copy from another account's dir (h #g340).
      assert.equal(allowed, true)
      // Beta's copy is untouched.
      assert.doesNotMatch(readFileSync(fake.transcriptPath("beta", "claude-on-alpha"), "utf8"), /Name both/)
    } finally {
      await fake.cleanup()
    }
  })

  test(`${plan}: the conversation carried home keeps resuming on alpha after the next restart`, E2E, async () => {
    const fake = await createFixture({ platform })
    try {
      await failOverThenRestart(fake)
      const third = await turnAfterRestart(fake)
      const carriedHome = resumeOf(third).resumed
      // Another restart: the record now names alpha and the copy it wrote.
      await fake.restart()
      await fake.turn("alpha", [...THIRD, assistantText("OK"), userText("Once more?")])
      const fourth = fake.spawns().at(-1)!
      assert.equal(fourth.account, "alpha")
      assert.equal(resumeOf(fourth).resumed, carriedHome)
      assert.deepEqual(fourth.history, [
        "The first codeword is MARLIN. Reply OK.",
        "The second codeword is PIKE. Reply OK.",
        "Name both codewords.",
      ])
      // Still the copy carried in from beta, so the flag stays (h #g340).
      assert.equal(resumeOf(fourth).allowed, true)
    } finally {
      await fake.cleanup()
    }
  })

  test(`${plan}: beta's copy gone replays the thread and never resumes alpha's stale copy`, E2E, async () => {
    const fake = await createFixture({ platform })
    try {
      await failOverThenRestart(fake)
      rmSync(fake.transcriptPath("beta", "claude-on-alpha"))
      const third = await turnAfterRestart(fake)
      assert.equal(resumeOf(third).resumed, undefined, `no resume (args: ${third.args.join(" ")})`)
      assert.match(fake.inputs().at(-1)!.text, /conversation_history/)
      assert.match(fake.inputs().at(-1)!.text, /PIKE/)
    } finally {
      await fake.cleanup()
    }
  })

  test(`${plan}: crossAccountResume: false replays after the restart, as it replayed the switch`, E2E, async () => {
    const fake = await createFixture({ platform, extra: { crossAccountResume: false } })
    try {
      await failOverThenRestart(fake)
      // The switch itself replayed into a fresh session on beta.
      assert.deepEqual(resumeOf(fake.spawns()[1]), { resumed: undefined, allowed: false })
      const third = await turnAfterRestart(fake)
      assert.equal(resumeOf(third).resumed, undefined, `no resume (args: ${third.args.join(" ")})`)
      assert.match(fake.inputs().at(-1)!.text, /conversation_history/)
      assert.deepEqual(fake.transcripts("alpha"), ["claude-on-alpha.jsonl"], "nothing carried into alpha")
    } finally {
      await fake.cleanup()
    }
  })

  test(`${plan}: beta in another account group after the restart is not carried home and not resumed stale`, E2E, async () => {
    const fake = await createFixture({ platform })
    try {
      await failOverThenRestart(fake, {
        restartExtra: { accountGroups: { beta: "work" } },
      })
      const third = await turnAfterRestart(fake)
      assert.equal(resumeOf(third).resumed, undefined, `no resume (args: ${third.args.join(" ")})`)
      assert.deepEqual(fake.transcripts("alpha"), ["claude-on-alpha.jsonl"], "nothing carried into alpha")
    } finally {
      await fake.cleanup()
    }
  })
}

test("the restart lookup names why it did not resume a record another account wrote", E2E, async () => {
  // Read off the log FILE, as an operator would, with file logging turned on
  // for a scratch directory of this test's own (h #g116).
  const logDir = mkdtempSync(join(tmpdir(), "opencode-resume-account-log-"))
  const fake = await createFixture({ platform: "posix", extra: { crossAccountResume: false } })
  const priorFile = process.env.OPENCODE_CLAUDE_CODE_LOG_FILE
  const priorDir = process.env.OPENCODE_CLAUDE_CODE_LOG_DIR
  try {
    await failOverThenRestart(fake)
    process.env.OPENCODE_CLAUDE_CODE_LOG_FILE = "1"
    process.env.OPENCODE_CLAUDE_CODE_LOG_DIR = logDir
    configureLogger({ file: true, dir: logDir, level: "info", mode: "silent" })
    await turnAfterRestart(fake)
  } finally {
    if (priorFile === undefined) delete process.env.OPENCODE_CLAUDE_CODE_LOG_FILE
    else process.env.OPENCODE_CLAUDE_CODE_LOG_FILE = priorFile
    if (priorDir === undefined) delete process.env.OPENCODE_CLAUDE_CODE_LOG_DIR
    else process.env.OPENCODE_CLAUDE_CODE_LOG_DIR = priorDir
    _resetLoggerForTests()
    await fake.cleanup()
  }
  const written = join(logDir, "plugin.log")
  const lines = (existsSync(written) ? readFileSync(written, "utf8") : "").split("\n")
  rmSync(logDir, { recursive: true, force: true })
  // The lookup's own reason; the turn's replay NOTICE then carries the
  // sibling lookup's, which runs after it.
  const refused = lines.filter((line) => line.includes("not resuming the claude session from before the restart"))
  assert.equal(refused.length, 1, refused.join("\n"))
  assert.match(refused[0], /"reason":"cross-account-resume-off"/)
  const replay = lines.filter((line) => line.includes("replaying the conversation as text"))
  assert.equal(replay.length, 1, replay.join("\n"))
})
