/**
 * A turn served on paid extra usage, as opencode sees it (h #g342): a fake
 * `claude` replays Claude Code 2.1.346's `rate_limit_event` for such a turn
 * (`status: "rejected"` with `isUsingOverage: true`), and the assertions are on
 * the parts a real `doStream` returns, the usage store it leaves and the
 * `turnStats` footer's payer.
 *
 * The pure half (the parsers, the store's state, the payer) is in
 * `test/cli-events.test.ts`, `test/account-usage.test.ts` and
 * `test/turn-stats.test.ts`.
 *
 * Usage: npx tsx --test test/extra-usage-stream.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { after, test } from "node:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  USAGE_LIMIT_MARKER,
  _resetAccountLimitMemory,
  _resetAccountOverrides,
  isAccountKnownUnavailable,
} from "../src/account-failover.js"
import {
  EXTRA_USAGE_STATUS,
  _setAccountUsageStorePathForTests,
  extraUsageState,
  snapshotAccountUsage,
} from "../src/account-usage.js"
import { _resetRateLimitReports, _resetSystemInitReports } from "../src/cli-events.js"
import { _setAccountFundsStorePathForTests, snapshotFunds } from "../src/account-funds.js"
import { _resetExtraUsageRefreshes, _setExtraUsageDepsForTests } from "../src/extra-usage-fetch.js"
import { createClaudeCode } from "../src/index.js"
import { setOpencodeClient } from "../src/runtime-status.js"
import { killAllActiveProcesses } from "../src/session-manager.js"
import { TURN_STATS_MARKER } from "../src/turn-stats.js"

// The fake CLI is a shebang script made executable with chmod, which means
// nothing on Windows (.github/windows-skipped-tests.txt).
const POSIX_ONLY = process.platform === "win32" ? "the fake-CLI harness is POSIX-only" : false

after(() => {
  killAllActiveProcesses()
  _setAccountUsageStorePathForTests(null)
  _setAccountFundsStorePathForTests(null)
  _setExtraUsageDepsForTests(null)
  _resetExtraUsageRefreshes()
})

const HOUR_S = 60 * 60

/** What the fake CLI says on its next turn: its credential and the event, if any. */
interface TurnPlan {
  apiKeySource?: string
  event?: Record<string, unknown> | null
}

/** The event Claude Code 2.1.346 sent on 2026-12-12 for a turn served on extra usage. */
function servedOnExtraUsage() {
  return {
    status: "rejected",
    rateLimitType: "five_hour",
    utilization: 1.01,
    resetsAt: Math.floor(Date.now() / 1000) + 3 * HOUR_S,
    isUsingOverage: true,
    overageStatus: "allowed",
  }
}

/**
 * A fake `claude` that answers every stdin message, reading what to say from a
 * plan file each turn, so a test can change the credential and the event
 * between turns of one reused process.
 */
function createFakeCli() {
  const cwd = mkdtempSync(join(tmpdir(), "opencode-extra-usage-cli-"))
  const cliPath = join(cwd, "fake-claude.cjs")
  const planFile = join(cwd, "plan.json")
  writeFileSync(
    cliPath,
    `#!${process.execPath}
const fs = require("node:fs")
const readline = require("node:readline")
if (process.argv.includes("--version")) { process.stdout.write("2.1.346\\n"); process.exit(0) }
if (process.argv.includes("--help")) { process.stdout.write("Usage: claude [options]\\n"); process.exit(0) }
const session = ${JSON.stringify(`extra-usage-${Math.random().toString(36).slice(2, 10)}`)}
let turn = 0
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n")
readline.createInterface({ input: process.stdin }).on("line", () => {
  turn += 1
  const plan = JSON.parse(fs.readFileSync(${JSON.stringify(planFile)}, "utf8"))
  emit({ type: "system", subtype: "init", session_id: session, ...(plan.apiKeySource ? { apiKeySource: plan.apiKeySource } : {}) })
  if (plan.event) emit({ type: "rate_limit_event", session_id: session, rate_limit_info: plan.event })
  emit({ type: "assistant", session_id: session, message: { role: "assistant", content: [{ type: "text", text: "answer " + turn }] } })
  emit({ type: "result", subtype: "success", session_id: session, is_error: false, result: "answer " + turn, total_cost_usd: 0.01 * turn, duration_ms: 1200, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } })
})
`,
  )
  chmodSync(cliPath, 0o755)
  return {
    cliPath,
    cwd,
    plan(next: TurnPlan) {
      writeFileSync(planFile, JSON.stringify(next))
    },
  }
}

const TOOLS = [{ type: "function", name: "read", description: "Read a file", inputSchema: { type: "object", properties: {} } }]
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
const first = [user("first")]
const second = [user("first"), assistant("answer 1"), user("second")]

async function drain(response: any): Promise<any[]> {
  const parts: any[] = []
  for await (const part of response.stream) parts.push(part)
  return parts
}

function textOf(parts: any[]): string {
  return parts.filter((part) => part.type === "text-delta").map((part) => part.delta).join("")
}

function footerOf(parts: any[]): string {
  return parts
    .filter((part) => part.type === "text-delta" && String(part.delta).includes(TURN_STATS_MARKER))
    .map((part) => String(part.delta).trim())
    .join("")
}

async function withFake(
  options: Record<string, unknown>,
  run: (fake: ReturnType<typeof createFakeCli>, model: any) => Promise<void>,
) {
  _resetAccountOverrides()
  _resetAccountLimitMemory()
  _resetRateLimitReports()
  _resetSystemInitReports()
  setOpencodeClient({ tool: { list: async () => ({ data: [] }) } })
  const fake = createFakeCli()
  _setAccountUsageStorePathForTests(join(fake.cwd, "state", "account-usage.json"))
  _setAccountFundsStorePathForTests(join(fake.cwd, "state", "account-funds.json"))
  _resetExtraUsageRefreshes()
  const model = createClaudeCode({
    cliPath: fake.cliPath,
    cwd: fake.cwd,
    bridgeOpencodeMcp: false,
    proxyOpencodeMcpTools: false,
    proxyTools: [],
    ...options,
  }).languageModel(`claude-test-extra-usage-${Math.random().toString(36).slice(2, 8)}`)
  try {
    await run(fake, model)
  } finally {
    killAllActiveProcesses()
    _resetAccountOverrides()
    _resetAccountLimitMemory()
    rmSync(fake.cwd, { recursive: true, force: true })
  }
}

test("a turn served on extra usage is answered, not reported as a limit", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withFake({}, async (fake, model) => {
    fake.plan({ apiKeySource: "oauth", event: servedOnExtraUsage() })
    const parts = await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))

    assert.match(textOf(parts), /answer 1/)
    assert.doesNotMatch(textOf(parts), new RegExp(USAGE_LIMIT_MARKER.replace(/[*]/g, "\\*")))
    assert.equal(parts.find((part) => part.type === "finish")?.finishReason.unified, "stop")
    assert.equal(parts.some((part) => part.type === "error"), false)

    // Recorded as on extra usage until the window resets, never as refused.
    const reading = snapshotAccountUsage().get("default")?.get("five_hour")
    assert.equal(reading?.status, EXTRA_USAGE_STATUS)
    assert.equal(extraUsageState("default")?.window, "five_hour")
    // The automatic switch must not move work onto it, as it did not when it read as refused.
    assert.equal(isAccountKnownUnavailable("default"), true)
  })
})

test("the footer names what paid only when turnStatsPayer asks for it", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withFake({ turnStats: true }, async (fake, model) => {
    fake.plan({ apiKeySource: "oauth", event: servedOnExtraUsage() })
    const footer = footerOf(await drain(await model.doStream({ prompt: first, tools: TOOLS } as any)))
    assert.ok(footer.startsWith(TURN_STATS_MARKER), footer)
    assert.doesNotMatch(footer, /usage\)|credits\)/, "an existing turnStats footer is unchanged")
  })
})

test("the payer: extra usage, then still extra usage on a reused process's next turn", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withFake({ turnStats: true, turnStatsPayer: true }, async (fake, model) => {
    fake.plan({ apiKeySource: "oauth", event: servedOnExtraUsage() })
    const one = footerOf(await drain(await model.doStream({ prompt: first, tools: TOOLS } as any)))
    assert.match(one, /\$0\.0100 \(extra usage\)/, one)

    // The CLI reports when its view changes, so the next turn carries no
    // event; the store still has the account on extra usage.
    fake.plan({ apiKeySource: "oauth", event: null })
    const two = footerOf(await drain(await model.doStream({ prompt: second, tools: TOOLS } as any)))
    assert.match(two, /\$0\.0100 \(extra usage\)/, two)
  })
})

test("the payer: plan usage for a login with headroom, API credits for any key", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withFake({ turnStats: true, turnStatsPayer: true }, async (fake, model) => {
    fake.plan({
      apiKeySource: "oauth",
      event: { status: "allowed", rateLimitType: "five_hour", utilization: 0.2, resetsAt: Math.floor(Date.now() / 1000) + HOUR_S },
    })
    const plan = footerOf(await drain(await model.doStream({ prompt: first, tools: TOOLS } as any)))
    assert.match(plan, /\(plan usage\)/, plan)

    // A key wins over everything else the turn says.
    fake.plan({ apiKeySource: "ANTHROPIC_API_KEY", event: servedOnExtraUsage() })
    const key = footerOf(await drain(await model.doStream({ prompt: second, tools: TOOLS } as any)))
    assert.match(key, /\(API credits\)/, key)
  })
})

test("a turn whose init names no credential gets no payer", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  await withFake({ turnStats: true, turnStatsPayer: true }, async (fake, model) => {
    fake.plan({ event: null })
    const footer = footerOf(await drain(await model.doStream({ prompt: first, tools: TOOLS } as any)))
    assert.ok(footer.startsWith(TURN_STATS_MARKER), footer)
    assert.doesNotMatch(footer, /\((plan|extra) usage\)|\(API credits\)/, footer)
  })
})

/** Fake deps for the extra-usage read: a login in the "Keychain" and the measured answer. */
function fakeEndpoint() {
  const requests: string[] = []
  _setExtraUsageDepsForTests({
    platform: "darwin",
    claimSettleMs: 0,
    readKeychain: async () => JSON.stringify({ claudeAiOauth: { accessToken: "test-token", expiresAt: Date.now() + 3_600_000 } }),
    readCredentialsFile: async () => undefined,
    fetchImpl: (async (url: string) => {
      requests.push(url)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          extra_usage: { is_enabled: true, used_credits: 14729, monthly_limit: 30000, currency: "EUR", decimal_places: 2 },
        }),
      }
    }) as unknown as typeof fetch,
  })
  return requests
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

test("with showExtraUsage, a turn paid from extra usage reads the amount again, at most once a minute", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  const requests = fakeEndpoint()
  try {
    await withFake({ showExtraUsage: true }, async (fake, model) => {
      fake.plan({ apiKeySource: "oauth", event: servedOnExtraUsage() })
      await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))
      await settle()
      assert.equal(requests.length, 1)
      assert.equal(snapshotFunds().extra.get("default")?.usedMinor, 14729)

      // The next turn, still on extra usage, inside the minute: no second read.
      fake.plan({ apiKeySource: "oauth", event: null })
      await drain(await model.doStream({ prompt: second, tools: TOOLS } as any))
      await settle()
      assert.equal(requests.length, 1)
    })
  } finally {
    _setExtraUsageDepsForTests(null)
  }
})

test("without showExtraUsage, or on plan usage, no turn reads anything", { skip: POSIX_ONLY, timeout: 30_000 }, async () => {
  const requests = fakeEndpoint()
  try {
    await withFake({}, async (fake, model) => {
      fake.plan({ apiKeySource: "oauth", event: servedOnExtraUsage() })
      await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))
      await settle()
      assert.equal(requests.length, 0, "the option is off")
    })
    await withFake({ showExtraUsage: true }, async (fake, model) => {
      fake.plan({
        apiKeySource: "oauth",
        event: { status: "allowed", rateLimitType: "five_hour", utilization: 0.2, resetsAt: Math.floor(Date.now() / 1000) + HOUR_S },
      })
      await drain(await model.doStream({ prompt: first, tools: TOOLS } as any))
      await settle()
      assert.equal(requests.length, 0, "the plan paid")
    })
  } finally {
    _setExtraUsageDepsForTests(null)
  }
})
