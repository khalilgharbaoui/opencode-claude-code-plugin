/**
 * `--allow-account-switch` on a resume of a transcript the plugin carried here
 * from another account (h #g340): the registry of carried copies, what a carry
 * result adds to it, the TUI's environment, the argv builders, and the resume
 * record that carries the fact across a restart.
 *
 * Portable: no fake CLI, only scratch directories. The end-to-end half, real
 * `doStream` turns over two account providers, is
 * `test/account-switch-stream.test.ts`.
 *
 * Usage: npx tsx --test test/account-switch.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test } from "node:test"

const {
  ALLOW_ACCOUNT_SWITCH_FLAG,
  DISABLE_ACCOUNT_DIALOG_ENV,
  MAX_CARRIED_TRANSCRIPTS,
  _resetCarriedTranscripts,
  accountDialogEnv,
  isCarriedTranscript,
  noteCarriedTranscript,
  noteTranscriptCarry,
} = await import("../src/account-switch.js")
const { carryTranscriptToAccount } = await import("../src/account-transcript.js")
const { compactionForkArgs } = await import("../src/compaction-fork.js")
const { encodeCwd } = await import("../src/claude-session-bun.js")
const {
  appendResumeIfNeeded,
  buildCliArgs,
  deleteClaudeSessionId,
  sessionKey,
  setClaudeSessionId,
} = await import("../src/session-manager.js")
const {
  _setResumeStorePath,
  findResumePoint,
  findSiblingResumePoint,
  recordResumePoint,
} = await import("../src/session-resume-store.js")

afterEach(() => {
  _resetCarriedTranscripts()
})

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

test("a carried copy is remembered by config dir and session id, and nothing else matches", () => {
  noteCarriedTranscript("/home/me/.claude-beta", "s-1")
  assert.equal(isCarriedTranscript("/home/me/.claude-beta", "s-1"), true)
  // The same path spelled another way is the same file.
  assert.equal(isCarriedTranscript("/home/me/.claude-beta/", "s-1"), true)
  assert.equal(isCarriedTranscript("/home/me/./.claude-beta", "s-1"), true)
  // The original on the account it began on is not a carried copy.
  assert.equal(isCarriedTranscript("/home/me/.claude-alpha", "s-1"), false)
  assert.equal(isCarriedTranscript("/home/me/.claude-beta", "s-2"), false)
  assert.equal(isCarriedTranscript(undefined, "s-1"), false)
  assert.equal(isCarriedTranscript("/home/me/.claude-beta", undefined), false)
})

test("the registry is bounded and forgets the oldest copy first", () => {
  for (let i = 0; i <= MAX_CARRIED_TRANSCRIPTS; i++) noteCarriedTranscript("/dir", `s-${i}`)
  assert.equal(isCarriedTranscript("/dir", "s-0"), false, "the oldest went")
  assert.equal(isCarriedTranscript("/dir", "s-1"), true)
  assert.equal(isCarriedTranscript("/dir", `s-${MAX_CARRIED_TRANSCRIPTS}`), true)
  // Noting one again makes it the newest, so the next overflow takes s-2.
  noteCarriedTranscript("/dir", "s-1")
  noteCarriedTranscript("/dir", "s-next")
  assert.equal(isCarriedTranscript("/dir", "s-1"), true)
  assert.equal(isCarriedTranscript("/dir", "s-2"), false)
})

// ---------------------------------------------------------------------------
// What one carry adds
// ---------------------------------------------------------------------------

test("a copy from another account's directory is a carried copy, under the id the spawn resumes", () => {
  const carried = noteTranscriptCarry({
    carry: {
      kind: "carried",
      sessionId: "renamed-id",
      from: "/a/projects/x/s-1.jsonl",
      fromConfigDir: "/a",
      to: "/b/projects/x/renamed-id.jsonl",
      renamed: true,
    },
    sourceSessionId: "s-1",
    targetConfigDir: "/b",
  })
  assert.equal(carried, true)
  assert.equal(isCarriedTranscript("/b", "renamed-id"), true)
  assert.equal(isCarriedTranscript("/b", "s-1"), false, "the id the file has, not the one it had")
})

test("a copy within one directory (a moved session) is carried only if its source was", () => {
  const move = (sourceSessionId: string) =>
    noteTranscriptCarry({
      carry: {
        kind: "carried",
        sessionId: sourceSessionId,
        from: `/b/projects/old/${sourceSessionId}.jsonl`,
        fromConfigDir: "/b",
        to: `/b/projects/new/${sourceSessionId}.jsonl`,
        renamed: false,
      },
      sourceSessionId,
      targetConfigDir: "/b/",
    })
  assert.equal(move("began-here"), false)
  assert.equal(isCarriedTranscript("/b", "began-here"), false)

  noteCarriedTranscript("/b", "carried-earlier")
  assert.equal(move("carried-earlier"), true)
  assert.equal(isCarriedTranscript("/b", "carried-earlier"), true)
})

test("already-there and a refusal add nothing", () => {
  assert.equal(
    noteTranscriptCarry({
      carry: { kind: "already-there", sessionId: "s-1" },
      sourceSessionId: "s-1",
      targetConfigDir: "/b",
    }),
    false,
  )
  assert.equal(
    noteTranscriptCarry({
      carry: { kind: "refused", reason: "no-transcript-anywhere" },
      sourceSessionId: "s-1",
      targetConfigDir: "/b",
    }),
    false,
  )
  assert.equal(isCarriedTranscript("/b", "s-1"), false)
})

test("carryTranscriptToAccount names the directory it copied from", async () => {
  const root = mkdtempSync(join(tmpdir(), "opencode-account-switch-carry-"))
  try {
    const cwd = join(root, "work")
    mkdirSync(cwd)
    const alpha = join(root, "alpha")
    const beta = join(root, "beta")
    const projects = join(alpha, "projects", encodeCwd(cwd))
    mkdirSync(projects, { recursive: true })
    writeFileSync(join(projects, "s-1.jsonl"), '{"type":"user"}\n')

    const carry = await carryTranscriptToAccount({
      sessionId: "s-1",
      cwd,
      targetConfigDir: beta,
      accountConfigDirs: [alpha, beta],
    })
    assert.equal(carry.kind, "carried")
    if (carry.kind !== "carried") return
    assert.equal(carry.fromConfigDir, alpha)
    assert.equal(noteTranscriptCarry({ carry, sourceSessionId: "s-1", targetConfigDir: beta }), true)
    assert.equal(isCarriedTranscript(beta, "s-1"), true)
    assert.equal(isCarriedTranscript(alpha, "s-1"), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// The TUI's environment
// ---------------------------------------------------------------------------

test("the TUI gets the dialog switch on a carried resume only, and an operator's value wins", () => {
  const base = { PATH: "/usr/bin" }
  assert.deepEqual(accountDialogEnv(base, false), base)
  assert.deepEqual(accountDialogEnv(base, true), { PATH: "/usr/bin", [DISABLE_ACCOUNT_DIALOG_ENV]: "1" })
  assert.equal(DISABLE_ACCOUNT_DIALOG_ENV, "CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG")
  // The operator's own value, `0` included, is theirs.
  assert.equal(accountDialogEnv({ [DISABLE_ACCOUNT_DIALOG_ENV]: "0" }, true)[DISABLE_ACCOUNT_DIALOG_ENV], "0")
  // Not mutated in place.
  const env: Record<string, string | undefined> = {}
  accountDialogEnv(env, true)
  assert.deepEqual(env, {})
})

// ---------------------------------------------------------------------------
// The argv builders
// ---------------------------------------------------------------------------

const KEY = sessionKey("/work", "claude-test::tools::ses_switch::context=[\"claude-code-beta\",null]")

test("buildCliArgs puts the flag beside a plain --resume, and only there", () => {
  try {
    setClaudeSessionId(KEY, "carried-id")
    const args = buildCliArgs({ sessionKey: KEY, skipPermissions: true, allowAccountSwitch: true })
    const at = args.indexOf("--resume")
    assert.deepEqual(args.slice(at, at + 3), ["--resume", "carried-id", ALLOW_ACCOUNT_SWITCH_FLAG])
    assert.equal(args.filter((arg) => arg === ALLOW_ACCOUNT_SWITCH_FLAG).length, 1)

    // Not asked for: nothing.
    const plain = buildCliArgs({ sessionKey: KEY, skipPermissions: true })
    assert.ok(plain.includes("--resume"))
    assert.ok(!plain.includes(ALLOW_ACCOUNT_SWITCH_FLAG))
  } finally {
    deleteClaudeSessionId(KEY)
  }

  // A fresh spawn resumes nothing, so there is nothing to allow.
  const fresh = buildCliArgs({ sessionKey: KEY, skipPermissions: true, allowAccountSwitch: true })
  assert.ok(!fresh.includes("--resume"))
  assert.ok(!fresh.includes(ALLOW_ACCOUNT_SWITCH_FLAG))

  // A fork is a copy, which the current sign-in may continue without it.
  const fork = buildCliArgs({
    sessionKey: KEY,
    skipPermissions: true,
    forkFromClaudeSessionId: "carried-id",
    allowAccountSwitch: true,
  })
  assert.ok(fork.includes("--fork-session"))
  assert.ok(!fork.includes(ALLOW_ACCOUNT_SWITCH_FLAG))
})

test("a watchdog respawn keeps the flag with its --resume, and a fork's respawn never had it", () => {
  const carriedArgs = ["--print", "--resume", "carried-id", ALLOW_ACCOUNT_SWITCH_FLAG]
  assert.deepEqual(appendResumeIfNeeded(KEY, carriedArgs), carriedArgs)

  try {
    setClaudeSessionId(KEY, "fork-own-id")
    const forkArgs = ["--print", "--resume", "parent-id", "--fork-session"]
    const respawned = appendResumeIfNeeded(KEY, forkArgs)
    assert.deepEqual(respawned, ["--print", "--resume", "fork-own-id"])
    // A fresh spawn's respawn resumes the session it began itself.
    assert.deepEqual(appendResumeIfNeeded(KEY, ["--print"]), ["--print", "--resume", "fork-own-id"])
  } finally {
    deleteClaudeSessionId(KEY)
  }
})

test("a compaction fork drops the flag with the conversation's own --resume", () => {
  const out = compactionForkArgs(
    ["--print", "--model", "claude-test", "--resume", "carried-id", ALLOW_ACCOUNT_SWITCH_FLAG, "--verbose"],
    "carried-id",
  )
  assert.ok(!out.includes(ALLOW_ACCOUNT_SWITCH_FLAG), JSON.stringify(out))
  assert.deepEqual(out.slice(-3), ["--resume", "carried-id", "--fork-session"])
  assert.ok(out.includes("--verbose"), "an unrelated flag stays")
})

// ---------------------------------------------------------------------------
// The resume record
// ---------------------------------------------------------------------------

const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const assistantText = (text: string) =>
  ({ role: "assistant", content: [{ type: "text", text }] }) as any
const BEFORE = [{ role: "system", content: "You help." }, userText("Remember MARLIN. Reply OK.")] as any
const AFTER = [...BEFORE, assistantText("OK"), userText("What was it?")] as any

test("a resume record says a transcript is a carried copy, and only a record that does", () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-account-switch-store-"))
  _setResumeStorePath(join(dir, "claude-sessions.json"))
  try {
    const transcript = join(dir, "transcript.jsonl")
    writeFileSync(transcript, "{}\n")
    const key = (model: string) =>
      sessionKey("/work", `${model}::tools::ses_store::context=[\"claude-code-beta\",null]`)

    recordResumePoint(key("first"), "carried-id", BEFORE, "/cli", {
      configDir: "/home/me/.claude-beta",
      account: "beta",
      carried: true,
    })
    const hit = findResumePoint({
      sessionKey: key("first"),
      prompt: AFTER,
      cliPath: "/cli",
      transcriptPath: () => transcript,
    })
    assert.equal(hit?.claudeSessionId, "carried-id")
    assert.equal(hit?.carriedIn, "/home/me/.claude-beta")

    // A model change after a restart finds the same record as a sibling.
    const sibling = findSiblingResumePoint({
      sessionKey: key("second"),
      prompt: AFTER,
      cliPath: "/cli",
      transcriptPath: () => transcript,
      isBusy: () => false,
    })
    assert.equal(sibling?.claudeSessionId, "carried-id")
    assert.equal(sibling?.carriedIn, "/home/me/.claude-beta")

    // The same turn recorded again as not carried rewrites the record.
    recordResumePoint(key("first"), "carried-id", BEFORE, "/cli", {
      configDir: "/home/me/.claude-beta",
      account: "beta",
    })
    const plain = findResumePoint({
      sessionKey: key("first"),
      prompt: AFTER,
      cliPath: "/cli",
      transcriptPath: () => transcript,
    })
    assert.equal(plain?.claudeSessionId, "carried-id")
    assert.equal(plain?.carriedIn, undefined)

    // Carried, but with no directory to name: nothing to point at.
    recordResumePoint(key("third"), "carried-id", BEFORE, "/cli", { carried: true })
    const nameless = findResumePoint({
      sessionKey: key("third"),
      prompt: AFTER,
      cliPath: "/cli",
      transcriptPath: () => transcript,
    })
    assert.equal(nameless?.carriedIn, undefined)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})
