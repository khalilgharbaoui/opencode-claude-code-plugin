// The first reading of a Claude session that has none yet (`seedContextReading`).
// A subagent has only its first turn, so its steps that end on a proxied call
// had no previous reading to repeat and reported zeros. Pure functions, no
// fake CLI, so the Windows CI job runs this file too.

import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"

import {
  frozenContextUsage,
  recordContextReading,
  seedContextReading,
} from "../src/context-reading.js"
import { registeredContextWindow } from "../src/models.js"
import { sessionKey } from "../src/session-manager.js"

const call = (prompt: number) => ({
  input_tokens: 2,
  cache_read_input_tokens: prompt - 2 - 1_000,
  cache_creation_input_tokens: 1_000,
  output_tokens: 300,
})

const key = (name: string) =>
  sessionKey(`/tmp/context-seed-${name}`, `m::tools::ses_${name}::context=["claude-code","explore"]`)

test("a Claude session with no reading takes its first step's call as the reading", () => {
  const k = key("first")
  assert.equal(seedContextReading(k, "claude-1", call(88_040), 1_000_000), true)
  assert.deepEqual(frozenContextUsage(k, "claude-1"), {
    input_tokens: 0,
    cache_read_input_tokens: 88_040,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
  })
})

test("a later step repeats the first reading instead of its own, larger call", () => {
  const k = key("later")
  seedContextReading(k, "claude-1", call(88_040), 1_000_000)
  assert.equal(seedContextReading(k, "claude-1", call(140_000), 1_000_000), true)
  assert.equal(frozenContextUsage(k, "claude-1")?.cache_read_input_tokens, 88_040)
})

test("a reading an ended turn recorded is kept", () => {
  const k = key("kept")
  recordContextReading(k, "claude-1", call(60_000))
  assert.equal(seedContextReading(k, "claude-1", call(90_000), 1_000_000), true)
  assert.equal(frozenContextUsage(k, "claude-1")?.cache_read_input_tokens, 60_000)
})

test("a first call above half the model's window is not recorded", () => {
  const k = key("large")
  assert.equal(seedContextReading(k, "claude-1", call(100_001), 200_000), false)
  assert.equal(frozenContextUsage(k, "claude-1"), undefined)
  assert.equal(seedContextReading(k, "claude-1", call(100_000), 200_000), true)
})

test("no Claude session or no prompt tokens records nothing", () => {
  const k = key("empty")
  assert.equal(seedContextReading(k, undefined, call(88_040), 1_000_000), false)
  assert.equal(
    seedContextReading(
      k,
      "claude-1",
      { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 },
      1_000_000,
    ),
    false,
  )
  assert.equal(frozenContextUsage(k, "claude-1"), undefined)
})

test("a reading from another Claude session is not reused for a new one", () => {
  const k = key("other")
  seedContextReading(k, "claude-1", call(88_040), 1_000_000)
  assert.equal(seedContextReading(k, "claude-2", call(30_000), 1_000_000), true)
  assert.equal(frozenContextUsage(k, "claude-2")?.cache_read_input_tokens, 30_000)
  assert.equal(frozenContextUsage(k, "claude-1"), undefined)
})

test("the registered window ignores the account marker and falls back to 200,000", () => {
  assert.equal(registeredContextWindow("claude-opus-5-5"), 1_000_000)
  assert.equal(registeredContextWindow("claude-opus-5-5@max"), 1_000_000)
  assert.equal(registeredContextWindow("claude-haiku-4-5"), 200_000)
  assert.equal(registeredContextWindow("some-user-model"), 200_000)
})

test("the window follows the catalog passed in and the operator's own limit", () => {
  const catalog = {
    "claude-opus-5-5": { limit: { context: 400_000, output: 128_000 } },
  } as any
  assert.equal(registeredContextWindow("claude-opus-5-5", catalog), 400_000)
  assert.equal(registeredContextWindow("claude-opus-5-5-fast@max", catalog), 400_000)
  assert.equal(registeredContextWindow("claude-opus-5-5", undefined, { context: 200_000 }), 200_000)
  assert.equal(registeredContextWindow("claude-opus-5-5", undefined, { context: 300_000, input: 250_000 }), 250_000)
  // A limit above the catalog's window is opencode's to use, never a reason to
  // seed a larger reading than the model can hold.
  assert.equal(registeredContextWindow("claude-haiku-4-5", undefined, { context: 500_000 }), 200_000)
})
