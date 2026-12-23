/**
 * The cross-process session claim (src/session-claim.ts, h #g353): one Claude
 * Code turn per opencode session across every opencode process on a machine.
 *
 * Portable: every other process here is a fake one behind `_setProcessProbe`,
 * so liveness, a dead pid, a reused pid and an unreadable start time are all
 * decided by the test. The real-process half (a peer opencode process holding
 * the claim, then SIGKILLed) is `test/session-claim-stream.test.ts`.
 *
 * Usage: npx tsx --test test/session-claim.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"

import {
  CLAIM_PENDING_HOLD_MS,
  SESSION_ELSEWHERE_MARKER,
  _resetSessionClaimsForTests,
  _setProcessProbe,
  _setSessionClaimDir,
  abandonSessionClaim,
  attachSessionClaim,
  claimHolderAlive,
  claimSession,
  dropSessionClaim,
  formatSessionElsewhereNote,
  holdsSessionClaim,
  parsePsStart,
  registerClaimBusyCheck,
  releaseAllSessionClaimsSync,
  settleSessionClaim,
  type ProcessProbe,
} from "../src/session-claim.js"
import { getClaudeUserMessage } from "../src/message-builder.js"

const SELF_START = 1_797_000_000_000
const PEER = 424_242
const PEER_START = 1_796_000_000_000

let dir = ""
let busy = new Set<string>()
let peers = new Map<number, { alive: boolean; start?: number }>()

const probe: ProcessProbe = {
  alive(pid) {
    if (pid === process.pid) return "alive"
    return peers.get(pid)?.alive ? "alive" : "dead"
  },
  async startMs(pid) {
    if (pid === process.pid) return SELF_START
    return peers.get(pid)?.start
  },
}

registerClaimBusyCheck((sessionID) => busy.has(sessionID))

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "opencode-session-claim-"))
  _setSessionClaimDir(join(dir, "session-claims"))
  _setProcessProbe(probe)
  _resetSessionClaimsForTests()
  busy = new Set()
  peers = new Map()
})

afterEach(() => {
  releaseAllSessionClaimsSync()
  _resetSessionClaimsForTests()
  _setProcessProbe(null)
  _setSessionClaimDir(null)
  rmSync(dir, { recursive: true, force: true })
})

const lockFile = (session: string) => join(dir, "session-claims", `${session}.lock`)
const ownerFile = (session: string) => join(dir, "session-claims", `${session}.owner`)
const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"))
const writeClaim = (session: string, record: object) => {
  mkdirSync(join(dir, "session-claims"), { recursive: true })
  writeFileSync(lockFile(session), JSON.stringify(record))
}

test("a free session is claimed: one lock file naming this process, private to its owner", async () => {
  const result = await claimSession("ses_free", 1_000)
  assert.deepEqual(result, { ok: true, servedElsewhere: false })
  assert.deepEqual(readJson(lockFile("ses_free")), { pid: process.pid, start: SELF_START, at: 1_000 })
  assert.ok(holdsSessionClaim("ses_free"))
  if (process.platform !== "win32") {
    assert.equal(statSync(lockFile("ses_free")).mode & 0o777, 0o600)
    assert.equal(statSync(join(dir, "session-claims")).mode & 0o777, 0o700)
  }
  // The owner marker says who served it last.
  assert.equal(readJson(ownerFile("ses_free")).pid, process.pid)
})

test("the same process claims its own session again, any number of times", async () => {
  assert.equal((await claimSession("ses_again")).ok, true)
  assert.deepEqual(await claimSession("ses_again"), { ok: true, servedElsewhere: false })
})

test("a session another live opencode process holds is refused, and its holder named", async () => {
  peers.set(PEER, { alive: true, start: PEER_START })
  writeClaim("ses_busy", { pid: PEER, start: PEER_START, at: 5_000 })
  const result = await claimSession("ses_busy")
  assert.deepEqual(result, { ok: false, holder: { pid: PEER, start: PEER_START, at: 5_000 } })
  assert.equal(holdsSessionClaim("ses_busy"), false)
  assert.equal(readJson(lockFile("ses_busy")).pid, PEER, "the holder's claim is left alone")
})

test("a claim whose process is gone is taken over", async () => {
  writeClaim("ses_dead", { pid: PEER, start: PEER_START, at: 5_000 })
  const result = await claimSession("ses_dead", 9_000)
  assert.equal(result.ok, true)
  assert.equal(readJson(lockFile("ses_dead")).pid, process.pid)
})

test("a pid reused by a process that started later never holds the session", async () => {
  peers.set(PEER, { alive: true, start: PEER_START + 60_000 })
  writeClaim("ses_reused", { pid: PEER, start: PEER_START, at: 5_000 })
  assert.equal((await claimSession("ses_reused")).ok, true)
})

test("a start time that cannot be read trusts the live pid", async () => {
  peers.set(PEER, { alive: true })
  writeClaim("ses_unknown", { pid: PEER, start: PEER_START, at: 5_000 })
  assert.equal((await claimSession("ses_unknown")).ok, false)
  assert.equal(await claimHolderAlive({ pid: PEER, at: 1 }), true, "a claim with no start of its own too")
})

test("this pid with another start time is an earlier process that had the same pid", async () => {
  writeClaim("ses_old_me", { pid: process.pid, start: SELF_START - 3_600_000, at: 5_000 })
  const result = await claimSession("ses_old_me", 9_000)
  assert.equal(result.ok, true)
  assert.equal(readJson(lockFile("ses_old_me")).start, SELF_START)
})

test("a half-written claim is a racing process; an old unreadable one is junk", async () => {
  writeClaim("ses_racing", {})
  writeFileSync(lockFile("ses_racing"), "{")
  const now = Date.now()
  const racing = await claimSession("ses_racing", now)
  assert.equal(racing.ok, false)
  // A minute later it is junk, and removed.
  utimesSync(lockFile("ses_racing"), (now - 120_000) / 1000, (now - 120_000) / 1000)
  assert.equal((await claimSession("ses_racing", now)).ok, true)
})

test("a stream's hold keeps the claim; its release lets it go once nothing here runs the session", async () => {
  await claimSession("ses_hold")
  const release = attachSessionClaim("ses_hold")
  settleSessionClaim("ses_hold")
  assert.ok(existsSync(lockFile("ses_hold")), "held while the stream runs")

  // A turn still in flight (a parked proxied call) keeps it past the stream.
  busy.add("ses_hold")
  release()
  assert.ok(existsSync(lockFile("ses_hold")), "kept while the turn is in flight")
  release()
  assert.ok(existsSync(lockFile("ses_hold")), "a second release changes nothing")

  busy.delete("ses_hold")
  settleSessionClaim("ses_hold")
  assert.equal(existsSync(lockFile("ses_hold")), false)
  assert.equal(holdsSessionClaim("ses_hold"), false)
  assert.ok(existsSync(ownerFile("ses_hold")), "the owner marker stays")
})

test("a prologue's hold runs out by itself, and an abandoned one goes at once", async () => {
  await claimSession("ses_pending", 10_000)
  settleSessionClaim("ses_pending", 10_000 + CLAIM_PENDING_HOLD_MS - 1)
  assert.ok(existsSync(lockFile("ses_pending")))
  settleSessionClaim("ses_pending", 10_000 + CLAIM_PENDING_HOLD_MS + 1)
  assert.equal(existsSync(lockFile("ses_pending")), false)

  await claimSession("ses_abandoned")
  abandonSessionClaim("ses_abandoned")
  assert.equal(existsSync(lockFile("ses_abandoned")), false)
})

test("a session another process served since is reported once, on the next claim", async () => {
  mkdirSync(join(dir, "session-claims"), { recursive: true })
  writeFileSync(ownerFile("ses_moved"), JSON.stringify({ pid: PEER, start: PEER_START, at: 1 }))
  assert.deepEqual(await claimSession("ses_moved"), { ok: true, servedElsewhere: true })
  // The marker names this process now; a claim it already holds says nothing new.
  assert.deepEqual(await claimSession("ses_moved"), { ok: true, servedElsewhere: false })
  abandonSessionClaim("ses_moved")
  assert.deepEqual(await claimSession("ses_moved"), { ok: true, servedElsewhere: false })
})

test("a deleted session loses its claim and its owner marker", async () => {
  await claimSession("ses_deleted")
  dropSessionClaim("ses_deleted")
  assert.equal(existsSync(lockFile("ses_deleted")), false)
  assert.equal(existsSync(ownerFile("ses_deleted")), false)
  assert.equal(holdsSessionClaim("ses_deleted"), false)
})

test("host exit removes this process's claims and leaves another process's alone", async () => {
  peers.set(PEER, { alive: true, start: PEER_START })
  writeClaim("ses_theirs", { pid: PEER, start: PEER_START, at: 1 })
  await claimSession("ses_mine")
  releaseAllSessionClaimsSync()
  assert.equal(existsSync(lockFile("ses_mine")), false)
  assert.ok(existsSync(lockFile("ses_theirs")))
})

test("no session, the default bucket and a broken claim directory all let the turn through", async () => {
  assert.deepEqual(await claimSession(""), { ok: true, servedElsewhere: false })
  assert.deepEqual(await claimSession("default"), { ok: true, servedElsewhere: false })
  assert.equal(existsSync(join(dir, "session-claims")), false, "nothing written for either")

  writeFileSync(join(dir, "not-a-dir"), "")
  _setSessionClaimDir(join(dir, "not-a-dir", "session-claims"))
  assert.deepEqual(await claimSession("ses_broken"), { ok: true, servedElsewhere: false })
})

test("a session id that is not a plain token is stored under a hash", async () => {
  await claimSession("ses/../../escape")
  const names = readdirSync(join(dir, "session-claims"))
  assert.equal(names.length, 2, names.join(","))
  assert.ok(names.every((name) => /^h-[0-9a-f]{40}\.(lock|owner)$/.test(name)), names.join(","))
  assert.equal(existsSync(join(dir, "escape.lock")), false)
})

test("ps's start time is read by hand in the C locale's shape", () => {
  const expected = new Date(2026, 11, 3, 2, 37, 0).getTime()
  assert.equal(parsePsStart("Thu Dec  3 02:37:00 2026\n"), expected)
  assert.equal(parsePsStart("Wed Dec 23 02:37:00 2026"), new Date(2026, 11, 23, 2, 37, 0).getTime())
  assert.equal(parsePsStart(""), undefined)
  assert.equal(parsePsStart("Wed Dez 23 02:37:00 2026"), undefined)
  assert.equal(parsePsStart("Wed Dec 23 02:37 2026"), undefined)
})

test("the note names the process and the time, and tells a parent not to start the work again", () => {
  const now = new Date(2026, 10, 26, 21, 52).getTime()
  const today = formatSessionElsewhereNote({ pid: PEER, at: new Date(2026, 10, 26, 21, 47).getTime() }, now)
  assert.ok(today.startsWith(SESSION_ELSEWHERE_MARKER), today)
  assert.match(today, /opencode process 424242/)
  assert.match(today, /since 21:47/)
  assert.match(today, /not started twice/)
  assert.match(today, /send the message again/)
  assert.doesNotMatch(today, /\u2014/, "no em dash")
  const earlier = formatSessionElsewhereNote({ pid: PEER, at: new Date(2026, 10, 25, 9, 5).getTime() }, now)
  assert.match(earlier, /since 2026-11-25 09:05/)
  assert.match(formatSessionElsewhereNote({ pid: 0, at: now }, now), /another opencode process/)
})

test("the note is never replayed to Claude as its own words", () => {
  const note = formatSessionElsewhereNote({ pid: PEER, at: Date.now() })
  const prompt = [
    { role: "user", content: [{ type: "text", text: "Build it." }] },
    { role: "assistant", content: [{ type: "text", text: note }] },
    { role: "user", content: [{ type: "text", text: "Again." }] },
  ] as any
  const sent = getClaudeUserMessage(prompt, true)
  assert.ok(!sent.includes(SESSION_ELSEWHERE_MARKER), sent)
})
