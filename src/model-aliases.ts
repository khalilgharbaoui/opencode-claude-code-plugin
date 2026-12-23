/**
 * Model aliases: `opus`, `sonnet`, `haiku` and `fable` where a model id is
 * declared (`forceModel`, `defaultSubagentModel`, `fallbackModels`), resolved
 * to the newest registered model of that family the installed Claude Code can
 * run (h #g354).
 *
 * Why the installed CLI decides. A model the CLI has no catalog entry for
 * still runs, but on fallback limits (a 200k window for a 1M model, an
 * estimated cost, h #g170), so "newest registered" alone would move a config
 * written as `opus` onto a model the CLI only half knows the day the plugin
 * registers it. Two readings answer it, neither of them a spawn:
 *
 *   1. The model probe's stored answer for this binary (h #g279), which says
 *      per id whether the CLI knows it, CHANGELOG floors already applied
 *      (h #g295), and carries the binary's version.
 *   2. Otherwise the last `claude --version` this process read, against
 *      `MODEL_CLI_FLOORS`.
 *
 * With neither (the probe is off and no turn has run yet), the newest
 * registered model is taken and the INFO says the version was not known:
 * the model still runs, and Claude Code's own `unrecognized_model` WARN names
 * the release that fixes it.
 *
 * Pure apart from those reads and one INFO per resolution per process; never
 * throws. The account marker is the caller's business (`qualifyModelName`).
 */
import { log } from "./logger.js"
import { modelCliFloor } from "./cli-events.js"
import { activeCliCatalogEntry, effectiveModels, versionBelow } from "./cli-model-catalog.js"
import { lastDetectedCliVersion } from "./cli-version.js"

/** The aliases accepted where a model id is declared. */
export const MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const
export type ModelAlias = (typeof MODEL_ALIASES)[number]

/**
 * A plain family id: `claude-opus-5-6`, `claude-sonnet-5`. Fast twins, `[1m]`
 * ids and dated snapshots do not match, so an alias never picks one.
 */
const FAMILY_ID = /^claude-(opus|sonnet|haiku|fable)-(\d{1,2})(?:-(\d{1,2}))?$/

/** The alias `name` spells, case and surrounding space ignored, or undefined. */
export function modelAlias(name: string): ModelAlias | undefined {
  const lowered = name.trim().toLowerCase()
  return (MODEL_ALIASES as readonly string[]).includes(lowered) ? (lowered as ModelAlias) : undefined
}

/** What decided a resolution, for the INFO and the tests. */
export type AliasSource = "catalog" | "version" | "unverified"

export interface AliasEvidence {
  /** The installed CLI's version, when known. */
  cliVersion?: string
  /** Per id, whether the CLI's own catalog knows it (the model probe). */
  known?: Record<string, boolean>
}

export interface AliasResolution {
  alias: ModelAlias
  model: string
  source: AliasSource
  cliVersion?: string
}

function familyVersion(id: string, family: string): [number, number] | null {
  const match = FAMILY_ID.exec(id)
  if (!match || match[1] !== family) return null
  return [Number(match[2]), match[3] === undefined ? 0 : Number(match[3])]
}

/**
 * The newest of `ids` in the alias's family that the evidence says the CLI
 * can run, or null when the family has none. Pure, for the tests.
 *
 * Per candidate, newest first: the probe's own verdict when it has one, else
 * the CHANGELOG floor against the version, else (no evidence at all) taken.
 */
export function resolveModelAliasFrom(
  alias: ModelAlias,
  ids: readonly string[],
  evidence: AliasEvidence,
): AliasResolution | null {
  const candidates = ids
    .map((id) => ({ id, version: familyVersion(id, alias) }))
    .filter((candidate): candidate is { id: string; version: [number, number] } => candidate.version !== null)
    .sort((a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1])
  for (const { id } of candidates) {
    const verdict = cliRunsModel(id, evidence)
    if (!verdict) return { alias, model: id, source: "unverified" }
    if (verdict.runs) return { alias, model: id, source: verdict.source, cliVersion: evidence.cliVersion }
  }
  return null
}

/**
 * Whether the installed Claude Code can run `model`, the one reading the
 * aliases and the subagent dispatch form's presets share (h #g352, h #g354):
 * the model probe's own verdict when the evidence has one, else the
 * CHANGELOG floor (`MODEL_CLI_FLOORS`) against the version, where a model
 * with no floor runs on any version. Undefined when neither is known, and
 * each caller says what that means: an alias takes the newest model
 * unverified (the model still runs, and Claude Code's own
 * `unrecognized_model` WARN names the release that fixes it), a dispatch
 * preset offers its older model. Pure.
 */
export function cliRunsModel(
  model: string,
  evidence: AliasEvidence,
): { runs: boolean; source: "catalog" | "version" } | undefined {
  const verdict = evidence.known && Object.hasOwn(evidence.known, model) ? evidence.known[model] : undefined
  if (verdict !== undefined) return { runs: verdict, source: "catalog" }
  if (!evidence.cliVersion) return undefined
  const floor = modelCliFloor(model)
  return { runs: !floor || !versionBelow(evidence.cliVersion, floor), source: "version" }
}

/** The evidence this process has, without a spawn. */
export function currentAliasEvidence(): AliasEvidence {
  const entry = activeCliCatalogEntry()
  const known: Record<string, boolean> = {}
  if (entry && !entry.refused) {
    for (const [id, fact] of Object.entries(entry.models)) known[id] = fact.known
    for (const [id, fact] of Object.entries(entry.added)) known[id] = fact.known
  }
  const cliVersion = entry?.cliVersion ?? lastDetectedCliVersion()
  return {
    ...(cliVersion ? { cliVersion } : {}),
    ...(Object.keys(known).length > 0 ? { known } : {}),
  }
}

const reported = new Set<string>()

/**
 * The model `name` resolves to when it is an alias, else undefined. Logs one
 * INFO per alias, model and source per process, so a resolution that changes
 * (a probe answering, a CLI update) is said once more and a repeat is not.
 */
export function resolveModelAlias(name: string): string | undefined {
  const alias = modelAlias(name)
  if (!alias) return undefined
  const resolution = resolveModelAliasFrom(alias, Object.keys(effectiveModels()), currentAliasEvidence())
  if (!resolution) return undefined
  const key = `${alias}\x00${resolution.model}\x00${resolution.source}`
  if (!reported.has(key)) {
    reported.add(key)
    log.info("model alias resolved", {
      alias,
      model: resolution.model,
      source: resolution.source,
      cliVersion: resolution.cliVersion ?? "unknown",
    })
  }
  return resolution.model
}

/** Test-only. */
export function _resetModelAliasReports(): void {
  reported.clear()
}
