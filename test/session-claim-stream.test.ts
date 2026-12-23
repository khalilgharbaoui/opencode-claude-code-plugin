/**
 * One Claude Code turn per opencode session across opencode processes, through
 * real `doStream` turns and a real second process (h #g353).
 *
 * The peer is `test/fixtures/session-claim/peer.ts`, run as its own node
 * process with this process's environment, so both read and write one
 * `XDG_STATE_HOME`: the claim directory and the resume store are shared files,
 * exactly as two opencode servers on one machine share them. Its liveness is
 * read the real way (`kill(pid, 0)` and its start time from the system), so a
 * SIGKILLed peer is a dead claim and not a test double.
 *
 * The fake `claude` resumes a session only from a transcript filed under its
 * config dir, records every spawn, and answers every message with one line.
 *
 * POSIX only, like the other fake-CLI files.
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"

import { encodeCwd } from "../src/claude-session-bun.js"
import { detectCliVersion } from "../src/cli-version.js"
import { createClaudeCode } from "../src/index.js"
import { SESSION_ELSEWHERE_MARKER, holdsSessionClaim, sessionClaimDir } from "../src/session-claim.js"
import {
  deleteActiveProcessAndWait,
  deleteClaudeSessionId,
  getActiveProcess,
  getClaudeSessionId,
  sessionKey,
} from "../src/session-manager.js"

const POSIX = { skip: process.platform === "win32" ? "fake CLI is a POSIX script" : false }
const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(TEST_DIR)

const MODEL = "claude-test-session-claim"
const FIRST_SESSION = "claude-first"
const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const assistantText = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as any

const BEFORE = [
  { role: "system", content: "You are a helpful assistant." },
  userText("The project codename is OSPREY. Reply OK."),
] as any
const PEER_TURN = [...BEFORE, assistantText("OSPREY"), userText("Add the parser.")] as any
const AFTER_PEER = [...PEER_TURN, assistantText("Parser added."), userText("Now the tests.")] as any

function createClaimCli() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "opencode-session-claim-")))
  const cwd = join(root, "project")
  mkdirSync(cwd)
  const configDir = join(root, "claude-config")
  const cliPath = join(root, "fake-claude.cjs")
  const eventsPath = join(root, "events.jsonl")
  writeFileSync(eventsPath, "")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const readline = require("node:readline")
const args = process.argv.slice(2)
const record = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(event) + "\\n")
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
if (args.includes("--version")) { process.stdout.write("2.1.322\\n"); process.exit(0) }
if (args.includes("--help")) { process.stdout.write("\\n"); process.exit(0) }
const cwd = fs.realpathSync.native(process.cwd())
const transcript = (id) =>
  path.join(${JSON.stringify(configDir)}, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"), id + ".jsonl")
const at = args.indexOf("--resume")
const sessionId = at >= 0 ? args[at + 1] : ${JSON.stringify(FIRST_SESSION)}
record({ type: "spawn", args, pid: process.pid, sessionId })
if (at >= 0 && !fs.existsSync(transcript(sessionId))) {
  emit({ type: "result", subtype: "error_during_execution", is_error: true, session_id: sessionId,
    result: "No conversation found with session ID: " + sessionId })
  process.exit(1)
}
process.on("exit", () => record({ type: "exit", pid: process.pid }))
process.on("SIGTERM", () => process.exit(0))
emit({ type: "system", subtype: "init", session_id: sessionId })
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type !== "user") return
  record({ type: "input", sessionId, envelope })
  fs.mkdirSync(path.dirname(transcript(sessionId)), { recursive: true })
  fs.appendFileSync(transcript(sessionId), JSON.stringify({ type: "user" }) + "\\n")
  emit({ type: "assistant", session_id: sessionId, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "OSPREY" }] } })
  emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, usage: { input_tokens: 9, output_tokens: 4 } })
})
`,
    { mode: 0o755 },
  )

  const provider = createClaudeCode({
    cliPath,
    cwd,
    configDir,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
    interactive: false,
    autoContinueIncompleteTurns: false,
    liveModelSwitch: false,
  } as any)
  const key = (affinity: string) =>
    sessionKey(cwd, `${MODEL}::tools::${affinity}::context=["claude-code",null]`)
  const events = () =>
    readFileSync(eventsPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as any)
  const peers: ChildProcess[] = []

  return {
    cwd,
    cliPath,
    configDir,
    key,
    spawns: () => events().filter((event) => event.type === "spawn"),
    exits: () => events().filter((event) => event.type === "exit"),
    inputs: () => events().filter((event) => event.type === "input"),
    transcriptFor: (id: string) => join(configDir, "projects", encodeCwd(cwd), `${id}.jsonl`),
    async turn(
      prompt: any[],
      affinity: string,
      opts: { compaction?: boolean } = {},
    ): Promise<LanguageModelV3StreamPart[]> {
      const call: LanguageModelV3CallOptions = {
        prompt,
        headers: { "x-session-affinity": affinity },
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }],
        abortSignal: AbortSignal.timeout(30_000),
        ...(opts.compaction ? { providerOptions: { "claude-code": { opencodeAgent: "compaction" } } } : {}),
      } as any
      const response = await provider.languageModel(MODEL).doStream(call)
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of response.stream) parts.push(part)
      return parts
    },
    /** A second opencode process, sharing this one's state directory. */
    async peer(config: Record<string, unknown>): Promise<{ child: ChildProcess; pid: number }> {
      const child = spawn(
        process.execPath,
        ["--import", "tsx", join(TEST_DIR, "fixtures", "session-claim", "peer.ts"), JSON.stringify(config)],
        { cwd: REPO, env: { ...process.env, NODE_TEST_CONTEXT: "" }, stdio: ["ignore", "pipe", "pipe"] },
      )
      peers.push(child)
      let output = ""
      child.stderr!.on("data", (chunk) => (output += chunk))
      const line = await new Promise<string>((resolve, reject) => {
        let buffered = ""
        child.stdout!.on("data", (chunk) => {
          buffered += chunk
          const newline = buffered.indexOf("\n")
          if (newline >= 0) resolve(buffered.slice(0, newline))
        })
        child.once("exit", (code) => reject(new Error(`peer exited ${code} before answering: ${output}`)))
      })
      const answer = JSON.parse(line) as { claimed: boolean; pid: number }
      assert.equal(answer.claimed, true, `the peer could not claim: ${output}`)
      return { child, pid: answer.pid }
    },
    async warm() {
      for (let attempt = 1; attempt <= 4; attempt++) {
        if (await detectCliVersion(cliPath)) return
      }
      throw new Error("the fake CLI never answered --version")
    },
    async cleanup(affinities: string[]) {
      for (const child of peers) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      }
      for (const affinity of affinities) {
        await deleteActiveProcessAndWait(key(affinity))
        deleteClaudeSessionId(key(affinity))
      }
      rmSync(root, { recursive: true, force: true })
    },
  }
}

const text = (parts: LanguageModelV3StreamPart[]) =>
  parts
    .filter((part) => part.type === "text-delta")
    .map((part) => (part as any).delta)
    .join("")
const finish = (parts: LanguageModelV3StreamPart[]) => parts.find((part) => part.type === "finish") as any
const resumedId = (args: string[]) => {
  const at = args.indexOf("--resume")
  return at >= 0 ? args[at + 1] : undefined
}
const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()))

test("a session another live opencode process is running gets one note, and no second claude", {
  ...POSIX,
  timeout: 90_000,
}, async () => {
  const fake = createClaimCli()
  try {
    await fake.warm()
    const peer = await fake.peer({ mode: "hold", session: "ses_claimed" })

    const parts = await fake.turn([...BEFORE], "ses_claimed")
    const said = text(parts)
    assert.ok(said.startsWith(SESSION_ELSEWHERE_MARKER), said)
    assert.match(said, new RegExp(`opencode process ${peer.pid}\\b`))
    assert.deepEqual(finish(parts).finishReason, { unified: "error", raw: "session_running_elsewhere" })
    assert.equal(parts.filter((part) => part.type === "error").length, 0, "the note is the account of it")
    assert.equal(fake.spawns().length, 0, "nothing was spawned")
    assert.equal(getActiveProcess(fake.key("ses_claimed")), undefined)
    assert.equal(getClaudeSessionId(fake.key("ses_claimed")), undefined)
    assert.equal(holdsSessionClaim("ses_claimed"), false)

    // A compaction says it with an error part and writes no text: what it
    // says would be stored as the session's summary (h #g214).
    const compaction = await fake.turn([...PEER_TURN, userText("Summarize.")], "ses_claimed", { compaction: true })
    assert.equal(text(compaction), "")
    const error = compaction.find((part) => part.type === "error") as any
    assert.ok(String(error?.error?.message ?? "").startsWith(SESSION_ELSEWHERE_MARKER))
    assert.deepEqual(finish(compaction).finishReason, { unified: "error", raw: "session_running_elsewhere" })
    assert.equal(fake.spawns().length, 0)

    // Another session is not held by it.
    const other = await fake.turn([...BEFORE], "ses_unclaimed")
    assert.equal(text(other), "OSPREY")
    assert.equal(fake.spawns().length, 1)

    // The peer dies without letting go (SIGKILL runs no exit hook): its claim
    // names a dead process, so the next message here continues the session.
    peer.child.kill("SIGKILL")
    await exited(peer.child)
    const after = await fake.turn([...BEFORE], "ses_claimed")
    assert.equal(text(after), "OSPREY")
    assert.deepEqual(finish(after).finishReason.unified, "stop")
    assert.equal(fake.spawns().length, 2)
    // The turn is over, so this process holds nothing for the session either.
    assert.equal(existsSync(join(sessionClaimDir(), "ses_claimed.lock")), false)
    assert.equal(holdsSessionClaim("ses_claimed"), false)
  } finally {
    await fake.cleanup(["ses_claimed", "ses_unclaimed"])
  }
})

test("a session another process served since: the idle claude here goes, and the turn resumes from that process's record", {
  ...POSIX,
  timeout: 90_000,
}, async () => {
  const fake = createClaimCli()
  try {
    await fake.warm()
    await fake.turn([...BEFORE], "ses_handover")
    const first = fake.spawns()
    assert.equal(first.length, 1)
    assert.ok(getActiveProcess(fake.key("ses_handover")), "an idle child is left for the next turn")

    // The other process served a turn of this session on the same Claude
    // conversation and went idle, leaving its record behind.
    writeFileSync(fake.transcriptFor("peer-session"), JSON.stringify({ type: "user" }) + "\n")
    const served = await fake.peer({
      mode: "serve",
      session: "ses_handover",
      key: fake.key("ses_handover"),
      claudeSessionId: "peer-session",
      prompt: PEER_TURN,
      cliPath: fake.cliPath,
      configDir: fake.configDir,
    })
    await exited(served.child)

    const parts = await fake.turn([...AFTER_PEER], "ses_handover")
    assert.equal(text(parts), "OSPREY")
    const spawns = fake.spawns()
    assert.equal(spawns.length, 2, "the stale child was not reused")
    assert.equal(resumedId(spawns[1].args), "peer-session", JSON.stringify(spawns[1].args))
    assert.ok(fake.exits().some((event) => event.pid === first[0].pid), "and it was stopped")
    const sent = JSON.stringify(fake.inputs().at(-1)?.envelope)
    assert.ok(!sent.includes("conversation_history"), sent.slice(0, 400))
    assert.ok(sent.includes("Now the tests."))
    assert.equal(getClaudeSessionId(fake.key("ses_handover")), "peer-session")
  } finally {
    await fake.cleanup(["ses_handover"])
  }
})

test("the control: with no other process, the idle claude here is reused as before", {
  ...POSIX,
  timeout: 90_000,
}, async () => {
  const fake = createClaimCli()
  try {
    await fake.warm()
    await fake.turn([...BEFORE], "ses_alone")
    await fake.turn([...BEFORE, assistantText("OSPREY"), userText("And again.")], "ses_alone")
    assert.equal(fake.spawns().length, 1)
    assert.equal(fake.exits().length, 0)
  } finally {
    await fake.cleanup(["ses_alone"])
  }
})
