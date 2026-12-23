/**
 * The interactive transport's token counting.
 *
 * The fixtures under `test/fixtures/` are the `assistant` records of two REAL
 * Claude Code 2.1.280 sessions, captured on 2026-09-30. Ids, record types,
 * `stop_reason` and above all `usage` are verbatim; only the prose, thinking
 * and tool inputs are redacted. `interactive-turn.jsonl` is a four-tool turn
 * driven through this plugin's own interactive transport under Bun
 * (5 API calls written as 10 records); `interactive-synthetic-error.jsonl` is
 * the single `<synthetic>` record the CLI writes for "Login expired".
 *
 * The truth for the first fixture, from the CLI's own `cost-state` record of
 * that session: 653 output tokens, 42 input, 137,736 cache read, 16,696 cache
 * write. Summing per RECORD instead of per CALL reports 1,306 output, exactly
 * double.
 */
import "./isolate.js"
import assert from "node:assert/strict"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import {
  ClaudeSession,
  TurnUsageAccumulator,
  isApiCallRecord,
} from "../src/claude-session-bun.js"
import { extractTurnStats } from "../src/turn-stats.js"
import { apiCallCostUsd, defaultModels } from "../src/models.js"
import { lastCallContextUsage, toUsage } from "../src/usage.js"

const here = path.dirname(fileURLToPath(import.meta.url))
const TURN_FIXTURE = path.join(here, "fixtures", "interactive-turn.jsonl")
const SYNTHETIC_FIXTURE = path.join(
  here,
  "fixtures",
  "interactive-synthetic-error.jsonl",
)

// The session's own `cost-state` record for the captured turn.
const TRUTH = {
  apiCalls: 5,
  records: 10,
  outputTokens: 653,
  inputTokens: 42,
  cacheReadTokens: 137736,
  cacheWriteTokens: 16696,
  thinkingTokens: 280,
}
// What summing over records instead of calls reports.
const OVER_COUNTED_OUTPUT = 1306
// The newest real call, which is the conversation's context occupancy.
const LAST_CALL = { input: 8, cacheRead: 31263, cacheWrite: 167, output: 80 }

function readRecords(fixture: string): any[] {
  return fs
    .readFileSync(fixture, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

/**
 * Drive the REAL `tailTurn` over a fixture: point the session's transcript
 * path at a scratch file and stub the PTY, which is the only Bun-only part of
 * the path. The fixture lands in the file when the prompt is submitted (the
 * Enter after the paste), as the CLI writes it: a turn starts reading at the
 * transcript's end, so records already there belong to an earlier turn.
 * Everything else (the poll loop, the cursor, the terminal-stop detection and
 * the usage aggregation) runs unmodified.
 */
async function tailFixture(
  fixture: string,
): Promise<{ lines: string[]; result: any }> {
  const session = new ClaudeSession({
    cwd: here,
    pollMs: 1,
    submitMinMs: 0,
    submitConfirmMs: 50,
    stopSettleMs: 20,
    turnTimeoutMs: 5000,
  })
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-usage-"))
  const transcript = path.join(scratch, "session.jsonl")
  fs.writeFileSync(transcript, "")
  const anySession = session as any
  anySession.jsonlPath = transcript
  anySession.proc = {
    terminal: {
      write: (data: string) => {
        if (data === "\r" && fs.statSync(transcript).size === 0) {
          fs.writeFileSync(transcript, fs.readFileSync(fixture, "utf8"))
        }
      },
    },
  }
  const lines: string[] = []
  try {
    const result = await session.tailTurn("prompt", (raw) => lines.push(raw))
    return { lines, result }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// The fixture itself: one call is several records, each repeating that call's
// final usage. This is what makes a per-record sum wrong.
// ---------------------------------------------------------------------------

test("a captured turn writes one record per content block, all sharing the call's usage", () => {
  const records = readRecords(TURN_FIXTURE)
  assert.equal(records.length, TRUTH.records)

  const byId = new Map<string, any[]>()
  for (const record of records) {
    const id = record.message.id
    if (!byId.has(id)) byId.set(id, [])
    byId.get(id)!.push(record)
  }
  assert.equal(byId.size, TRUTH.apiCalls)

  for (const [id, group] of byId) {
    assert.ok(group.length > 1, `${id} should span several records`)
    const first = JSON.stringify(group[0].message.usage)
    for (const record of group) {
      assert.equal(
        JSON.stringify(record.message.usage),
        first,
        `${id} records must carry identical usage`,
      )
    }
  }

  const perRecord = records.reduce(
    (sum, record) => sum + (record.message.usage?.output_tokens ?? 0),
    0,
  )
  assert.equal(perRecord, OVER_COUNTED_OUTPUT)
})

// ---------------------------------------------------------------------------
// TurnUsageAccumulator
// ---------------------------------------------------------------------------

test("the accumulator counts each API call once and reports the turn's real output", () => {
  const usage = new TurnUsageAccumulator()
  for (const record of readRecords(TURN_FIXTURE)) usage.add(record)

  assert.equal(usage.callCount, TRUTH.apiCalls)
  const total = usage.turnTotal
  assert.equal(total.output_tokens, TRUTH.outputTokens)
  assert.notEqual(total.output_tokens, OVER_COUNTED_OUTPUT)
  assert.equal(total.input_tokens, TRUTH.inputTokens)
  assert.equal(total.cache_read_input_tokens, TRUTH.cacheReadTokens)
  assert.equal(total.cache_creation_input_tokens, TRUTH.cacheWriteTokens)
  assert.equal(total.output_tokens_details.thinking_tokens, TRUTH.thinkingTokens)
  assert.equal(
    total.cache_creation.ephemeral_1h_input_tokens,
    TRUTH.cacheWriteTokens,
  )
  assert.equal(total.cache_creation.ephemeral_5m_input_tokens, 0)
})

test("the accumulator's last call is the newest call's context, not the turn sum", () => {
  const usage = new TurnUsageAccumulator()
  for (const record of readRecords(TURN_FIXTURE)) usage.add(record)

  const last = usage.lastCall
  assert.equal(last.input_tokens, LAST_CALL.input)
  assert.equal(last.cache_read_input_tokens, LAST_CALL.cacheRead)
  assert.equal(last.cache_creation_input_tokens, LAST_CALL.cacheWrite)
  assert.equal(last.output_tokens, LAST_CALL.output)
  // The context side of a five-call turn is a fraction of the sum.
  assert.ok(last.cache_read_input_tokens < TRUTH.cacheReadTokens / 4)
})

test("the turn total carries no iterations while the last call keeps its own", () => {
  const usage = new TurnUsageAccumulator()
  for (const record of readRecords(TURN_FIXTURE)) usage.add(record)
  // A sum of calls has no single response's iteration list; `toUsage` falls
  // back to the flat counters when it is absent.
  assert.equal(usage.turnTotal.iterations, undefined)
  assert.deepEqual(usage.lastCall.iterations, [])
})

test("an all-zero <synthetic> record is not an API call", () => {
  const [synthetic] = readRecords(SYNTHETIC_FIXTURE)
  assert.equal(synthetic.message.model, "<synthetic>")
  assert.equal(synthetic.message.stop_reason, "stop_sequence")
  assert.equal(isApiCallRecord(synthetic), false)

  const usage = new TurnUsageAccumulator()
  for (const record of readRecords(TURN_FIXTURE)) usage.add(record)
  const before = JSON.stringify(usage.turnTotal)
  const lastBefore = JSON.stringify(usage.lastCall)

  usage.add(synthetic)
  assert.equal(usage.callCount, TRUTH.apiCalls)
  assert.equal(JSON.stringify(usage.turnTotal), before)
  assert.equal(JSON.stringify(usage.lastCall), lastBefore)
})

test("the accumulator ignores records that are not assistant frames", () => {
  const usage = new TurnUsageAccumulator()
  usage.add({ type: "user", message: { content: "hi" } })
  usage.add({ type: "attachment" })
  usage.add(null)
  usage.add({ type: "assistant" })
  assert.equal(usage.callCount, 0)
  assert.equal(usage.turnTotal, null)
  assert.equal(usage.lastCall, null)
})

test("two records with no message id are two calls, not one", () => {
  const usage = new TurnUsageAccumulator()
  usage.add({
    type: "assistant",
    uuid: "a",
    message: { usage: { input_tokens: 5, output_tokens: 11 } },
  })
  usage.add({
    type: "assistant",
    uuid: "b",
    message: { usage: { input_tokens: 5, output_tokens: 13 } },
  })
  assert.equal(usage.callCount, 2)
  assert.equal(usage.turnTotal.output_tokens, 24)
  assert.equal(usage.lastCall.output_tokens, 13)
})

// ---------------------------------------------------------------------------
// tailTurn, driven over the fixture with the PTY stubbed out.
// ---------------------------------------------------------------------------

test("tailTurn re-emits every record and reports the turn's real output", async () => {
  const { lines, result } = await tailFixture(TURN_FIXTURE)

  // The raw lines are the transport's whole point: the stream parser sees
  // every record, unchanged, and builds its own `lastCallUsage` from them.
  assert.equal(lines.length, TRUTH.records)
  assert.equal(result.stopReason, "end_turn")
  assert.equal(result.callCount, TRUTH.apiCalls)
  assert.equal(result.usage.output_tokens, TRUTH.outputTokens)
  assert.notEqual(result.usage.output_tokens, OVER_COUNTED_OUTPUT)
  assert.equal(result.usage.input_tokens, TRUTH.inputTokens)
  assert.equal(result.usage.cache_read_input_tokens, TRUTH.cacheReadTokens)
  assert.equal(result.lastCallUsage.cache_read_input_tokens, LAST_CALL.cacheRead)
})

test("tailTurn reports no usage for a turn whose only record is synthetic", async () => {
  const { lines, result } = await tailFixture(SYNTHETIC_FIXTURE)
  assert.equal(lines.length, 1)
  // The synthetic record still ends the turn: its stop_reason is terminal.
  assert.equal(result.stopReason, "stop_sequence")
  assert.equal(result.callCount, 0)
  assert.equal(result.usage, null)
  assert.equal(result.lastCallUsage, null)
})

// ---------------------------------------------------------------------------
// What the finish and the stats line make of it. One convention, shared with
// the headless path: `lastCallContextUsage`.
// ---------------------------------------------------------------------------

test("the finish reports the last call's context and the turn's real output", async () => {
  const { result } = await tailFixture(TURN_FIXTURE)
  // `state.lastCallUsage` is what the stream parser derives from the same
  // records the transport just re-emitted, which is the accumulator's last
  // call: both apply the same all-zero guard to the same frames.
  const usage = toUsage(lastCallContextUsage(result.lastCallUsage, result.usage))

  assert.equal(usage.inputTokens.noCache, LAST_CALL.input)
  assert.equal(usage.inputTokens.cacheRead, LAST_CALL.cacheRead)
  assert.equal(usage.inputTokens.cacheWrite, LAST_CALL.cacheWrite)
  assert.equal(
    usage.inputTokens.total,
    LAST_CALL.input + LAST_CALL.cacheRead + LAST_CALL.cacheWrite,
  )
  // Output is the turn's, not the last call's and not the per-record sum.
  assert.equal(usage.outputTokens.total, TRUTH.outputTokens)
})

test("turnStats stays on the turn totals so the line matches the bill", async () => {
  const { result } = await tailFixture(TURN_FIXTURE)
  const stats = extractTurnStats({
    type: "result",
    subtype: "success",
    usage: result.usage,
    total_cost_usd: 0.0504726,
  } as any)

  assert.ok(stats)
  assert.equal(stats!.outputTokens, TRUTH.outputTokens)
  assert.equal(stats!.inputTokens, TRUTH.inputTokens)
  assert.equal(stats!.cacheReadTokens, TRUTH.cacheReadTokens)
  assert.equal(stats!.cacheWriteTokens, TRUTH.cacheWriteTokens)
})

// ---------------------------------------------------------------------------
// The turn's cost and duration, which the TUI writes nowhere per turn
// (h #g208). The truth is the CLI's own `cost-state` for the same calls.
// ---------------------------------------------------------------------------

/** One real call (2.1.288, Haiku 4.5, a 1-hour cache write) and the CLI's
 *  own `costUSD` for it from that session's `cost-state`. */
const MEASURED_CALL = {
  model: "claude-haiku-4-5-20251001",
  usage: {
    input_tokens: 10,
    cache_creation_input_tokens: 12362,
    cache_read_input_tokens: 14745,
    output_tokens: 46,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    cache_creation: { ephemeral_1h_input_tokens: 12362, ephemeral_5m_input_tokens: 0 },
    speed: "standard",
  },
  costUsd: 0.0264385,
}

const close = (actual: number | null, expected: number) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} !== ${expected}`)

test("one call's list price matches the CLI's own cost-state", () => {
  close(apiCallCostUsd(MEASURED_CALL.model, MEASURED_CALL.usage), MEASURED_CALL.costUsd)
  // Every spelling the transcript or a model id can carry resolves the same.
  for (const model of ["claude-haiku-4-5", "claude-haiku-4-5[1m]", "claude-haiku-4-5@work"]) {
    close(apiCallCostUsd(model, MEASURED_CALL.usage), MEASURED_CALL.costUsd)
  }
})

test("a 5-minute write, a fast call and a web search are priced as published", () => {
  const usage = { input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 }
  // No split: every write is a 5-minute one, at the catalog's cache.write.
  close(apiCallCostUsd("claude-haiku-4-5", usage), 1 + 1.25)
  // The same write as a 1-hour one is twice the input price.
  close(
    apiCallCostUsd("claude-haiku-4-5", {
      ...usage,
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 },
    }),
    1 + 2,
  )
  close(apiCallCostUsd("claude-opus-5-5", { output_tokens: 1_000_000, speed: "fast" }), 40)
  close(apiCallCostUsd("claude-opus-5-5", { output_tokens: 1_000_000, speed: "standard" }), 20)
  // Fable 5.2's fast mode, and its 1-hour write at twice the fast input: the
  // CLI's own table says 32 (2.1.322).
  close(apiCallCostUsd("claude-fable-5-2", { output_tokens: 1_000_000, speed: "fast" }), 80)
  close(
    apiCallCostUsd("claude-mythos-5-2", {
      speed: "fast",
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 },
    }),
    32,
  )
  close(apiCallCostUsd("claude-haiku-4-5", { server_tool_use: { web_search_requests: 3 } }), 0.03)
})

// Claude Code 2.1.322's own `pricing_tiers` and the tier each catalog model
// names, copied verbatim out of the binary on 2026-11-10 (h #g298). Every
// registered standard model's cache read, 5-minute write and 1-hour write must
// match it; Sonnet 5.5 is the one that did not (0.2 against `cache_read: 0.1`).
const CLI_2_1_322_TIERS: Record<string, { cache_write_5m: number; cache_write_1h: number; cache_read: number }> = {
  tier_2_10: { cache_write_5m: 2.5, cache_write_1h: 4, cache_read: 0.2 },
  tier_2_10_cache_read_0_10: { cache_write_5m: 2.5, cache_write_1h: 4, cache_read: 0.1 },
  tier_3_15: { cache_write_5m: 3.75, cache_write_1h: 6, cache_read: 0.3 },
  tier_5_25: { cache_write_5m: 6.25, cache_write_1h: 10, cache_read: 0.5 },
  tier_10_50: { cache_write_5m: 12.5, cache_write_1h: 20, cache_read: 1 },
  tier_10_50_cache_read_0_25: { cache_write_5m: 12.5, cache_write_1h: 20, cache_read: 0.25 },
  tier_4_20_cache_read_0_20: { cache_write_5m: 5, cache_write_1h: 8, cache_read: 0.2 },
  tier_8_40_cache_read_0_20: { cache_write_5m: 10, cache_write_1h: 16, cache_read: 0.2 },
  haiku_45: { cache_write_5m: 1.25, cache_write_1h: 2, cache_read: 0.1 },
  haiku_55: { cache_write_5m: 0.125, cache_write_1h: 0.2, cache_read: 0.01 },
}
const CLI_2_1_322_MODEL_TIERS: Record<string, string> = {
  "claude-haiku-4-5": "haiku_45",
  "claude-haiku-5-5": "haiku_55",
  // `claude-sonnet-4-5` (`tier_3_15`) is retired and no longer registered (h #g302).
  "claude-sonnet-4-6": "tier_3_15",
  "claude-sonnet-5": "tier_2_10",
  "claude-sonnet-5-5": "tier_2_10_cache_read_0_10",
  // The 5.6 pair is from 2.1.354, measured rather than copied: on 2026-12-22
  // a `claude -p` call's own `costUSD` equalled these tiers applied to its
  // `modelUsage` counts to the last digit (Opus 5.6 0.528944, Sonnet 5.6
  // 0.266398, cache reads plus 1-hour writes).
  "claude-sonnet-5-6": "tier_2_10_cache_read_0_10",
  // `claude-opus-4-5` (`tier_5_25`) is retired and no longer registered (h #g352).
  "claude-opus-4-6": "tier_5_25",
  "claude-opus-4-7": "tier_5_25",
  "claude-opus-4-8": "tier_5_25",
  "claude-opus-5": "tier_5_25",
  "claude-opus-5-5": "tier_4_20_cache_read_0_20",
  "claude-opus-5-6": "tier_4_20_cache_read_0_20",
  "claude-fable-5": "tier_10_50",
  "claude-fable-5-1": "tier_10_50_cache_read_0_25",
  "claude-fable-5-2": "tier_8_40_cache_read_0_20",
  "claude-mythos-5": "tier_10_50",
  "claude-mythos-5-1": "tier_10_50_cache_read_0_25",
  "claude-mythos-5-2": "tier_8_40_cache_read_0_20",
}

test("every standard model's cache read and both cache writes match Claude Code's own table", () => {
  const standard = Object.keys(defaultModels).filter((id) => !id.endsWith("-fast"))
  assert.deepEqual(standard.sort(), Object.keys(CLI_2_1_322_MODEL_TIERS).sort())
  for (const [model, tierName] of Object.entries(CLI_2_1_322_MODEL_TIERS)) {
    const tier = CLI_2_1_322_TIERS[tierName]!
    // A small call each, so Haiku 5.5's long-prompt tier never engages.
    const read = apiCallCostUsd(model, { cache_read_input_tokens: 1_000 })!
    const write5m = apiCallCostUsd(model, {
      cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 0 },
    })!
    const write1h = apiCallCostUsd(model, {
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 1_000 },
    })!
    close(read * 1_000, tier.cache_read)
    close(write5m * 1_000, tier.cache_write_5m)
    close(write1h * 1_000, tier.cache_write_1h)
  }
})

// Haiku 5.5 is the one model Anthropic prices by prompt length. Claude Code
// 2.1.293 swaps the WHOLE cost table once
// `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`
// is strictly greater than 100,000; output tokens are not part of that sum,
// and a call that crosses the line prices every token at the higher table.
test("Haiku 5.5 switches to its long-prompt table exactly where the CLI does", () => {
  const base = { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }
  const long = { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }

  // Exactly at the threshold is still the base table: the CLI compares with `>`.
  close(
    apiCallCostUsd("claude-haiku-5-5", { input_tokens: 100_000, output_tokens: 1_000 }),
    (100_000 * base.input + 1_000 * base.output) / 1e6,
  )
  // One token past it, every token on the call reprices.
  close(
    apiCallCostUsd("claude-haiku-5-5", { input_tokens: 100_001, output_tokens: 1_000 }),
    (100_001 * long.input + 1_000 * long.output) / 1e6,
  )
  // The prompt side is the sum of all three counters, not `input_tokens` alone.
  close(
    apiCallCostUsd("claude-haiku-5-5", {
      input_tokens: 10,
      cache_read_input_tokens: 60_000,
      cache_creation_input_tokens: 41_000,
      output_tokens: 500,
    }),
    (10 * long.input +
      60_000 * long.cacheRead +
      41_000 * long.cacheWrite +
      500 * long.output) / 1e6,
  )
  // A huge OUTPUT never crosses it on its own.
  close(
    apiCallCostUsd("claude-haiku-5-5", { input_tokens: 10, output_tokens: 128_000 }),
    (10 * base.input + 128_000 * base.output) / 1e6,
  )
  // A 1-hour write past the line is twice the long-prompt input price.
  close(
    apiCallCostUsd("claude-haiku-5-5", {
      input_tokens: 200_000,
      cache_creation_input_tokens: 1_000_000,
      cache_creation: { ephemeral_1h_input_tokens: 1_000_000, ephemeral_5m_input_tokens: 0 },
    }),
    (200_000 * long.input) / 1e6 + long.input * 2,
  )
  // A dated or account-suffixed spelling resolves to the same tier.
  close(
    apiCallCostUsd("claude-haiku-5-5@work", { input_tokens: 100_001 }),
    (100_001 * long.input) / 1e6,
  )
  // Models without a tier are untouched by any prompt size.
  close(
    apiCallCostUsd("claude-haiku-4-5", { input_tokens: 1_000_000 }),
    1,
  )
})

test("a model the catalog cannot price gives no cost, never a guess", () => {
  assert.equal(apiCallCostUsd("claude-someday-9", MEASURED_CALL.usage), null)
  assert.equal(apiCallCostUsd(undefined, MEASURED_CALL.usage), null)
  const acc = new TurnUsageAccumulator()
  acc.add({ type: "assistant", message: { id: "a", model: MEASURED_CALL.model, usage: MEASURED_CALL.usage } })
  acc.add({ type: "assistant", message: { id: "b", model: "claude-someday-9", usage: MEASURED_CALL.usage } })
  assert.equal(acc.costUsd, null, "a partial sum would understate the bill")
})

test("tailTurn reports the turn's cost, equal to the session's cost-state", async () => {
  const { result } = await tailFixture(TURN_FIXTURE)
  // The captured 2.1.280 session's `cost-state` total for these five calls.
  close(result.costUsd, 0.0504726)
  assert.ok(result.durationMs >= 0)
  const synthetic = await tailFixture(SYNTHETIC_FIXTURE)
  assert.equal(synthetic.result.costUsd, null, "an error the CLI wrote itself cost nothing")
})

test("tailTurn takes the TUI's own turn_duration when it wrote one", async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-usage-dur-"))
  const fixture = path.join(scratch, "turn.jsonl")
  fs.writeFileSync(
    fixture,
    fs.readFileSync(TURN_FIXTURE, "utf8") +
      JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 15413 }) +
      "\n",
  )
  try {
    const { result } = await tailFixture(fixture)
    assert.equal(result.durationMs, 15413)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})
