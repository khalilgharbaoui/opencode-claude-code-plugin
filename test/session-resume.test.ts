/**
 * Resuming a conversation's Claude session after opencode restarts
 * (`src/session-resume-store.ts`), instead of replaying the thread as text.
 *
 * The unit half drives the store against a scratch file. The end-to-end half
 * drives two real `doStream` turns through a fake CLI with the in-memory
 * session id dropped between them, which is exactly what a new opencode
 * process sees, and checks the second spawn's argv and envelope.
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart } from "@ai-sdk/provider"

import {
  _setResumeStorePath,
  findForkResumePoint,
  findResumePoint,
  findSiblingResumePoint,
  forgetResumePoint,
  FULL_RECORD_MAX_AGE_MS,
  MAX_RESUME_RECORDS,
  moveResumePoint,
  recordResumePoint,
  RESUME_RECORD_MAX_AGE_MS,
  resumeStorePath,
} from "../src/session-resume-store.js"
import { DIGEST_VERSION, IMAGE_REMOVED_TEXT, conversationDigests, digestOfChain } from "../src/session-fork.js"
import { encodeCwd } from "../src/claude-session-bun.js"
import {
  _forgetClaudeSessionIdInMemory,
  deleteActiveProcessAndWait,
  deleteClaudeSessionId,
  getClaudeSessionId,
  sessionKey,
} from "../src/session-manager.js"
import { detectCliVersion } from "../src/cli-version.js"
import { createClaudeCode } from "../src/index.js"

const CLI = "/opt/claude/claude"
const userText = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as any
const assistantText = (text: string) =>
  ({ role: "assistant", content: [{ type: "text", text }] }) as any

/** What the last turn before the restart was asked to continue. */
const BEFORE = [
  { role: "system", content: "You are a helpful assistant." },
  userText("Explain the cache."),
  assistantText("The cache stores the prompt prefix."),
  userText("Now explain resuming."),
] as any

/** The same conversation after the restart: plus Claude's reply, plus new input. */
const AFTER = [...BEFORE, assistantText("Resuming continues a session."), userText("Shorter, please.")] as any

function scratchStore(): { dir: string; transcript: (id: string) => string } {
  const dir = mkdtempSync(join(tmpdir(), "opencode-resume-store-"))
  _setResumeStorePath(join(dir, "state", "claude-sessions.json"))
  return { dir, transcript: (id) => join(dir, `${id}.jsonl`) }
}

function find(key: string, prompt: any, transcript: (id: string) => string, cliPath = CLI) {
  return findResumePoint({ sessionKey: key, prompt, cliPath, transcriptPath: transcript })
}

test("a recorded conversation is found again by a new process", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-a", "claude-1", BEFORE, CLI)
    writeFileSync(transcript("claude-1"), "")
    // A new process: the cache is dropped and the file is read back.
    _setResumeStorePath(resumeStorePath())
    assert.deepEqual(find("key-a", AFTER, transcript), { claudeSessionId: "claude-1", matched: 3 })
    // 0600, because the keys carry working directories.
    assert.equal(statSync(resumeStorePath()).mode & 0o777, 0o600)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

// The shape chain is derived from the strict one rather than hashed again
// (h #g357), so the record must still hold exactly what hashing it would give:
// the model-change lookup compares it with a chain built that way.
test("a record's shape chain is the one hashing the prompt would give", () => {
  const { dir } = scratchStore()
  try {
    const prompt = [
      { role: "system", content: "You are a helpful assistant." },
      userText("Read the file."),
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "It is short." },
          { type: "text", text: "Reading." },
          { type: "tool-call", toolCallId: "call-1", toolName: "bash", input: { command: "cat a.txt" } },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "call-1", toolName: "bash", output: { type: "text", value: "hello" } },
        ],
      },
      { role: "assistant", content: "It says hello." },
      userText("Thanks.\n\n<dcp-message-id>m0005</dcp-message-id>"),
    ] as any
    recordResumePoint("key-shape", "claude-shape", prompt, CLI)
    const record = JSON.parse(readFileSync(resumeStorePath(), "utf8")).sessions["key-shape"]
    assert.deepEqual(record.chainDigest, digestOfChain(conversationDigests(prompt)))
    assert.deepEqual(record.shapeDigest, digestOfChain(conversationDigests(prompt, { assistantContent: false })))
    assert.notDeepEqual(record.shapeDigest, record.chainDigest)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A message as opencode-dcp hands it to a provider: its reference appended. */
const dcpTag = (ref: string) => `<dcp-message-id>${ref}</dcp-message-id>`
const dcpUser = (text: string, ref: string) => userText(`${text}\n\n${dcpTag(ref)}`)
const dcpAssistant = (text: string, ref: string) => assistantText(`${text}\n\n${dcpTag(ref)}`)

/**
 * The measured case (h #g258): an undo removed the second of three messages,
 * which dcp had already numbered m0003, so the third went out as m0004. dcp
 * forgets its numbering on a restart and renumbers from m0001, so the same
 * third message comes back as m0003.
 */
const DCP_BEFORE = [
  { role: "system", content: "You are a helpful assistant." },
  dcpUser("Explain the cache.", "m0001"),
  dcpAssistant("The cache stores the prompt prefix.", "m0002"),
  dcpUser("Now explain resuming.", "m0004"),
] as any
const DCP_AFTER = [
  { role: "system", content: "You are a helpful assistant." },
  dcpUser("Explain the cache.", "m0001"),
  dcpAssistant("The cache stores the prompt prefix.", "m0002"),
  dcpUser("Now explain resuming.", "m0003"),
  dcpAssistant("Resuming continues a session.", "m0004"),
  dcpUser("Shorter, please.", "m0005"),
] as any

test("dcp renumbering its references across a restart is not a changed conversation (h #g258)", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-dcp", "claude-dcp", DCP_BEFORE, CLI)
    writeFileSync(transcript("claude-dcp"), "")
    _setResumeStorePath(resumeStorePath())
    assert.deepEqual(find("key-dcp", DCP_AFTER, transcript), { claudeSessionId: "claude-dcp", matched: 3 })

    // Still a comparison of content: an edited message under the reference
    // it had is refused.
    const edited = [...DCP_AFTER]
    edited[3] = dcpUser("Now explain forking.", "m0003")
    assert.equal(find("key-dcp", edited, transcript), undefined)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a record written before the digest version is compared the way it was built (h #g258)", () => {
  const { dir, transcript } = scratchStore()
  try {
    // A conversation with no undo: dcp numbered it the same before and after.
    const plainBefore = [...DCP_BEFORE.slice(0, 3), dcpUser("Now explain resuming.", "m0003")]
    const plainAfter = [
      ...plainBefore,
      dcpAssistant("Resuming continues a session.", "m0004"),
      dcpUser("Shorter, please.", "m0005"),
    ]
    // What the previous release wrote: version-1 digests, no `version` field.
    const oldRecord = (prompt: any, claudeSessionId: string) => ({
      claudeSessionId,
      cliPath: CLI,
      chain: conversationDigests(prompt, { version: 1 }),
      shape: conversationDigests(prompt, { assistantContent: false, version: 1 }),
      updatedAt: Date.now(),
    })
    mkdirSync(join(dir, "state"), { recursive: true })
    writeFileSync(
      resumeStorePath(),
      JSON.stringify({
        version: 1,
        sessions: {
          "key-plain": oldRecord(plainBefore, "claude-plain"),
          "key-undo": oldRecord(DCP_BEFORE, "claude-undo"),
        },
      }),
    )
    writeFileSync(transcript("claude-plain"), "")
    writeFileSync(transcript("claude-undo"), "")
    _setResumeStorePath(resumeStorePath())

    // The restart that installs the upgrade still resumes what the old build
    // would have, rather than replaying every dcp conversation once.
    assert.deepEqual(find("key-plain", plainAfter, transcript), { claudeSessionId: "claude-plain", matched: 3 })
    // What an old record cannot be helped with: it hashed the old number.
    assert.equal(find("key-undo", DCP_AFTER, transcript), undefined)

    // The next result writes a current record, which a renumbering no longer
    // breaks.
    recordResumePoint("key-plain", "claude-plain", plainAfter, CLI)
    const onDisk = JSON.parse(readFileSync(resumeStorePath(), "utf8")).sessions["key-plain"]
    assert.equal(onDisk.version, DIGEST_VERSION)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

/** A conversation with an image in it, whole and as opencode sends it after a cut. */
const look = (part: unknown) =>
  ({ role: "user", content: [{ type: "text", text: "What is this?" }, part] }) as any
const IMAGE = { type: "file", mediaType: "image/jpeg", data: "AAAA" }
const REMOVED = { type: "text", text: IMAGE_REMOVED_TEXT }
const imageBefore = (part: unknown) => [...BEFORE.slice(0, 3), look(part)] as any
const imageAfter = (part: unknown) =>
  [...imageBefore(part), assistantText("A cat."), userText("Sure?")] as any

test("an image opencode took out of the request is not a changed conversation (h #g363)", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-image", "claude-image", imageBefore(IMAGE), CLI)
    writeFileSync(transcript("claude-image"), "")
    _setResumeStorePath(resumeStorePath())
    assert.deepEqual(find("key-image", imageAfter(REMOVED), transcript), { claudeSessionId: "claude-image", matched: 3 })
    assert.deepEqual(find("key-image", imageAfter(IMAGE), transcript), { claudeSessionId: "claude-image", matched: 3 })
    assert.equal(find("key-image", imageAfter({ ...IMAGE, data: "BBBB" }), transcript), undefined, "a swapped image")
    assert.equal(find("key-image", [...BEFORE.slice(0, 3), userText("What is this?"), ...imageAfter(IMAGE).slice(4)], transcript), undefined, "an image taken out by hand")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a version 3 record with an image in it is still compared as version 3 (h #g363)", () => {
  const { dir, transcript } = scratchStore()
  try {
    mkdirSync(join(dir, "state"), { recursive: true })
    writeFileSync(
      resumeStorePath(),
      JSON.stringify({
        version: 1,
        sessions: {
          "key-image": {
            claudeSessionId: "claude-image",
            cliPath: CLI,
            chain: conversationDigests(imageBefore(IMAGE), { version: 3 }),
            shape: conversationDigests(imageBefore(IMAGE), { assistantContent: false, version: 3 }),
            version: 3,
            updatedAt: Date.now(),
          },
        },
      }),
    )
    writeFileSync(transcript("claude-image"), "")
    _setResumeStorePath(resumeStorePath())
    assert.deepEqual(find("key-image", imageAfter(IMAGE), transcript), { claudeSessionId: "claude-image", matched: 3 })
    assert.equal(find("key-image", imageAfter(REMOVED), transcript), undefined, "it hashed the bytes")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})
// ---------------------------------------------------------------------------
// The size of the file, and the older versions that share it (h #g363).
// ---------------------------------------------------------------------------

const affinityKey = (session: string, model = "claude-opus-5-6") =>
  `/work::${model}::tools::${session}::context=["claude-code","build"]`

/** A record as versions up to 0.86.1 wrote it: every message's digest, twice. */
const olderRecord = (claudeSessionId: string, prompt: any, age: number) => ({
  claudeSessionId,
  cliPath: CLI,
  chain: conversationDigests(prompt, { version: 3 }),
  shape: conversationDigests(prompt, { assistantContent: false, version: 3 }),
  version: 3,
  updatedAt: Date.now() - age,
})

const readSessions = () => JSON.parse(readFileSync(resumeStorePath(), "utf8")).sessions as Record<string, any>
const writeSessions = (sessions: Record<string, unknown>) => {
  mkdirSync(join(resumeStorePath(), ".."), { recursive: true })
  writeFileSync(resumeStorePath(), JSON.stringify({ version: 1, sessions }))
  _setResumeStorePath(resumeStorePath())
}

/**
 * What an opencode process on an older plugin does to the shared file at the
 * end of each of its turns, the rule every version since 0.39.0 has: records
 * whose `chain` is not a list of digests are dropped, the rest go back whole.
 */
function olderVersionWrites(key: string, record: unknown) {
  const kept = Object.entries(readSessions()).filter(
    ([, value]) =>
      typeof value.claudeSessionId === "string" &&
      typeof value.cliPath === "string" &&
      typeof value.updatedAt === "number" &&
      Array.isArray(value.chain) &&
      value.chain.every((entry: any) => typeof entry.role === "string" && typeof entry.digest === "string"),
  )
  writeSessions({ ...Object.fromEntries(kept), [key]: record })
}

test("a record is as small for a long conversation as for a short one (h #g363)", () => {
  const { dir, transcript } = scratchStore()
  try {
    const long = Array.from({ length: 3000 }, (_, i) =>
      i % 2 === 0 ? userText(`question ${i}`) : assistantText(`answer ${i}`),
    ).slice(0, -1) as any
    recordResumePoint("key-long", "claude-long", long, CLI)
    assert.ok(statSync(resumeStorePath()).size < 1000, `${statSync(resumeStorePath()).size} bytes`)
    writeFileSync(transcript("claude-long"), "")
    _setResumeStorePath(resumeStorePath())
    const next = [...long, assistantText("the reply"), userText("go on")] as any
    assert.deepEqual(find("key-long", next, transcript), { claudeSessionId: "claude-long", matched: 2999 })
    const edited = [...next]
    edited[1500] = userText("question 1500, edited")
    assert.equal(find("key-long", edited, transcript), undefined, "one changed message of 2,999")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an older version's records are found, and shortened once a day old (h #g363)", () => {
  const { dir, transcript } = scratchStore()
  const fresh = affinityKey("ses_fresh")
  const old = affinityKey("ses_old")
  const lookups = (session: string) => ({
    same: find(affinityKey(session), AFTER, transcript)?.claudeSessionId,
    sibling: findSiblingResumePoint({
      sessionKey: affinityKey(session, "claude-haiku-5-5"),
      prompt: AFTER,
      cliPath: CLI,
      transcriptPath: transcript,
      isBusy: () => false,
    })?.claudeSessionId,
    edited: find(affinityKey(session), [userText("Something else."), ...AFTER.slice(2)], transcript),
  })
  try {
    const records = {
      [old]: olderRecord("claude-old", BEFORE, FULL_RECORD_MAX_AGE_MS + 60_000),
      [fresh]: olderRecord("claude-fresh", BEFORE, 60_000),
      "key-stale": olderRecord("claude-stale", BEFORE, RESUME_RECORD_MAX_AGE_MS + 60_000),
    }
    for (const id of ["claude-old", "claude-fresh"]) writeFileSync(transcript(id), "")
    writeSessions(records)
    assert.deepEqual(lookups("ses_old"), { same: "claude-old", sibling: "claude-old", edited: undefined })
    assert.deepEqual(lookups("ses_fresh"), { same: "claude-fresh", sibling: "claude-fresh", edited: undefined })

    recordResumePoint("key-a", "claude-a", BEFORE, CLI)
    const onDisk = readSessions()
    assert.deepEqual(Object.keys(onDisk).sort(), [fresh, old, "key-a"].sort(), "and one past the age limit is gone")
    // Its own version may still need it: nothing of it changed.
    assert.deepEqual(onDisk[fresh], records[fresh])
    assert.deepEqual(onDisk[old].chain, [])
    assert.equal(onDisk[old].shape, undefined)
    assert.equal(onDisk[old].version, 3, "still compared the way it was built")
    assert.equal(onDisk[old].updatedAt, records[old].updatedAt)

    _setResumeStorePath(resumeStorePath())
    assert.deepEqual(lookups("ses_old"), { same: "claude-old", sibling: "claude-old", edited: undefined })
    assert.deepEqual(lookups("ses_fresh"), { same: "claude-fresh", sibling: "claude-fresh", edited: undefined })
    // A new opencode session forked from the whole conversation finds it too.
    rmSync(transcript("claude-fresh"))
    assert.deepEqual(
      findForkResumePoint({
        sessionKey: affinityKey("ses_fork"),
        prompt: AFTER,
        cliPath: CLI,
        transcriptPath: transcript,
        isBusy: () => false,
      }),
      { claudeSessionId: "claude-old", parentKey: old, matched: 3 },
    )
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an older version sharing the file keeps this version's records (h #g363)", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-new", "claude-new", BEFORE, CLI)
    writeFileSync(transcript("claude-new"), "")
    const written = readSessions()["key-new"]
    olderVersionWrites("key-older", olderRecord("claude-older", BEFORE, 0))
    assert.deepEqual(readSessions()["key-new"], written, "nothing of it is lost")
    // The one thing that version sees in it: a conversation of no messages,
    // which it never takes for this one.
    assert.deepEqual(written.chain, [])
    assert.equal(written.shape, undefined)
    assert.equal(find("key-new", AFTER, transcript)?.claudeSessionId, "claude-new")

    moveResumePoint("key-new", "key-moved")
    _setResumeStorePath(resumeStorePath())
    assert.equal(find("key-moved", AFTER, transcript)?.claudeSessionId, "claude-new")
    assert.equal(find("key-new", AFTER, transcript), undefined)
    forgetResumePoint("key-moved")
    forgetResumePoint("key-older")
    assert.deepEqual(readSessions(), {}, "a deleted session leaves nothing, whoever wrote it")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a record with a damaged digest is dropped and the others stay (h #g363)", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-good", "claude-good", BEFORE, CLI)
    writeFileSync(transcript("claude-good"), "")
    const good = readSessions()["key-good"]
    writeSessions({
      "key-good": good,
      "key-bad": { ...good, chainDigest: "not a digest" },
      "key-bad-shape": { ...good, shapeDigest: { length: "3", digest: 7 } },
      "key-none": { ...good, chainDigest: undefined, shapeDigest: undefined },
    })
    assert.equal(find("key-bad", AFTER, transcript), undefined)
    assert.equal(find("key-none", AFTER, transcript), undefined, "a record that names no conversation matches none")
    recordResumePoint("key-other", "claude-other", BEFORE, CLI)
    assert.deepEqual(Object.keys(readSessions()).sort(), ["key-good", "key-none", "key-other"])
    assert.equal(find("key-good", AFTER, transcript)?.claudeSessionId, "claude-good")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})
test("every mismatch falls back to the replay", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-a", "claude-1", BEFORE, CLI)
    writeFileSync(transcript("claude-1"), "")

    assert.equal(find("key-b", AFTER, transcript), undefined, "another session key")
    assert.equal(find("key-a", AFTER, transcript, "/opt/other/claude"), undefined, "another binary")

    const edited = [...AFTER]
    edited[1] = userText("Explain the cache, briefly.")
    assert.equal(find("key-a", edited, transcript), undefined, "an edited message")

    const reverted = BEFORE.slice(0, 2)
    assert.equal(find("key-a", reverted, transcript), undefined, "a reverted conversation")

    const extraUser = [...BEFORE, userText("And again."), assistantText("ok"), userText("Next.")]
    assert.equal(find("key-a", extraUser, transcript), undefined, "a user message after the recorded chain")

    const openToolRound = [
      ...BEFORE,
      assistantText("Running it."),
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "bash", output: "x" }] },
    ] as any
    assert.equal(find("key-a", openToolRound, transcript), undefined, "a tool round trip in flight")

    rmSync(transcript("claude-1"))
    assert.equal(find("key-a", AFTER, transcript), undefined, "the transcript is gone")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a forgotten key is gone from disk too", () => {
  const { dir, transcript } = scratchStore()
  try {
    recordResumePoint("key-a", "claude-1", BEFORE, CLI)
    writeFileSync(transcript("claude-1"), "")
    forgetResumePoint("key-a")
    _setResumeStorePath(resumeStorePath())
    assert.equal(find("key-a", AFTER, transcript), undefined)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("two processes keep each other's records, and the store is capped", () => {
  const { dir } = scratchStore()
  try {
    recordResumePoint("key-a", "claude-1", BEFORE, CLI)
    // Another process wrote key-b after this one loaded the file.
    const file = resumeStorePath()
    const onDisk = JSON.parse(readFileSync(file, "utf8"))
    onDisk.sessions["key-b"] = { ...onDisk.sessions["key-a"], claudeSessionId: "claude-2" }
    writeFileSync(file, JSON.stringify(onDisk))
    recordResumePoint("key-c", "claude-3", BEFORE, CLI)
    const keys = Object.keys(JSON.parse(readFileSync(file, "utf8")).sessions)
    assert.deepEqual(keys.sort(), ["key-a", "key-b", "key-c"])

    for (let i = 0; i < MAX_RESUME_RECORDS + 5; i++) {
      recordResumePoint(`bulk-${i}`, `claude-bulk-${i}`, BEFORE, CLI)
    }
    const after = Object.keys(JSON.parse(readFileSync(file, "utf8")).sessions)
    assert.equal(after.length, MAX_RESUME_RECORDS)
    assert.ok(after.includes(`bulk-${MAX_RESUME_RECORDS + 4}`), "the newest survives the cap")
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a malformed store is an empty one, never an error", () => {
  const { dir, transcript } = scratchStore()
  try {
    mkdirSync(join(dir, "state"), { recursive: true })
    writeFileSync(resumeStorePath(), "{not json")
    _setResumeStorePath(resumeStorePath())
    assert.equal(find("key-a", AFTER, transcript), undefined)
    recordResumePoint("key-a", "claude-1", BEFORE, CLI)
    assert.ok(JSON.parse(readFileSync(resumeStorePath(), "utf8")).sessions["key-a"])
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

// A record another account wrote (h #g341): a failover override the restart
// forgot. The end-to-end half, both account plans, is
// `test/resume-record-account.test.ts`.

test("a record another account wrote is handed back for a carry, whatever its binary", () => {
  const { dir } = scratchStore()
  const alphaDir = join(dir, "alpha")
  const betaDir = join(dir, "beta")
  const asked: Array<string | undefined> = []
  const transcript = (id: string, configDir?: string) => {
    asked.push(configDir)
    return join(configDir ?? alphaDir, `${id}.jsonl`)
  }
  try {
    mkdirSync(alphaDir)
    mkdirSync(betaDir)
    recordResumePoint("key-a", "claude-1", BEFORE, "/wrappers/beta", {
      configDir: betaDir,
      account: "beta",
      carried: true,
    })
    writeFileSync(join(betaDir, "claude-1.jsonl"), "")
    const lookup = (extra: Record<string, unknown> = {}) =>
      findResumePoint({
        sessionKey: "key-a",
        prompt: AFTER,
        cliPath: "/wrappers/alpha",
        transcriptPath: transcript,
        account: "alpha",
        configDir: alphaDir,
        ...extra,
      })

    // Another wrapper is not a refusal here, the transcript asked for is the
    // record's own, and the carried mark (about beta's copy) is not passed on.
    assert.deepEqual(lookup(), {
      claudeSessionId: "claude-1",
      matched: 3,
      fromAccount: "beta",
      fromConfigDir: betaDir,
    })
    assert.equal(asked.at(-1), betaDir)
    // Windows: one binary for every account (h #g221), the same answer.
    assert.equal(
      findResumePoint({
        sessionKey: "key-a",
        prompt: AFTER,
        cliPath: "/wrappers/beta",
        transcriptPath: transcript,
        account: "alpha",
        configDir: alphaDir,
      })?.fromConfigDir,
      betaDir,
    )

    // The caller's account test, by its own token.
    const reasons: string[] = []
    assert.equal(
      lookup({
        refuseAccount: (account: string) => (account === "beta" ? "another-account-group" : undefined),
        onRefused: (reason: string) => reasons.push(reason),
      }),
      undefined,
    )
    assert.deepEqual(reasons, ["another-account-group"])

    // A stale original in this account's own directory never stands in for
    // the record's copy.
    writeFileSync(join(alphaDir, "claude-1.jsonl"), "")
    rmSync(join(betaDir, "claude-1.jsonl"))
    reasons.length = 0
    assert.equal(lookup({ onRefused: (reason: string) => reasons.push(reason) }), undefined)
    assert.deepEqual(reasons, ["transcript-gone"])
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a record of this account, or one with no account, is judged as before", () => {
  const { dir } = scratchStore()
  const alphaDir = join(dir, "alpha")
  const movedDir = join(dir, "alpha-moved")
  const transcript = (id: string, configDir?: string) => join(configDir ?? alphaDir, `${id}.jsonl`)
  try {
    mkdirSync(alphaDir)
    mkdirSync(movedDir)
    writeFileSync(join(alphaDir, "claude-1.jsonl"), "")
    writeFileSync(join(movedDir, "claude-1.jsonl"), "")
    const lookup = (cliPath: string, configDir = alphaDir) =>
      findResumePoint({
        sessionKey: "key-a",
        prompt: AFTER,
        cliPath,
        transcriptPath: transcript,
        account: "alpha",
        configDir,
      })

    // This account's record: the binary test, and the transcript under the
    // directory this turn spawns against.
    recordResumePoint("key-a", "claude-1", BEFORE, "/wrappers/alpha", {
      configDir: alphaDir,
      account: "alpha",
    })
    assert.deepEqual(lookup("/wrappers/alpha"), { claudeSessionId: "claude-1", matched: 3 })
    assert.equal(lookup("/wrappers/other"), undefined, "another binary")
    // The same account under a directory the operator has since changed is
    // still this account's: no carry, the binary test, this turn's directory.
    assert.deepEqual(lookup("/wrappers/alpha", movedDir), { claudeSessionId: "claude-1", matched: 3 })

    // A record an older version wrote names no account: the binary alone.
    recordResumePoint("key-a", "claude-1", BEFORE, "/wrappers/beta")
    assert.equal(lookup("/wrappers/alpha"), undefined)
    assert.deepEqual(lookup("/wrappers/beta"), { claudeSessionId: "claude-1", matched: 3 })

    // And a caller that names no account gets the lookup as it always was.
    recordResumePoint("key-a", "claude-1", BEFORE, "/wrappers/beta", {
      configDir: join(dir, "beta"),
      account: "beta",
    })
    assert.equal(find("key-a", AFTER, (id) => transcript(id), "/wrappers/alpha"), undefined)
  } finally {
    _setResumeStorePath(null)
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// End to end: a real doStream before and after a simulated restart.
// ---------------------------------------------------------------------------

const CONTEXT = 'context=["claude-code",null]'

function createResumeCli(options: { resumeAfterRestart?: boolean }) {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-session-resume-"))
  const configDir = join(cwd, "claude-config")
  const cliPath = join(cwd, "fake-claude.cjs")
  const eventsPath = join(cwd, "events.jsonl")
  writeFileSync(eventsPath, "")
  writeFileSync(
    cliPath,
    `#!/usr/bin/env node
const fs = require("node:fs")
const readline = require("node:readline")
const args = process.argv.slice(2)
const record = (event) => fs.appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(event) + "\\n")
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
if (args.includes("--version")) {
  process.stdout.write("2.1.288\\n")
  process.exit(0)
}
if (args.includes("--help")) {
  process.exit(0)
}
const at = args.indexOf("--resume")
const sessionId = at >= 0 ? args[at + 1] : "claude-before-restart"
record({ type: "spawn", args, sessionId })
emit({ type: "system", subtype: "init", session_id: sessionId })
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const envelope = JSON.parse(line)
  if (envelope.type !== "user") return
  record({ type: "input", sessionId, envelope })
  emit({ type: "assistant", session_id: sessionId, message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Answer" }] } })
  emit({ type: "result", subtype: "success", session_id: sessionId, is_error: false, usage: { input_tokens: 9, output_tokens: 4 } })
})
`,
    { mode: 0o755 },
  )
  _setResumeStorePath(join(cwd, "state", "claude-sessions.json"))

  const modelId = "claude-test-session-resume"
  const model = createClaudeCode({
    cliPath,
    cwd,
    configDir,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
    interactive: false,
    autoContinueIncompleteTurns: false,
    ...(options.resumeAfterRestart === undefined ? {} : { resumeAfterRestart: options.resumeAfterRestart }),
  } as any).languageModel(modelId)
  const key = sessionKey(cwd, `${modelId}::tools::ses_restart::${CONTEXT}`)

  return {
    key,
    events: () =>
      readFileSync(eventsPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as any),
    /** The transcript the CLI would have written, which the store checks for. */
    writeTranscript(id: string) {
      const dir = join(configDir, "projects", encodeCwd(cwd))
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, `${id}.jsonl`), "")
    },
    async turn(prompt: any[]) {
      const call: LanguageModelV3CallOptions = {
        prompt,
        headers: { "x-session-affinity": "ses_restart" },
        tools: [{ type: "function", name: "read", inputSchema: { type: "object", properties: {} } }],
        abortSignal: AbortSignal.timeout(30_000),
      } as any
      const response = await model.doStream(call)
      const parts: LanguageModelV3StreamPart[] = []
      for await (const part of response.stream) parts.push(part)
      return parts
    },
    /** What a new opencode process knows: nothing in memory, no child. */
    async restart() {
      await deleteActiveProcessAndWait(key)
      _forgetClaudeSessionIdInMemory(key)
      _setResumeStorePath(join(cwd, "state", "claude-sessions.json"))
    },
    async warm() {
      for (let attempt = 1; attempt <= 4; attempt++) {
        if (await detectCliVersion(cliPath)) return
      }
      throw new Error("the fake CLI never answered --version")
    },
    async cleanup() {
      await deleteActiveProcessAndWait(key)
      deleteClaudeSessionId(key)
      _setResumeStorePath(null)
      rmSync(cwd, { recursive: true, force: true })
    },
  }
}

test("after a restart the conversation resumes its claude session instead of replaying", {
  timeout: 60_000,
}, async () => {
  const fake = createResumeCli({})
  try {
    await fake.warm()
    await fake.turn([...BEFORE])
    assert.equal(getClaudeSessionId(fake.key), "claude-before-restart")
    fake.writeTranscript("claude-before-restart")

    await fake.restart()
    assert.equal(getClaudeSessionId(fake.key), undefined)
    await fake.turn([...AFTER])

    const spawns = fake.events().filter((event) => event.type === "spawn")
    assert.equal(spawns.length, 2)
    const args: string[] = spawns[1].args
    const at = args.indexOf("--resume")
    assert.deepEqual(args.slice(at, at + 2), ["--resume", "claude-before-restart"])

    const sent = JSON.stringify(fake.events().filter((event) => event.type === "input").at(-1).envelope)
    assert.ok(!sent.includes("conversation_history"), sent.slice(0, 400))
    assert.ok(sent.includes("Shorter, please."))
  } finally {
    await fake.cleanup()
  }
})

test("a conversation dcp renumbered across the restart resumes too (h #g258)", { timeout: 60_000 }, async () => {
  const fake = createResumeCli({})
  try {
    await fake.warm()
    await fake.turn([...DCP_BEFORE])
    fake.writeTranscript("claude-before-restart")

    await fake.restart()
    await fake.turn([...DCP_AFTER])

    const spawns = fake.events().filter((event) => event.type === "spawn")
    assert.equal(spawns.length, 2)
    const args: string[] = spawns[1].args
    const at = args.indexOf("--resume")
    assert.deepEqual(args.slice(at, at + 2), ["--resume", "claude-before-restart"])
    const sent = JSON.stringify(fake.events().filter((event) => event.type === "input").at(-1).envelope)
    assert.ok(!sent.includes("conversation_history"), "the thread is not replayed as text")
  } finally {
    await fake.cleanup()
  }
})

test("without the transcript on disk the restart replays as before", { timeout: 60_000 }, async () => {
  const fake = createResumeCli({})
  try {
    await fake.warm()
    await fake.turn([...BEFORE])
    await fake.restart()
    await fake.turn([...AFTER])
    const spawns = fake.events().filter((event) => event.type === "spawn")
    assert.ok(!spawns[1].args.includes("--resume"))
    const sent = JSON.stringify(fake.events().filter((event) => event.type === "input").at(-1).envelope)
    assert.ok(sent.includes("Explain the cache."), "the history is replayed")
  } finally {
    await fake.cleanup()
  }
})

test("resumeAfterRestart: false never writes the store", { timeout: 60_000 }, async () => {
  const fake = createResumeCli({ resumeAfterRestart: false })
  try {
    await fake.warm()
    await fake.turn([...BEFORE])
    assert.equal(existsSync(resumeStorePath()), false)
    fake.writeTranscript("claude-before-restart")
    await fake.restart()
    await fake.turn([...AFTER])
    const spawns = fake.events().filter((event) => event.type === "spawn")
    assert.ok(!spawns[1].args.includes("--resume"))
  } finally {
    await fake.cleanup()
  }
})
