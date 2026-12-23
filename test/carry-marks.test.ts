/**
 * The mark a carried transcript leaves (`src/carry-marks.ts`, h #g358): its
 * round trip, one file per transcript that holds a time and nothing else, the
 * same mark through any spelling of the directory, unusable values, an old
 * mark swept away, and a state directory that cannot be written.
 *
 * What the ledger does with one is in `test/api-credit-ledger.test.ts`, and
 * which copies get one in `test/account-transcript.test.ts`.
 *
 * Usage: npx tsx --test test/carry-marks.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, beforeEach, test } from "node:test"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  CARRY_MARK_MAX_AGE_MS,
  _resetCarryMarkSweepForTests,
  carryMarksDir,
  readCarryMark,
  recordCarryMark,
} from "../src/carry-marks.js"

const DIR = mkdtempSync(join(tmpdir(), "opencode-carry-marks-"))
const isolated = process.env.XDG_STATE_HOME
let counter = 0

beforeEach(() => {
  counter += 1
  process.env.XDG_STATE_HOME = join(DIR, `state-${counter}`)
  _resetCarryMarkSweepForTests()
})

after(() => {
  process.env.XDG_STATE_HOME = isolated
  rmSync(DIR, { recursive: true, force: true })
})

test("a mark is read back for its own file, the newest one wins, and any other file has none", async () => {
  const file = join(DIR, "session.jsonl")
  assert.equal(await readCarryMark(file), undefined)
  assert.equal(await recordCarryMark(file, 1000), true)
  assert.equal(await recordCarryMark(file, 2000), true)
  assert.equal(await readCarryMark(file), 2000)
  assert.equal(await readCarryMark(join(DIR, "other.jsonl")), undefined)
})

test("what is kept is a time under a hashed name: no path, no session id", async () => {
  await recordCarryMark(join(DIR, "11111111-2222-3333-4444-555555555555.jsonl"), 1234)
  const names = readdirSync(carryMarksDir())
  assert.equal(names.length, 1)
  assert.match(names[0], /^[0-9a-f]{64}\.json$/)
  assert.equal(readFileSync(join(carryMarksDir(), names[0]), "utf8"), '{"until":1234}')
  if (process.platform !== "win32") {
    assert.equal(statSync(join(carryMarksDir(), names[0])).mode & 0o777, 0o600)
    assert.equal(statSync(carryMarksDir()).mode & 0o777, 0o700)
  }
})

test("a config dir reached through a link has the same marks", { skip: process.platform === "win32" }, async () => {
  const real = join(DIR, "real")
  mkdirSync(real)
  symlinkSync(real, join(DIR, "link"))
  await recordCarryMark(join(DIR, "link", "session.jsonl"), 42)
  assert.equal(await readCarryMark(join(real, "session.jsonl")), 42)
})

test("an unusable time is refused, and a broken mark reads as none", async () => {
  const file = join(DIR, "session.jsonl")
  for (const until of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) assert.equal(await recordCarryMark(file, until), false)
  await recordCarryMark(file, 5)
  const mark = join(carryMarksDir(), readdirSync(carryMarksDir())[0])
  for (const broken of ["", "{", "null", "[]", '{"until":"5"}', '{"until":-5}']) {
    writeFileSync(mark, broken)
    assert.equal(await readCarryMark(file), undefined, broken)
  }
})

test("a mark past its use goes on a process's first carry, a younger one stays", async () => {
  const [old, young] = [join(DIR, "old.jsonl"), join(DIR, "young.jsonl")]
  await recordCarryMark(old, 1)
  const past = (Date.now() - CARRY_MARK_MAX_AGE_MS - 60_000) / 1000
  utimesSync(join(carryMarksDir(), readdirSync(carryMarksDir())[0]), past, past)
  await recordCarryMark(young, 2)
  assert.equal(await readCarryMark(old), 1, "one sweep per process")
  _resetCarryMarkSweepForTests()
  await recordCarryMark(join(DIR, "next.jsonl"), 3)
  assert.equal(await readCarryMark(old), undefined)
  assert.equal(await readCarryMark(young), 2)
})

test("a state directory that cannot be written is a false, never a throw", async () => {
  const blocked = join(DIR, "a-file")
  writeFileSync(blocked, "")
  process.env.XDG_STATE_HOME = blocked
  assert.equal(await recordCarryMark(join(DIR, "session.jsonl"), 1), false)
  assert.equal(await readCarryMark(join(DIR, "session.jsonl")), undefined)
})
