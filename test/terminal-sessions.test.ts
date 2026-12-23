/**
 * `/claude-code-terminal` without a CLI (h #g356): which transcripts are a
 * person's terminal conversations, what an id may name, what is read back from
 * the opencode conversation, and the command that hands one off. The rows are
 * the shapes Claude Code 2.1.356 wrote for its terminal UI and for `claude -p`.
 * Portable.
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import { claudeCommandFor, loginCommandFor, shellQuote } from "../src/account-failover.js"
import { encodeCwd } from "../src/claude-session-bun.js"
import { interactiveExtraArgs } from "../src/claude-session-wrapper.js"
import { compactionForkArgs } from "../src/compaction-fork.js"
import { boundTerminalConversation, filterSideQuestionHistory, hasEarlierConversation } from "../src/message-builder.js"
import { buildCliArgs } from "../src/session-manager.js"
import {
  TERMINAL_LIST_LIMIT,
  TERMINAL_MARKER,
  answerTerminalCommand,
  boundConversationId,
  clipFirstLine,
  findTerminalConversation,
  formatAge,
  formatTerminalBound,
  handoffCommand,
  listTerminalConversations,
  parseTerminalCommand,
  parseTerminalCommandContent,
  recordedCostUsd,
} from "../src/terminal-sessions.js"

const root = realpathSync(mkdtempSync(join(tmpdir(), "occ-terminal-")))
after(() => rmSync(root, { recursive: true, force: true }))

let next = 0
/** A fresh folder and account dirs, so no test sees another's transcripts. */
function scene(...accounts: string[]) {
  const base = join(root, `scene-${next++}`)
  const cwd = join(base, "work")
  mkdirSync(cwd, { recursive: true })
  const list = (accounts.length ? accounts : ["default"]).map((account) => ({
    account,
    configDir: join(base, `.claude-${account}`),
  }))
  let clock = 1_700_000_000
  const write = (id: string, rows: unknown[], account = list[0].account) => {
    const { configDir } = list.find((entry) => entry.account === account)!
    const dir = join(configDir, "projects", encodeCwd(cwd))
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${id}.jsonl`)
    writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""))
    // Later writes are newer, whatever the filesystem's clock resolution.
    clock += 60
    utimesSync(file, clock, clock)
    return file
  }
  return { cwd, accounts: list, write, now: () => (clock + 120) * 1000 }
}

const id = (n: number) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-dddddddddddd`
const typed = (text: string, entrypoint = "cli", extra: object = {}) => ({
  type: "user",
  promptSource: "typed",
  origin: { kind: "human" },
  message: { role: "user", content: text },
  entrypoint,
  ...extra,
})
const terminal = (text: string, entrypoint = "cli") => [
  { type: "mode", mode: "normal" },
  { type: "permission-mode", permissionMode: "default" },
  { type: "file-history-snapshot" },
  typed(text, entrypoint),
  { type: "assistant", entrypoint, message: { role: "assistant", content: [{ type: "text", text: "OK" }] } },
]
const NONE: ReadonlySet<string> = new Set()

test("lists what a person started in this folder, newest first, one clipped line each", async () => {
  const s = scene()
  s.write(id(1), terminal("fix the login page\nand then the rest"))
  s.write(id(2), terminal("from an editor", "claude-vscode"))
  // `claude -p` and every headless spawn of this plugin.
  s.write(id(3), terminal("a program asked this", "sdk-cli"))
  // The plugin's interactive transport writes `cli` too, so its ids are passed in.
  s.write(id(4), terminal("opencode's own tui session"))
  // A copy this plugin made of a terminal conversation keeps the terminal's
  // rows at its head and ends on its own.
  s.write(id(5), [...terminal("fix the login page"), typed("more", "sdk-cli")])
  s.write(id(6), [{ type: "mode" }])
  const listed = await listTerminalConversations({ ...s, known: new Set([id(4)]) })
  assert.deepEqual(
    listed.map((entry) => [entry.claudeSessionId, entry.firstLine]),
    [
      [id(2), "from an editor"],
      [id(1), "fix the login page"],
    ],
  )
})

test("the first message is the operator's, not a row the terminal wrote for a command", async () => {
  const s = scene()
  s.write(id(1), [
    typed("<local-command-caveat>ignore</local-command-caveat>", "cli", { isMeta: true }),
    typed("<command-name>/model</command-name><command-args>opus</command-args>"),
    typed("<local-command-stdout>Set model</local-command-stdout>"),
    typed("the real question"),
  ])
  s.write(id(2), [typed("<command-name>/review</command-name>")])
  s.write(id(3), [{ ...typed(""), message: { role: "user", content: [{ type: "image" }, { type: "text", text: "with an image" }] } }])
  const listed = await listTerminalConversations({ ...s, known: NONE })
  assert.deepEqual(listed.map((entry) => entry.firstLine), ["with an image", "/review", "the real question"])
})

test("a long head is read further, a row past it is not, and the list is bounded", async () => {
  const s = scene()
  s.write(id(100), [{ type: "file-history-snapshot", pad: "x".repeat(100_000) }, ...terminal("behind a long row")])
  s.write(id(101), [{ type: "file-history-snapshot", pad: "x".repeat(400_000) }, ...terminal("too far in")])
  assert.deepEqual(
    (await listTerminalConversations({ ...s, known: NONE })).map((entry) => entry.firstLine),
    ["behind a long row"],
  )
  for (let n = 1; n <= TERMINAL_LIST_LIMIT + 3; n++) s.write(id(n), terminal(`number ${n}`))
  const listed = await listTerminalConversations({ ...s, known: NONE })
  assert.equal(listed.length, TERMINAL_LIST_LIMIT)
  assert.equal(listed[0].firstLine, `number ${TERMINAL_LIST_LIMIT + 3}`)
})

test("a conversation carried between accounts is one row, on its longest copy", async () => {
  const s = scene("default", "work")
  s.write(id(1), [...terminal("one conversation"), typed("and more")], "work")
  s.write(id(1), terminal("one conversation"), "default")
  const listed = await listTerminalConversations({ ...s, known: NONE })
  assert.deepEqual(listed.map((entry) => entry.account), ["work"])
})

test("an id names one conversation or is refused", async () => {
  const s = scene()
  s.write(id(1), terminal("hello"))
  s.write("00000001-bbbb-4bbb-8ccc-dddddddddddd", terminal("same first characters"))
  s.write(id(3), terminal("a program asked this", "sdk-cli"))
  s.write(id(4), [{ type: "mode" }])
  const find = (value: string, known = NONE) => findTerminalConversation({ ...s, id: value, known })
  assert.deepEqual(await find("00000001"), { kind: "ambiguous", matches: 2 })
  const found = await find("00000001-a")
  assert.equal(found.kind === "found" && found.conversation.claudeSessionId, id(1))
  // Never listed, but an id typed by hand is a choice.
  assert.equal((await find(id(3))).kind, "found")
  assert.equal((await find(id(3), new Set([id(3)]))).kind, "opencode-has-it")
  assert.equal((await find(id(4))).kind, "empty")
  assert.equal((await find("ffffffff")).kind, "not-found")
  for (const value of ["../../etc", "abc", "00000001*", "hello world", `${id(1)}/x`]) {
    assert.equal((await find(value)).kind, "not-an-id", value)
  }
})

test("a symlink and another folder's conversation are not candidates", { skip: process.platform === "win32" }, async () => {
  const s = scene()
  const file = s.write(id(1), terminal("real"))
  symlinkSync(file, file.replace(id(1), id(2)))
  assert.deepEqual((await listTerminalConversations({ ...s, known: NONE })).map((c) => c.claudeSessionId), [id(1)])
  assert.deepEqual(await listTerminalConversations({ ...s, cwd: join(s.cwd, "sub"), known: NONE }), [])
})

test("the first line is one short line that cannot break the table", () => {
  assert.equal(clipFirstLine("\n\n  a\tb  \nsecond"), "a b")
  assert.equal(clipFirstLine("a | b `c` <d>"), "a \\| b \\`c\\` \\<d\\>")
  assert.equal([...clipFirstLine("é".repeat(300))].length, 80)
  assert.equal(clipFirstLine("\u001b[31mred"), "\\[31mred")
  assert.equal(formatAge(30_000), "just now")
  assert.equal(formatAge(5 * 60_000), "5m ago")
  assert.equal(formatAge(47 * 3_600_000), "47h ago")
  assert.equal(formatAge(72 * 3_600_000), "3d ago")
})

test("the command and its argument, with what opencode and dcp add around them", () => {
  assert.deepEqual(parseTerminalCommandContent("/claude-code-terminal"), { argument: "" })
  assert.deepEqual(parseTerminalCommandContent("/claude-code-terminal  00000001 "), { argument: "00000001" })
  assert.deepEqual(
    parseTerminalCommandContent([
      { type: "text", text: "/claude-code-terminal HANDOFF\n<dcp-message-id>m0001</dcp-message-id>" },
      { type: "text", text: "<system-reminder>x</system-reminder>" },
    ]),
    { argument: "handoff" },
  )
  assert.deepEqual(parseTerminalCommandContent("/claude-code-terminal\n@12@"), { argument: "" })
  assert.equal(parseTerminalCommandContent("/claude-code-terminals"), null)
  assert.equal(parseTerminalCommandContent("say /claude-code-terminal"), null)
  assert.equal(parseTerminalCommandContent([{ type: "file" }]), null)
  assert.equal(parseTerminalCommand([{ role: "user", content: "/claude-code-terminal" }, { role: "assistant", content: "x" }]), null)
})

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const reply = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as any
const conversation = (n: number) => ({
  claudeSessionId: id(n),
  account: "default",
  configDir: "/c",
  file: "/f",
  size: 1,
  updatedAt: 0,
  firstLine: "hello",
})
const boundNote = (n: number) => reply(formatTerminalBound(conversation(n), false, 60_000))

test("the binding is read back from the operator's command and the note that answered it", () => {
  const system = { role: "system", content: "x" } as any
  const bind = [system, user("/claude-code-terminal 00000001"), boundNote(1)]
  assert.deepEqual(boundTerminalConversation([...bind, user("go on")]), { claudeSessionId: id(1), hasConversation: false })
  assert.deepEqual(boundTerminalConversation([...bind, user("go on"), reply("done"), user("more")]), {
    claudeSessionId: id(1),
    hasConversation: true,
  })
  // Listing first, asking an aside, and picking another one: the last wins.
  assert.deepEqual(
    boundTerminalConversation([
      user("/claude-code-terminal"),
      reply(`${TERMINAL_MARKER} Claude Code conversations`),
      ...bind.slice(1),
      user("/btw hm"),
      reply("yes"),
      user("/claude-code-terminal 00000002"),
      boundNote(2),
      user("go on"),
    ])?.claudeSessionId,
    id(2),
  )
  // An instruction update is not a conversation, but it is replayed.
  assert.deepEqual(boundTerminalConversation([...bind, user("<system-update>\nnew\n</system-update>"), user("go")]), {
    claudeSessionId: id(1),
    hasConversation: true,
  })
})

test("nothing a model writes can bind a session", () => {
  const note = boundNote(1)
  for (const prompt of [
    [user("hello"), note, user("go on")],
    // After the first real message, even in the command's own shape.
    [user("hello"), reply("hi"), user("/claude-code-terminal 00000001"), note, user("go on")],
    // The note names another conversation than the command asked for.
    [user("/claude-code-terminal 00000002"), note, user("go on")],
    [user("/claude-code-terminal"), note, user("go on")],
    [user("/claude-code-terminal 00000001"), reply(`ok\n${note.content[0].text}`), user("go on")],
    [user("/claude-code-terminal 00000001"), reply(`${TERMINAL_MARKER} no conversation \`00000001\``), user("go on")],
  ]) {
    assert.equal(boundTerminalConversation(prompt), null, JSON.stringify(prompt[0]))
  }
  assert.equal(boundConversationId(`${TERMINAL_MARKER} continuing \`${"a".repeat(36)}\` in this session.`), null)
})

test("the exchange never reaches Claude, and does not count as a conversation", () => {
  const exchange = [user("/claude-code-terminal 00000001"), boundNote(1)]
  assert.deepEqual(filterSideQuestionHistory([...exchange, user("go on")]), [user("go on")])
  assert.equal(hasEarlierConversation([...exchange, user("go on")]), false)
  assert.equal(hasEarlierConversation([user("hi"), reply("yes"), user("go on")]), true)
  // A note that led a real reply is stripped off it and the reply stays.
  const lost = { role: "assistant", content: [{ type: "text", text: `${TERMINAL_MARKER} gone` }, { type: "text", text: "answer" }] } as any
  assert.deepEqual(filterSideQuestionHistory([user("a"), lost])[1].content, [{ type: "text", text: "answer" }])
})

test("the whole command: list, bind, and every refusal", async () => {
  const s = scene("default", "work")
  s.write(id(1), terminal("first | thing"), "work")
  const ask = (argument: string, extra: object = {}) =>
    answerTerminalCommand({
      argument,
      ...s,
      now: s.now(),
      known: NONE,
      hasSession: true,
      hasConversation: false,
      handoff: async () => ({ kind: "none" }),
      ...extra,
    })
  const list = await ask("")
  assert.match(list.text, /^▌ \*\*terminal conversation:\*\*/)
  assert.match(list.text, /\| `00000001` \| 2m ago \| work \| first \\\| thing \|/)
  assert.doesNotMatch(list.text, /handoff/)
  assert.equal(list.bound, undefined)
  assert.match((await ask("", { hasConversation: true })).text, /start a new one[\s\S]*handoff/)
  assert.doesNotMatch((await ask("", { accounts: [s.accounts[1]] })).text, /\| account \|/)
  // An account this conversation may not read is simply not among the accounts.
  assert.match((await ask("", { accounts: [s.accounts[0]] })).text, /no Claude Code conversation was started/)

  const bound = await ask("00000001")
  assert.equal(bound.bound, id(1))
  assert.equal(boundConversationId(bound.text), id(1))
  assert.match(bound.text, /on the work account/)
  for (const [argument, extra, expected] of [
    ["00000001", { hasConversation: true }, /not continued here/],
    ["00000001", { hasSession: false }, /nothing was continued/],
    ["00000001", { known: new Set([id(1)]) }, /already belongs to an opencode session/],
    ["00000001", { accounts: [s.accounts[0]] }, /no conversation `00000001`/],
    ["nonsense!", {}, /not a conversation id/],
    ["handoff", {}, /not answered in this session yet/],
    ["handoff", { handoff: async () => ({ kind: "busy" }) }, /still working/],
  ] as const) {
    const answer = await ask(argument, extra)
    assert.match(answer.text, expected)
    assert.equal(answer.bound, undefined)
    assert.equal(boundConversationId(answer.text), null)
  }
})

test("the hand-off command names the folder, and the account only when it is a configured one", () => {
  const home = "/Users/me"
  const base = { claudeSessionId: id(1), cwd: "/Users/me/code/app", promptSnapshotFlag: true }
  assert.equal(
    handoffCommand({ ...base, configDir: "/Users/me/.claude" }, home, "darwin"),
    `cd ~/code/app && claude --resume ${id(1)} --system-prompt-snapshot off`,
  )
  assert.equal(
    handoffCommand({ ...base, configDir: "/Users/me/.claude-work", cwd: "/tmp/it's here", promptSnapshotFlag: false }, home, "linux"),
    `cd '/tmp/it'\\''s here' && CLAUDE_CONFIG_DIR=~/.claude-work claude --resume ${id(1)}`,
  )
  assert.equal(
    claudeCommandFor("claude --resume x", "C:\\Users\\me\\.claude-work", "C:\\Users\\me", "win32"),
    "$env:CLAUDE_CONFIG_DIR='C:\\Users\\me\\.claude-work'; claude --resume x; Remove-Item Env:CLAUDE_CONFIG_DIR",
  )
  assert.equal(shellQuote("C:\\it's", "C:\\", "win32"), "'C:\\it''s'")
  // The login note's command is the same builder, and reads as it did.
  assert.equal(loginCommandFor(undefined, home, "darwin"), "claude auth login")
  assert.equal(loginCommandFor("/Users/me/.claude-work", home, "darwin"), "CLAUDE_CONFIG_DIR=~/.claude-work claude auth login")
})

test("what the conversation cost is its newest cost-state row, wherever that is", async () => {
  const s = scene()
  const cost = (totalCostUSD: number) => ({ type: "cost-state", totalCostUSD })
  const file = s.write(id(1), [cost(0.1), ...terminal("hi"), cost(0.25), { type: "last-prompt" }])
  assert.equal(await recordedCostUsd(file), 0.25)
  // Quoted inside a message it is somebody's text.
  appendFileSync(file, `${JSON.stringify(typed('{"type":"cost-state","totalCostUSD":9}'))}\n`)
  assert.equal(await recordedCostUsd(file), 0.25)
  // Far from the end, on whichever side of a chunk's edge it falls.
  for (const pad of [1024 * 1024 - 60, 1024 * 1024 - 30, 1024 * 1024, 2_500_000]) {
    const far = s.write(id(2), [cost(0.5), { type: "x", pad: "y".repeat(pad) }])
    assert.equal(await recordedCostUsd(far), 0.5, String(pad))
  }
  assert.equal(await recordedCostUsd(s.write(id(3), terminal("hi"))), undefined)
  assert.equal(await recordedCostUsd(join(s.cwd, "missing.jsonl")), undefined)
})

test("the prompt flag rides beside a resume or a fork, never on a fresh spawn", () => {
  const args = (opts: object) => buildCliArgs({ sessionKey: "terminal-args", skipPermissions: true, ...opts })
  const fork = args({ forkFromClaudeSessionId: id(1), promptSnapshotOff: true })
  assert.deepEqual(fork.slice(fork.indexOf("--resume"), fork.indexOf("--resume") + 5), [
    "--resume",
    id(1),
    "--fork-session",
    "--system-prompt-snapshot",
    "off",
  ])
  assert.ok(!args({ promptSnapshotOff: true }).includes("--system-prompt-snapshot"))
  assert.ok(!args({ forkFromClaudeSessionId: id(1) }).includes("--system-prompt-snapshot"))
  assert.deepEqual(interactiveExtraArgs({ cwd: "/", promptSnapshotOff: true } as any).slice(-2), ["--system-prompt-snapshot", "off"])
  assert.ok(!interactiveExtraArgs({ cwd: "/" } as any).includes("--system-prompt-snapshot"))
})

test("a compaction fork keeps the prompt file only where the recorded prompt is off", () => {
  const spawned = ["--print", "--append-system-prompt-file", "/p", "--model", "m"]
  assert.ok(!compactionForkArgs(spawned, id(1)).includes("/p"))
  const bound = compactionForkArgs([...spawned, "--system-prompt-snapshot", "off"], id(1))
  assert.equal(bound[bound.indexOf("--append-system-prompt-file") + 1], "/p")
  assert.equal(bound[bound.indexOf("--system-prompt-snapshot") + 1], "off")
})

test("nothing read out of a transcript is logged", () => {
  const source = readFileSync(new URL("../src/terminal-sessions.ts", import.meta.url), "utf8")
  assert.doesNotMatch(source, /logger\.js|console\./)
})
