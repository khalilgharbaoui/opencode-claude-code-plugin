/**
 * An opencode session that continues a terminal conversation (h #g356), driven
 * through real `doStream` turns and a fake CLI.
 *
 * The fake keeps real transcripts per config dir and does what 2.1.356 was
 * measured to do: a `--resume <id> --fork-session` copies the source's rows
 * into a file under a new id and never writes the source, a resume of an id it
 * has no transcript for fails, and `total_cost_usd` starts from the newest
 * `cost-state` row it copied.
 *
 * POSIX only, like the other fake-CLI files.
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, beforeEach, test } from "node:test"

import { encodeCwd } from "../src/claude-session-bun.js"
import { detectCliSupportsFlag, detectCliVersion } from "../src/cli-version.js"
import { createClaudeCode } from "../src/index.js"
import {
  deleteActiveProcessesForSession,
  listClaudeSessions,
  releaseIdleForHandover,
  snapshotActiveProcesses,
} from "../src/session-manager.js"
import { _setResumeStorePath, listResumeRecords } from "../src/session-resume-store.js"
import { TERMINAL_MARKER, _resetTerminalSessionsForTests } from "../src/terminal-sessions.js"

const POSIX = { skip: process.platform === "win32" ? "fake CLI is a POSIX script" : false }
const TERMINAL = "11111111-aaaa-4bbb-8ccc-dddddddddddd"
const FLAG = "--system-prompt-snapshot"

const root = realpathSync(mkdtempSync(join(tmpdir(), "opencode-terminal-")))
const home = join(root, "home")
const cwd = join(root, "work")
const defaultDir = join(home, ".claude")
const workDir = join(home, ".claude-work")
const eventsPath = join(root, "events.jsonl")
const cliPath = join(root, "fake-claude.cjs")
const oldCliPath = join(root, "fake-claude-old.cjs")
const realHome = process.env.HOME

const fake = (help: string) => `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const { randomUUID } = require("node:crypto")
const args = process.argv.slice(2)
if (args.includes("--version")) { process.stdout.write("2.1.356\\n"); process.exit(0) }
if (args.includes("--help")) { process.stdout.write(${JSON.stringify(help)} + "\\n"); process.exit(0) }
const record = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(event) + "\\n")
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
const dir = path.join(process.env.CLAUDE_CONFIG_DIR || ${JSON.stringify(defaultDir)}, "projects",
  fs.realpathSync.native(process.cwd()).replace(/[^A-Za-z0-9]/g, "-"))
const file = (id) => path.join(dir, id + ".jsonl")
const at = args.indexOf("--resume")
const from = at >= 0 ? args[at + 1] : undefined
const sessionId = from && !args.includes("--fork-session") ? from : randomUUID()
const promptAt = args.indexOf("--append-system-prompt-file")
record({ type: "spawn", args, sessionId, configDir: process.env.CLAUDE_CONFIG_DIR,
  prompt: promptAt >= 0 ? fs.readFileSync(args[promptAt + 1], "utf8") : "" })
if (from && !fs.existsSync(file(from))) {
  emit({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, session_id: sessionId, result: "No conversation found with session ID: " + from })
  process.exit(1)
}
fs.mkdirSync(dir, { recursive: true })
if (sessionId !== from) fs.writeFileSync(file(sessionId), from ? fs.readFileSync(file(from)) : "")
const rows = fs.readFileSync(file(sessionId), "utf8").split("\\n").filter(Boolean).map((row) => JSON.parse(row))
let total = rows.filter((row) => row.type === "cost-state").map((row) => row.totalCostUSD).pop() || 0
emit({ type: "system", subtype: "init", session_id: sessionId })
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type !== "user") return
  const text = envelope.message.content.map((block) => block.text || "").join("\\n")
  record({ type: "input", sessionId, text })
  total += 0.01
  fs.appendFileSync(file(sessionId), JSON.stringify({ type: "user", entrypoint: "sdk-cli", message: { role: "user", content: text } }) + "\\n"
    + JSON.stringify({ type: "cost-state", totalCostUSD: total }) + "\\n")
  emit({ type: "assistant", session_id: sessionId, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } })
  emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, num_turns: 1, total_cost_usd: total, usage: { input_tokens: 9, output_tokens: 4 } })
})
`

before(async () => {
  if (process.platform === "win32") return
  process.env.HOME = home
  mkdirSync(cwd, { recursive: true })
  writeFileSync(cliPath, fake("--fork-session --system-prompt-snapshot <on|off>"), { mode: 0o755 })
  writeFileSync(oldCliPath, fake("--fork-session"), { mode: 0o755 })
  for (const path of [cliPath, oldCliPath]) {
    for (let attempt = 0; attempt < 4 && !(await detectCliVersion(path)); attempt++);
    await detectCliSupportsFlag(path, FLAG)
  }
  assert.equal(await detectCliSupportsFlag(cliPath, FLAG), true)
})

let session = 0
beforeEach(() => {
  if (process.platform === "win32") return
  session++
  writeFileSync(eventsPath, "")
  rmSync(defaultDir, { recursive: true, force: true })
  rmSync(workDir, { recursive: true, force: true })
  _setResumeStorePath(join(root, `resume-${session}.json`))
  _resetTerminalSessionsForTests()
})

after(async () => {
  await releaseIdleForHandover()
  _setResumeStorePath(null)
  process.env.HOME = realHome
  rmSync(root, { recursive: true, force: true })
})

const transcript = (dir: string, id = TERMINAL) => join(dir, "projects", encodeCwd(cwd), `${id}.jsonl`)
function terminalConversation(dir = defaultDir) {
  const file = transcript(dir)
  mkdirSync(join(file, ".."), { recursive: true })
  const rows = [
    { type: "mode" },
    { type: "user", entrypoint: "cli", message: { role: "user", content: "The codeword is OSPREY." } },
    { type: "assistant", entrypoint: "cli", message: { role: "assistant", content: [{ type: "text", text: "OK" }] } },
    { type: "cost-state", totalCostUSD: 0.5 },
  ]
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""))
  return file
}

const events = (type: string) =>
  readFileSync(eventsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((event) => event.type === type)
const spawns = () => events("spawn") as { args: string[]; sessionId: string; configDir?: string; prompt: string }[]
const inputs = () => events("input") as { sessionId: string; text: string }[]
const resumeArgs = (args: string[]) => {
  const at = args.indexOf("--resume")
  return at < 0 ? null : args.slice(at, args.indexOf("off", at) + 1 || (args[at + 2] === "--fork-session" ? at + 3 : at + 2))
}

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })

/** One opencode session, holding its messages the way opencode does. */
function chat(config: Record<string, unknown> = {}) {
  const affinity = `ses_terminal${session}`
  const messages: any[] = [{ role: "system", content: "OPENCODE-INSTRUCTIONS" }]
  const send = async (text: string, overrides: Record<string, unknown> = {}) => {
    const { agent, ...more } = overrides
    const model = createClaudeCode({
      cliPath,
      cwd,
      bridgeOpencodeMcp: false,
      proxyTools: [],
      interactive: false,
      autoContinueIncompleteTurns: false,
      liveModelSwitch: false,
      ...config,
      ...more,
    } as any).languageModel("claude-test-terminal")
    messages.push(user(text))
    const { stream } = await model.doStream({
      prompt: [...messages],
      headers: { "x-session-affinity": affinity, ...(agent ? { "x-opencode-agent": agent } : {}) },
      tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }],
      abortSignal: AbortSignal.timeout(60_000),
    } as any)
    let out = ""
    for await (const part of stream as any) {
      if (part.type === "error") throw part.error
      if (part.type === "text-delta") out += part.delta
    }
    messages.push(reply(out))
    return out
  }
  return { affinity, messages, send }
}
const bind = `/claude-code-terminal ${TERMINAL.slice(0, 8)}`

test("the first message goes to a copy, under opencode's own prompt, and the terminal's file is untouched", POSIX, async () => {
  const file = terminalConversation()
  const before = readFileSync(file)
  const { send } = chat({ turnStats: true })
  assert.match(await send("/claude-code-terminal"), /`11111111`.*The codeword is OSPREY\./)
  assert.match(await send(bind), /continuing `11111111-/)
  assert.equal(spawns().length, 0, "neither command starts a claude")

  const answer = await send("What is the codeword?")
  const [first] = spawns()
  assert.deepEqual(resumeArgs(first.args), ["--resume", TERMINAL, "--fork-session", FLAG, "off"])
  assert.match(first.prompt, /OPENCODE-INSTRUCTIONS/)
  // Only the new message: Claude has the rest, and never sees the command.
  assert.equal(inputs().length, 1)
  assert.equal(inputs()[0].text, "What is the codeword?")
  assert.doesNotMatch(answer, /terminal conversation/)
  // The fork's first total carries the terminal's $0.50; the footer does not.
  assert.match(answer, /\$0\.0100/)

  await send("And again?")
  assert.equal(spawns().length, 1, "the same process answers")
  assert.deepEqual(readFileSync(file), before)
})

test("a later spawn resumes the copy, still under opencode's prompt, after a restart too", POSIX, async () => {
  terminalConversation()
  const { send, affinity } = chat()
  await send(bind)
  await send("one")
  const copy = spawns()[0].sessionId
  assert.notEqual(copy, TERMINAL)
  // What a restart leaves: the resume record and opencode's own messages.
  await releaseIdleForHandover(affinity)
  _resetTerminalSessionsForTests()
  await send("two")
  assert.deepEqual(resumeArgs(spawns()[1].args), ["--resume", copy, FLAG, "off"])
  assert.equal(inputs()[1].text, "two")
  // The copy is opencode's, so it is neither listed nor bound again.
  const other = chat()
  assert.doesNotMatch(await other.send("/claude-code-terminal"), new RegExp(copy.slice(0, 8)))
})

test("another agent's first turn starts from the terminal conversation too, plus what opencode added", POSIX, async () => {
  terminalConversation()
  const { send } = chat()
  await send(bind)
  await send("said in opencode")
  await send("now plan it", { agent: "plan" })
  assert.deepEqual(resumeArgs(spawns()[1].args), ["--resume", TERMINAL, "--fork-session", FLAG, "off"])
  assert.match(inputs()[1].text, /said in opencode/)
  assert.match(inputs()[1].text, /now plan it/)
  assert.doesNotMatch(inputs()[1].text, /claude-code-terminal|terminal conversation/)
})

test("a conversation that is gone is said ahead of the reply, not passed over", POSIX, async () => {
  const file = terminalConversation()
  const { send } = chat()
  await send(bind)
  rmSync(file)
  const answer = await send("go on")
  assert.ok(answer.startsWith(`${TERMINAL_MARKER} \`${TERMINAL}\` could not be continued`), answer)
  assert.match(answer, /done$/)
  assert.equal(resumeArgs(spawns()[0].args), null)
  assert.ok(!spawns()[0].args.includes(FLAG))
})

test("a Claude Code without the prompt flag still gets the copy", POSIX, async () => {
  terminalConversation()
  const { send } = chat({ cliPath: oldCliPath })
  await send(bind)
  await send("go on")
  assert.deepEqual(resumeArgs(spawns()[0].args), ["--resume", TERMINAL, "--fork-session"])
  assert.ok(!spawns()[0].args.includes(FLAG))
})

test("a session with a conversation is not bound, and its spawns never carry the flag", POSIX, async () => {
  terminalConversation()
  const { send, affinity } = chat()
  await send("hello")
  assert.match(await send(bind), /not continued here/)
  await deleteActiveProcessesForSession(affinity)
  await send("go on")
  assert.equal(spawns().length, 2)
  for (const { args } of spawns()) assert.ok(!args.includes(FLAG) && !args.includes(TERMINAL))
})

const accounts = {
  account: "work",
  accountInProcess: true,
  failoverAccounts: ["default", "work"],
}

test("another account's conversation is carried over first, and its own file is untouched", POSIX, async () => {
  const file = terminalConversation(defaultDir)
  const before = readFileSync(file)
  const { send } = chat({ ...accounts, configDir: workDir })
  assert.match(await send(bind), /on the default account/)
  await send("go on")
  assert.equal(spawns()[0].configDir, workDir)
  assert.deepEqual(resumeArgs(spawns()[0].args), ["--resume", TERMINAL, "--fork-session", FLAG, "off"])
  assert.ok(!spawns()[0].args.includes("--allow-account-switch"))
  assert.ok(existsSync(transcript(workDir)))
  assert.deepEqual(readFileSync(file), before)
})

test("an account in another group is neither offered, bound nor continued", POSIX, async () => {
  terminalConversation(defaultDir)
  for (const apart of [{ accountGroups: { work: "job" } }, { crossAccountResume: false }]) {
    const { send, messages } = chat({ ...accounts, configDir: workDir, ...apart })
    assert.match(await send("/claude-code-terminal"), /no Claude Code conversation was started/)
    assert.match(await send(bind), /no conversation `11111111`/)
    // Bound while the accounts could still see each other.
    messages.splice(1)
    await send(bind, { accountGroups: undefined, crossAccountResume: true })
    assert.match(await send("go on"), /could not be continued/)
    assert.equal(resumeArgs(spawns().at(-1)!.args), null)
    assert.ok(!existsSync(transcript(workDir)), "nothing was copied")
    session++
  }
})

test("handoff names the conversation, stops its idle process, and the next message picks up the terminal's turns", POSIX, async () => {
  const { send, affinity } = chat()
  assert.match(await send("/claude-code-terminal handoff"), /not answered in this session yet/)
  await send("hello")
  const [{ sessionId }] = spawns()
  assert.equal(snapshotActiveProcesses().filter((entry) => entry.session === affinity).length, 1)
  const text = await send("/claude-code-terminal handoff")
  assert.ok(text.includes(`&& claude --resume ${sessionId} ${FLAG} off\n`), text)
  assert.doesNotMatch(text, /CLAUDE_CONFIG_DIR/)
  assert.equal(snapshotActiveProcesses().filter((entry) => entry.session === affinity).length, 0)
  assert.ok(listClaudeSessions().some(([, id]) => id === sessionId), "the conversation itself is kept")

  await send("back again")
  // opencode's own conversation: a plain resume, as after any idle eviction.
  assert.deepEqual(resumeArgs(spawns()[1].args), ["--resume", sessionId])
  assert.equal(inputs()[1].text, "back again")
  assert.equal(listResumeRecords()[0].claudeSessionId, sessionId)
})

test("handoff names a configured account's directory", POSIX, async () => {
  const { send } = chat({ ...accounts, configDir: workDir })
  await send("hello")
  assert.match(await send("/claude-code-terminal handoff"), /&& CLAUDE_CONFIG_DIR=\S*\.claude-work claude --resume /)
})
