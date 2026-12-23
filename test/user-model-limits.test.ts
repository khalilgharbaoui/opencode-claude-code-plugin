/**
 * A `limit` set under `provider.claude-code.models.<id>` for a model this
 * plugin registers (issue #206, h #g336): it beats the built-in catalog and the
 * CLI catalog's window on both majors, a partial one keeps the other fields,
 * an invalid value is dropped with one WARN, and nothing but `limit` is taken.
 *
 * Driven through `configModelsForProvider` and `planV2Providers`, then once
 * through each major's real registration path: V1's config hook from
 * `server()`, and V2's provider transform from `createV2Setup`.
 *
 * Usage: npx tsx --test test/user-model-limits.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, test } from "node:test"

process.env.OPENCODE_CLAUDE_CODE_PLUGIN_NO_CLEANUP = "1"

import { _setAccountUsageStorePathForTests } from "../src/account-usage.js"
import {
  _resetCliModelCatalogForTests,
  activateCliModelCatalog,
  binaryIdentity,
  writeCatalogEntry,
} from "../src/cli-model-catalog.js"
import { formatUserModelLimits } from "../src/doctor.js"
import plugin, { configModelsForProvider } from "../src/index.js"
import { _resetLoggerForTests, configureLogger } from "../src/logger.js"
import { defaultModels, toConfigModel } from "../src/models.js"
import type { OpenCodeProvider } from "../src/opencode-types.js"
import type { V2ModelInfo, V2ProviderInfo } from "../src/opencode-v2-types.js"
import {
  _resetUserModelLimitsForTests,
  beginUserModelLimitPass,
  readUserModelLimit,
  snapshotUserModelLimits,
  withUserModelLimit,
} from "../src/user-model-limits.js"
import { configuredModelEntries, createV2Setup, planV2Providers } from "../src/v2.js"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "user-model-limits-"))
  _resetCliModelCatalogForTests(join(dir, "state", "cli-models.json"))
  _resetUserModelLimitsForTests()
  _setAccountUsageStorePathForTests(join(dir, "account-usage.json"))
})

afterEach(() => {
  _resetCliModelCatalogForTests()
  _resetUserModelLimitsForTests()
  rmSync(dir, { recursive: true, force: true })
})

const asModels = (value: Record<string, unknown>) => value as unknown as OpenCodeProvider["models"]
const HAIKU = defaultModels["claude-haiku-5-5"]

/** Every line the logger writes while `fn` runs. */
async function captureLogs(fn: () => unknown): Promise<string[]> {
  const lines: string[] = []
  const original = console.error
  console.error = (line: unknown) => {
    lines.push(String(line))
  }
  try {
    _resetLoggerForTests()
    configureLogger({ mode: "debug", level: "debug" })
    await fn()
  } finally {
    console.error = original
    _resetLoggerForTests()
  }
  return lines
}

const limitWarnings = (lines: string[]) =>
  lines.filter((line) => /WARN/.test(line) && /ignoring a model limit/.test(line))

// ---------------------------------------------------------------------------
// The merge
// ---------------------------------------------------------------------------

test("readUserModelLimit keeps positive whole numbers and nothing else", async () => {
  assert.equal(readUserModelLimit(undefined, "m"), undefined)
  assert.equal(readUserModelLimit({ name: "no limit" }, "m"), undefined)
  assert.deepEqual(readUserModelLimit({ limit: { context: 1000, input: 900, output: 10 } }, "m"), {
    context: 1000,
    input: 900,
    output: 10,
  })
  assert.deepEqual(readUserModelLimit({ limit: { context: 1000 } }, "m"), { context: 1000 })

  const lines = await captureLogs(() => {
    for (const bad of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "100", null, 2 ** 60]) {
      assert.equal(readUserModelLimit({ limit: { context: bad } }, "bad-context"), undefined, String(bad))
    }
    assert.equal(readUserModelLimit({ limit: 5 }, "bad-shape"), undefined)
  })
  // One per model and field, however often the value is read.
  assert.equal(limitWarnings(lines).length, 2)
  assert.ok(lines.some((line) => /"model":"bad-context","field":"context"/.test(line)))
  assert.ok(lines.some((line) => /"model":"bad-shape","field":"limit"/.test(line)))
})

test("withUserModelLimit keeps the built-in fields the user left out and returns the same object when unset", () => {
  assert.equal(withUserModelLimit(HAIKU.limit, undefined, "claude-haiku-5-5"), HAIKU.limit)
  assert.equal(withUserModelLimit(HAIKU.limit, { other: { limit: { context: 5 } } }, "claude-haiku-5-5"), HAIKU.limit)
  assert.deepEqual(
    withUserModelLimit(HAIKU.limit, { "claude-haiku-5-5": { limit: { context: 123_456 } } }, "claude-haiku-5-5"),
    { context: 123_456, output: HAIKU.limit.output },
  )
  // An account's registered id finds an entry keyed by it, and the bare id wins when both exist.
  assert.deepEqual(
    withUserModelLimit(HAIKU.limit, { "claude-haiku-5-5@work": { limit: { output: 4_321 } } }, "claude-haiku-5-5", "claude-haiku-5-5@work"),
    { context: HAIKU.limit.context, output: 4_321 },
  )
  assert.deepEqual(
    withUserModelLimit(
      HAIKU.limit,
      { "claude-haiku-5-5": { limit: { output: 1 } }, "claude-haiku-5-5@work": { limit: { output: 2 } } },
      "claude-haiku-5-5",
      "claude-haiku-5-5@work",
    ).output,
    1,
  )
})

// ---------------------------------------------------------------------------
// opencode 1: configModelsForProvider
// ---------------------------------------------------------------------------

test("V1: a user limit on a built-in id wins, and only the limit is taken", () => {
  const models = configModelsForProvider(
    asModels({
      "claude-haiku-5-5": {
        name: "My Haiku",
        cost: { input: 99, output: 99 },
        limit: { context: 123_456, output: 4_321 },
      },
    }),
    "claude-code",
  )
  const haiku = models["claude-haiku-5-5"] as Record<string, any>
  assert.deepEqual(haiku.limit, { context: 123_456, output: 4_321 })
  const builtIn = toConfigModel(HAIKU) as Record<string, any>
  assert.equal(haiku.name, builtIn.name, "the (N×) name stays")
  assert.deepEqual(haiku.cost, builtIn.cost, "prices stay")
  assert.deepEqual(haiku.variants, builtIn.variants)
  // Nothing else moved.
  assert.deepEqual((models["claude-opus-5-5"] as Record<string, any>).limit, defaultModels["claude-opus-5-5"].limit)
})

test("V1: a partial limit keeps the built-in's other fields", () => {
  const models = configModelsForProvider(asModels({ "claude-sonnet-5-5": { limit: { context: 654_321 } } }), "claude-code")
  assert.deepEqual((models["claude-sonnet-5-5"] as Record<string, any>).limit, {
    context: 654_321,
    output: defaultModels["claude-sonnet-5-5"].limit.output,
  })
})

test("V1: an invalid value is dropped with one WARN and the valid ones still apply", async () => {
  let models: Record<string, Record<string, unknown>> = {}
  const lines = await captureLogs(() => {
    for (const providerID of ["claude-code-default", "claude-code-work"]) {
      models = configModelsForProvider(
        asModels({ "claude-opus-5-5": { limit: { context: -5, output: 3_333 } } }),
        providerID,
        providerID === "claude-code-work" ? "work" : undefined,
      )
    }
  })
  assert.deepEqual((models["claude-opus-5-5@work"] as Record<string, any>).limit, {
    context: defaultModels["claude-opus-5-5"].limit.context,
    output: 3_333,
  })
  assert.equal(limitWarnings(lines).length, 1, "one WARN for the model and field across both providers")
})

test("V1: a user-only id keeps its limit exactly as before", () => {
  const models = configModelsForProvider(asModels({ "my-custom-model": { limit: { context: 99_999, output: 1_111 } } }), "claude-code")
  assert.deepEqual((models["my-custom-model"] as Record<string, any>).limit, { context: 99_999, output: 1_111 })
  assert.equal(snapshotUserModelLimits().has("my-custom-model"), false, "the doctor lists registered models only")
})

test("V1: an account provider takes a seed entry keyed by the bare id", () => {
  const models = configModelsForProvider(
    asModels({ "claude-haiku-5-5": { limit: { context: 123_456 } } }),
    "claude-code-work",
    "work",
  )
  assert.equal((models["claude-haiku-5-5@work"] as Record<string, any>).limit.context, 123_456)
})

// ---------------------------------------------------------------------------
// The CLI catalog's window loses to the user
// ---------------------------------------------------------------------------

function catalogWithHaikuWindow(window: number): string {
  const cliPath = join(dir, process.platform === "win32" ? "claude.exe" : "claude")
  writeFileSync(cliPath, "#!/bin/sh\nexit 0\n")
  chmodSync(cliPath, 0o755)
  const identity = binaryIdentity(cliPath)
  assert.ok(identity)
  writeCatalogEntry({
    ...identity,
    cliVersion: "2.1.322",
    probedAt: Date.now(),
    models: { "claude-haiku-5-5": { known: true, window } },
    added: {},
  })
  activateCliModelCatalog({ cliPath })
  return cliPath
}

test("the catalog's window applies without a user limit and loses to one, on both majors", () => {
  const cliPath = catalogWithHaikuWindow(300_000)
  const user = { "claude-haiku-5-5": { limit: { context: 123_456 } } }

  const plain = configModelsForProvider({}, "claude-code")
  assert.equal((plain["claude-haiku-5-5"] as Record<string, any>).limit.context, 300_000, "the catalog applies")
  const v1 = configModelsForProvider(asModels(user), "claude-code")
  assert.deepEqual((v1["claude-haiku-5-5"] as Record<string, any>).limit, { context: 123_456, output: HAIKU.limit.output })

  const [plan] = planV2Providers({ cliPath }, [], () => user)
  const haiku = plan!.models.find((model) => model.id === "claude-haiku-5-5")!
  assert.deepEqual(haiku.limit, { context: 123_456, output: HAIKU.limit.output })
  const [plainPlan] = planV2Providers({ cliPath }, [])
  assert.equal(plainPlan!.models.find((model) => model.id === "claude-haiku-5-5")!.limit.context, 300_000)
})

// ---------------------------------------------------------------------------
// opencode 2: planV2Providers and the config shapes
// ---------------------------------------------------------------------------

test("V2: configuredModelEntries reads both config shapes, V2's entry winning", () => {
  assert.equal(configuredModelEntries({}, "claude-code"), undefined)
  const config = {
    provider: { "claude-code": { models: { a: { limit: { context: 1 } }, b: { limit: { context: 2 } } } } },
    providers: { "claude-code": { models: { b: { limit: { context: 3 } } } } },
  }
  assert.deepEqual(configuredModelEntries(config, "claude-code"), {
    a: { limit: { context: 1 } },
    b: { limit: { context: 3 } },
  })
  assert.equal(configuredModelEntries(config, "claude-code-work"), undefined)
})

test("V2: one provider takes the user's limit, prices and names unchanged", () => {
  const [plan] = planV2Providers({}, [], (providerID) =>
    providerID === "claude-code" ? { "claude-haiku-5-5": { limit: { context: 123_456, input: 100_000 } } } : undefined,
  )
  const byId = new Map(plan!.models.map((model) => [model.id, model]))
  const haiku = byId.get("claude-haiku-5-5")!
  assert.deepEqual(haiku.limit, { context: 123_456, input: 100_000, output: HAIKU.limit.output })
  assert.equal(haiku.name, HAIKU.name)
  assert.equal(haiku.cost[0]!.input, HAIKU.cost.input)
  assert.deepEqual(byId.get("claude-opus-5-5")!.limit, defaultModels["claude-opus-5-5"].limit)
})

test("V2: every account provider takes the seed's limits, unless it has its own models block", () => {
  const entries: Record<string, Record<string, unknown>> = {
    "claude-code": { "claude-haiku-5-5": { limit: { context: 123_456 } } },
    "claude-code-work": { "claude-opus-5-5@work": { limit: { context: 222_222, output: 3_333 } } },
  }
  const plans = planV2Providers({ accounts: ["work", "home"] }, [], (providerID) => entries[providerID])
  const model = (providerID: string, id: string) =>
    plans.find((plan) => plan.info.id === providerID)!.models.find((entry) => entry.id === id)!

  assert.equal(model("claude-code-default", "claude-haiku-5-5").limit.context, 123_456)
  assert.equal(model("claude-code-home", "claude-haiku-5-5@home").limit.context, 123_456)
  // The work account's own block replaces the seed's, as V1's config hook does.
  assert.equal(model("claude-code-work", "claude-haiku-5-5@work").limit.context, HAIKU.limit.context)
  assert.deepEqual(model("claude-code-work", "claude-opus-5-5@work").limit, { context: 222_222, output: 3_333 })
})

// ---------------------------------------------------------------------------
// The real registration paths
// ---------------------------------------------------------------------------

test("V1's config hook registers the user's limit for the seed and for every account provider", async () => {
  const hooks = await plugin.server({
    client: { session: { status: async () => ({ data: {} }) } },
    directory: dir,
  })

  const single: Record<string, any> = {
    provider: {
      "claude-code": {
        options: { cliModelCatalog: false },
        models: {
          "claude-haiku-5-5": { limit: { context: 123_456, output: 4_321 } },
          "my-custom-model": { limit: { context: 99_999, output: 1_111 } },
        },
      },
    },
  }
  await hooks.config!(single)
  const models = single.provider["claude-code"].models
  assert.deepEqual(models["claude-haiku-5-5"].limit, { context: 123_456, output: 4_321 })
  assert.equal(models["claude-haiku-5-5"].name, HAIKU.name)
  assert.deepEqual(models["my-custom-model"].limit, { context: 99_999, output: 1_111 })
  assert.deepEqual(snapshotUserModelLimits().get("claude-haiku-5-5"), { context: 123_456, output: 4_321 })

  const accounts: Record<string, any> = {
    provider: {
      "claude-code": {
        options: { cliModelCatalog: false, accounts: ["work"] },
        models: { "claude-sonnet-5-5": { limit: { context: 654_321, output: 7_777 } } },
      },
    },
  }
  await hooks.config!(accounts)
  assert.equal(accounts.provider["claude-code"], undefined, "the seed is expanded away")
  assert.deepEqual(accounts.provider["claude-code-default"].models["claude-sonnet-5-5"].limit, {
    context: 654_321,
    output: 7_777,
  })
  assert.deepEqual(accounts.provider["claude-code-work"].models["claude-sonnet-5-5@work"].limit, {
    context: 654_321,
    output: 7_777,
  })
  // A new pass forgets the first one's limits.
  assert.equal(snapshotUserModelLimits().has("claude-haiku-5-5"), false)
  assert.ok(snapshotUserModelLimits().has("claude-sonnet-5-5@work"))
  // The seed's bare id is not registered again on the account provider (h #g354).
  assert.equal(accounts.provider["claude-code-work"].models["claude-sonnet-5-5"], undefined)
})

test("a bare id on an account provider adds no pass-through beside its @account model (h #g354)", () => {
  const block = asModels({
    "claude-opus-5-5": { limit: { context: 222_222, output: 3_333 } },
    "my-custom-model": { limit: { context: 99_999, output: 1_111 } },
  })
  const work = configModelsForProvider(block, "claude-code-work", "work")
  assert.equal(work["claude-opus-5-5"], undefined, "measured on 1.19.4 as a $0 pass-through before")
  assert.deepEqual(work["claude-opus-5-5@work"]!.limit, { context: 222_222, output: 3_333 })
  assert.equal(work["claude-opus-5-5@work"]!.name, (defaultModels["claude-opus-5-5"] as { name: string }).name)
  assert.ok(work["my-custom-model"], "an id the plugin does not register is still the operator's own model")
  // The `@account` key itself, and a bare key on the default account, are unchanged.
  const keyed = configModelsForProvider(asModels({ "claude-opus-5-5@work": { limit: { context: 1, output: 1 } } }), "claude-code-work", "work")
  assert.equal(Object.keys(keyed).filter((id) => id.startsWith("claude-opus-5-5")).includes("claude-opus-5-5"), false)
  const plain = configModelsForProvider(block, "claude-code-default")
  assert.deepEqual(plain["claude-opus-5-5"]!.limit, { context: 222_222, output: 3_333 })
})

function fakeEditor() {
  const records = new Map<string, { provider: V2ProviderInfo; models: Map<string, V2ModelInfo> }>()
  return {
    records,
    editor: {
      list: () => [...records.values()],
      get: (id: string) => records.get(id),
      add: ({ info, models }: { info: V2ProviderInfo; models: readonly V2ModelInfo[] }) => {
        records.set(info.id, { provider: { ...info }, models: new Map(models.map((m) => [m.id, m])) })
      },
      update: (id: string, update: (provider: V2ProviderInfo) => void) => {
        const record = records.get(id)
        if (record) update(record.provider)
      },
      remove: (id: string) => {
        records.delete(id)
      },
      models: {
        set: (id: string, models: readonly V2ModelInfo[]) => {
          const record = records.get(id)
          if (record) record.models = new Map(models.map((m) => [m.id, m]))
        },
      },
    },
  }
}

function fakeContext() {
  const transforms: Array<(editor: any) => void> = []
  const registration = { dispose: async () => {} }
  const ctx = {
    app: { version: "2.5.1" },
    location: { directory: dir },
    options: {},
    provider: {
      transform: async (callback: (editor: any) => void) => {
        transforms.push(callback)
        return registration
      },
    },
    aisdk: { hook: async () => registration },
    session: { hook: async () => registration },
  }
  return { ctx: ctx as any, transforms }
}

test("V2's provider transform publishes the user's limit on every account provider", async () => {
  const setup = createV2Setup({
    createProvider: () => ({ languageModel: () => ({}) as any }),
    defaultProxyTools: [],
    loadConfig: () => ({
      provider: {
        "claude-code": {
          options: { cliModelCatalog: false, accounts: ["work"] },
          models: { "claude-haiku-5-5": { limit: { context: 123_456 } } },
        },
      },
    }),
  })
  const { ctx, transforms } = fakeContext()
  const cleanup = await setup(ctx)
  const { editor, records } = fakeEditor()
  transforms[0]!(editor)

  for (const [providerID, id] of [
    ["claude-code-default", "claude-haiku-5-5"],
    ["claude-code-work", "claude-haiku-5-5@work"],
  ] as const) {
    const haiku = records.get(providerID)!.models.get(id)!
    assert.deepEqual(haiku.limit, { context: 123_456, output: HAIKU.limit.output }, providerID)
    assert.equal(haiku.cost[0]!.input, HAIKU.cost.input)
  }
  assert.equal(records.get("claude-code-work")!.models.get("claude-opus-5-5@work")!.limit.context, 1_000_000)
  await cleanup()
})

// ---------------------------------------------------------------------------
// The doctor
// ---------------------------------------------------------------------------

test("the doctor lists the limits the last registration applied", () => {
  beginUserModelLimitPass()
  configModelsForProvider(asModels({ "claude-haiku-5-5": { limit: { context: 123_456 } } }), "claude-code")
  const lines = formatUserModelLimits(snapshotUserModelLimits())
  assert.ok(lines.includes("| `claude-haiku-5-5` | 123456 | built-in | built-in |"), lines.join("\n"))

  beginUserModelLimitPass()
  assert.equal(snapshotUserModelLimits().size, 0)
})
