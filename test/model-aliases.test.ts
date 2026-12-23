/**
 * Model aliases (h #g354): `opus`, `sonnet`, `haiku` and `fable` in
 * `forceModel`, `defaultSubagentModel` and `fallbackModels`, resolved to the
 * newest registered model of the family the installed Claude Code can run,
 * read off the model probe's store and `MODEL_CLI_FLOORS`, never a spawn. The
 * argv a real `doStream` hands `claude` for an alias is in
 * `test/agent-file-refresh-stream.test.ts`.
 *
 * Usage: npx tsx --test test/model-aliases.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { afterEach, beforeEach, test } from "node:test"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { qualifyModelName, resolveAgentModel } from "../src/agent-models.js"
import {
  _resetCliModelCatalogForTests,
  activateCliModelCatalog,
  binaryIdentity,
  type CliCatalogEntry,
  writeCatalogEntry,
} from "../src/cli-model-catalog.js"
import { _setLastDetectedCliVersion } from "../src/cli-version.js"
import { configureLogger, _resetLoggerForTests } from "../src/logger.js"
import {
  _resetModelAliasReports,
  cliRunsModel,
  currentAliasEvidence,
  modelAlias,
  MODEL_ALIASES,
  resolveModelAliasFrom,
} from "../src/model-aliases.js"
import { resolveFallbackChain } from "../src/model-fallback.js"
import { defaultModels } from "../src/models.js"
import { resolveDispatchCombos } from "../src/subagent-dispatch.js"

const IDS = Object.keys(defaultModels)

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "model-aliases-"))
  _resetCliModelCatalogForTests(join(dir, "state", "cli-models.json"))
  _setLastDetectedCliVersion(undefined)
  _resetModelAliasReports()
})

afterEach(() => {
  _resetCliModelCatalogForTests()
  _setLastDetectedCliVersion(undefined)
  _resetModelAliasReports()
  rmSync(dir, { recursive: true, force: true })
})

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

function fakeBinary(): string {
  const file = join(dir, process.platform === "win32" ? "claude.exe" : "claude")
  writeFileSync(file, "#!/bin/sh\nexit 0\n")
  chmodSync(file, 0o755)
  return file
}

function probed(cliPath: string, cliVersion: string, models: CliCatalogEntry["models"], added: CliCatalogEntry["added"] = {}) {
  const identity = binaryIdentity(cliPath)
  assert.ok(identity)
  writeCatalogEntry({ ...identity, cliVersion, probedAt: Date.now(), models, added })
  activateCliModelCatalog({ cliPath })
}

test("the four aliases are read case and space insensitively, and nothing else is one", () => {
  assert.deepEqual([...MODEL_ALIASES], ["opus", "sonnet", "haiku", "fable"])
  assert.equal(modelAlias(" Opus "), "opus")
  assert.equal(modelAlias("HAIKU"), "haiku")
  for (const name of ["mythos", "claude-opus-5-5", "opus-5", "", "opus@work"]) {
    assert.equal(modelAlias(name), undefined, name)
  }
})

test("by version: Opus and Sonnet 5.6 from 2.1.354, 5.5 below it; Haiku 5.5 and Fable 5.2 on a current CLI", () => {
  const at = (alias: (typeof MODEL_ALIASES)[number], cliVersion: string) =>
    resolveModelAliasFrom(alias, IDS, { cliVersion })?.model
  assert.equal(at("opus", "2.1.354"), "claude-opus-5-6")
  assert.equal(at("opus", "2.1.356"), "claude-opus-5-6")
  assert.equal(at("opus", "2.1.353"), "claude-opus-5-5")
  assert.equal(at("sonnet", "2.1.354"), "claude-sonnet-5-6")
  assert.equal(at("sonnet", "2.1.346"), "claude-sonnet-5-5")
  assert.equal(at("sonnet", "2.1.280"), "claude-sonnet-5", "below Sonnet 5.5's floor")
  assert.equal(at("haiku", "2.1.354"), "claude-haiku-5-5")
  assert.equal(at("haiku", "2.1.288"), "claude-haiku-4-5", "below Haiku 5.5's floor")
  assert.equal(at("fable", "2.1.354"), "claude-fable-5-2")
  assert.equal(at("fable", "2.1.314"), "claude-fable-5-1", "below Fable 5.2's floor")
  const resolution = resolveModelAliasFrom("opus", IDS, { cliVersion: "2.1.354" })
  assert.deepEqual(resolution, { alias: "opus", model: "claude-opus-5-6", source: "version", cliVersion: "2.1.354" })
})

test("an alias never picks a fast twin, a [1m] id or a dated snapshot, and orders 5 below 5-5", () => {
  const ids = ["claude-opus-5", "claude-opus-5-5-fast", "claude-opus-5-5[1m]", "claude-opus-6-20270101", "claude-opus-4-8"]
  assert.equal(resolveModelAliasFrom("opus", ids, { cliVersion: "2.1.400" })?.model, "claude-opus-5")
  assert.equal(
    resolveModelAliasFrom("opus", ["claude-opus-5", "claude-opus-5-5"], { cliVersion: "2.1.400" })?.model,
    "claude-opus-5-5",
  )
  assert.equal(resolveModelAliasFrom("haiku", ["claude-opus-5-5"], {}), null, "a family with no model")
})

test("the probe's verdict beats the floor both ways, and an id it never saw falls back to the floor", () => {
  // The CLI's own catalog says it does not know 5.6: skip it, whatever the version says.
  assert.equal(
    resolveModelAliasFrom("opus", IDS, { cliVersion: "2.1.360", known: { "claude-opus-5-6": false, "claude-opus-5-5": true } })
      ?.model,
    "claude-opus-5-5",
  )
  // An id the probe never saw (a store written before it was registered) is judged by its floor.
  const resolution = resolveModelAliasFrom("opus", IDS, { cliVersion: "2.1.346", known: { "claude-opus-5-5": true } })
  assert.deepEqual(resolution, { alias: "opus", model: "claude-opus-5-5", source: "catalog", cliVersion: "2.1.346" })
  // A model the CLI added that the plugin does not register is a candidate too.
  assert.equal(
    resolveModelAliasFrom("opus", [...IDS, "claude-opus-5-7"], { cliVersion: "2.1.360", known: { "claude-opus-5-7": true } })
      ?.model,
    "claude-opus-5-7",
  )
})

test("cliRunsModel reads the probe first, then the floor, and says nothing with neither", () => {
  assert.deepEqual(cliRunsModel("claude-opus-5-6", { cliVersion: "2.1.360", known: { "claude-opus-5-6": false } }), {
    runs: false,
    source: "catalog",
  })
  assert.deepEqual(cliRunsModel("claude-opus-5-6", { cliVersion: "2.1.353" }), { runs: false, source: "version" })
  assert.deepEqual(cliRunsModel("claude-opus-5-6", { cliVersion: "2.1.354" }), { runs: true, source: "version" })
  assert.deepEqual(cliRunsModel("claude-haiku-4-5", { cliVersion: "2.0.0" }), { runs: true, source: "version" }, "no floor")
  assert.equal(cliRunsModel("claude-opus-5-6", {}), undefined)
})

test("an alias and the dispatch form's preset name the same model on every known version (h #g352, h #g354)", () => {
  for (const raw of ["2.1.346", "2.1.353", "2.1.354", "2.1.356"]) {
    const [major, minor, patch] = raw.split(".").map(Number) as [number, number, number]
    const combos = resolveDispatchCombos({ major, minor, patch, raw })
    for (const alias of ["opus", "sonnet"] as const) {
      const preset = combos.find((combo) => combo.model.startsWith(`claude-${alias}-`))
      assert.equal(resolveModelAliasFrom(alias, IDS, { cliVersion: raw })?.model, preset?.model, `${alias} on ${raw}`)
    }
  }
})

test("with no version and no probe the newest registered model is taken, marked unverified", () => {
  assert.deepEqual(resolveModelAliasFrom("opus", IDS, {}), { alias: "opus", model: "claude-opus-5-6", source: "unverified" })
})

test("the evidence comes from the stored probe of this binary, else the last --version, never a spawn", () => {
  assert.deepEqual(currentAliasEvidence(), {})
  _setLastDetectedCliVersion("2.1.346")
  assert.deepEqual(currentAliasEvidence(), { cliVersion: "2.1.346" })

  const cliPath = fakeBinary()
  probed(cliPath, "2.1.356", { "claude-opus-5-6": { known: true }, "claude-opus-5-5": { known: true } })
  assert.deepEqual(currentAliasEvidence(), {
    cliVersion: "2.1.356",
    known: { "claude-opus-5-6": true, "claude-opus-5-5": true },
  })
})

test("qualifyModelName resolves an alias, keeps the caller's account marker and never the alias's own", () => {
  _setLastDetectedCliVersion("2.1.354")
  assert.equal(qualifyModelName("opus", "claude-haiku-4-5"), "claude-opus-5-6")
  assert.equal(qualifyModelName("opus", "claude-haiku-4-5@work"), "claude-opus-5-6@work")
  assert.equal(qualifyModelName("sonnet@other", "claude-haiku-4-5@work"), "claude-sonnet-5-6@work")
  assert.equal(qualifyModelName(" Haiku ", "claude-opus-5-5"), "claude-haiku-5-5")
  assert.equal(qualifyModelName("fable", "claude-opus-5-5@work"), "claude-fable-5-2@work")
  assert.equal(qualifyModelName("mythos", "claude-opus-5-5"), null, "not an alias, not a model")
  _setLastDetectedCliVersion("2.1.346")
  assert.equal(qualifyModelName("opus", "claude-haiku-4-5@work"), "claude-opus-5-5@work", "below Opus 5.6's floor")
})

test("forceModel, defaultSubagentModel and fallbackModels take an alias, and the resolved id is what spawns", () => {
  _setLastDetectedCliVersion("2.1.354")
  const records = {
    designer: { mode: "subagent", forceModel: "fable" },
    worker: { mode: "subagent" },
    lead: { mode: "primary", forceModel: "opus", fallbackModels: ["sonnet", "haiku", "opus"] },
  }
  assert.equal(resolveAgentModel("designer", "claude-opus-5-5@work", { records }), "claude-fable-5-2@work")
  assert.equal(
    resolveAgentModel("worker", "claude-opus-5-5@work", { records, defaultSubagentModel: "haiku" }),
    "claude-haiku-5-5@work",
  )
  const effective = resolveAgentModel("lead", "claude-haiku-4-5@work", { records })
  assert.equal(effective, "claude-opus-5-6@work")
  // The alias of the model that is running never enters its own chain.
  assert.deepEqual(resolveFallbackChain("lead", effective, { records }), [
    "claude-sonnet-5-6@work",
    "claude-haiku-5-5@work",
  ])
  assert.deepEqual(
    resolveFallbackChain(undefined, "claude-opus-5-6", { providerFallbackModels: ["sonnet", "fable"] }),
    ["claude-sonnet-5-6", "claude-fable-5-2"],
  )
})

test("one INFO per alias and model per process, naming what decided it, and again when that changes", async () => {
  _setLastDetectedCliVersion("2.1.346")
  const lines = await captureLogs(() => {
    qualifyModelName("opus", "claude-haiku-4-5")
    qualifyModelName("opus", "claude-haiku-4-5@work")
    _setLastDetectedCliVersion("2.1.356")
    qualifyModelName("opus", "claude-haiku-4-5")
  })
  const infos = lines.filter((line) => /model alias resolved/.test(line))
  assert.equal(infos.length, 2, infos.join("\n"))
  assert.match(infos[0]!, /"alias":"opus","model":"claude-opus-5-5","source":"version","cliVersion":"2\.1\.346"/)
  assert.match(infos[1]!, /"model":"claude-opus-5-6"/)
  assert.ok(infos.every((line) => /INFO/.test(line)))
})

test("with no evidence the INFO says the version was unknown", async () => {
  const lines = await captureLogs(() => qualifyModelName("sonnet", "claude-haiku-4-5"))
  const info = lines.find((line) => /model alias resolved/.test(line))
  assert.match(info!, /"source":"unverified","cliVersion":"unknown"/)
})
