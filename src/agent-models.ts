/**
 * Per-agent model resolution.
 *
 * opencode's agent config cannot express "inherit the account, choose the
 * model". A subagent that omits `model` inherits the invoking agent's WHOLE
 * model string, and one that pins `model` inherits neither half, so pinning
 * Opus also pins the account it was written with. That is the wrong trade on a
 * machine with more than one Claude account: the worker should follow whoever
 * invoked it and still run on the model the job needs.
 *
 * The account is not part of the model id this class sees. It lives in the
 * provider (`claude-code-<account>`), which selects CLAUDE_CONFIG_DIR at spawn
 * time, and in an `@<account>` marker riding on the id for non-default
 * accounts (see `parseModelId` in models.ts). So swapping the model NAME while
 * preserving that marker changes the model and nothing else, which is exactly
 * the gap in the config schema.
 *
 * Declaring it: an agent markdown file says `forceModel: <id>`, or the
 * `defaultSubagentModel` provider option covers every subagent at once.
 * Nothing needs a per-agent entry in opencode.json.
 *
 * The same file can state `reasoningEffort:`, which beats the effort opencode
 * inherited from the caller's picker (see `resolveAgentEffort`), and
 * `cacheTtl:`, which sets the prompt cache TTL of the agent's own `claude`
 * process (see `resolveAgentCacheTtl`). Model, effort and cache TTL together
 * are what a turn costs, so all three belong with the agent.
 *
 * Two deliberate silences, because this rewrites what a user's model picker
 * said it would run:
 *
 *   - With `defaultSubagentModel` unset there is NO implicit override. An
 *     existing setup upgrading the plugin behaves exactly as before, instead
 *     of quietly moving somebody's cheap subagent onto an expensive model.
 *   - Only agents this plugin discovered are eligible. opencode's built-ins
 *     (`explore`, `general`, `compaction`, ...) are never in the registry, so
 *     they are never rewritten.
 */
import type { Dirent } from "node:fs"
import { readFile, readdir, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { log } from "./logger.js"
import { isCliAddedModel } from "./cli-model-catalog.js"
import { defaultModels, retiredFastModel, retiredModel } from "./models.js"
import { resolveModelAlias } from "./model-aliases.js"

/**
 * Directory names opencode reads agent markdown from, with every folder below
 * them (`{agent,agents}/**\/*.md`), current form first.
 */
export const AGENT_DIR_NAMES = ["agents", "agent"]

/**
 * Directory names opencode reads PRIMARY agents from, the files right in them
 * only (`{mode,modes}/*.md`): it sets `mode: primary` whatever the file says.
 */
export const MODE_DIR_NAMES = ["modes", "mode"]

/** Folders opencode 2 leaves out of its agent globs, at any depth. */
const IGNORED_AGENT_FOLDERS = new Set(["node_modules", ".git", ".venv", "venv", "__pycache__"])

/** Where a walk of one agent directory stops, for links that fan out. */
const MAX_AGENT_FOLDERS = 1_000

/**
 * Prompt cache TTLs the Claude CLI accepts for the main conversation.
 *
 * Measured on 2.1.280: an unrecognised value is not an error, the CLI just
 * falls back to its automatic default, so a typo would be silent. Refusing it
 * here buys the operator a WARN naming the agent instead.
 */
const PROMPT_CACHE_TTLS = ["5m", "1h"]

/**
 * Levels the Claude CLI accepts; anything else is refused, not forwarded.
 * Exported so the subagent dispatch form refuses exactly what this does: two
 * lists of the same thing would drift the first time the CLI gains a level.
 */
export const REASONING_EFFORTS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]

export type AgentRecord = {
  mode?: string
  /** A fully-qualified `provider/model` the agent pinned for itself. */
  model?: string
  /** Model NAME this agent wants, on whatever account the caller is using. */
  forceModel?: string
  /** Thinking budget this agent wants, whatever the caller's picker says. */
  reasoningEffort?: string
  /**
   * Prompt cache TTL for this agent's own `claude` process, `5m` or `1h`.
   * See `resolveAgentCacheTtl` for why this is a main-conversation setting
   * and not the CLI's per-agent `experimental.cacheTtl`.
   */
  cacheTtl?: string
  /**
   * `--max-turns` for this agent's own `claude` process. Raw as declared (a
   * number in opencode.json, a string in frontmatter); `resolveAgentCliCaps`
   * checks it.
   */
  maxTurns?: number | string
  /**
   * `--max-budget-usd` for this agent's own `claude` process. Subagents only;
   * see `resolveAgentCliCaps` for why.
   */
  maxBudgetUsd?: number | string
  /**
   * Models to try, in order, when the one this agent would have run is
   * refused. Same account throughout; see `src/model-fallback.ts`.
   */
  fallbackModels?: string[]
  /**
   * The agent's own prompt as the operator wrote it: the markdown body, or
   * `prompt` in opencode.json. Read only by `interactiveUserInstructions`.
   */
  prompt?: string
}

let registry: Record<string, AgentRecord> = {}
let defaultSubagentModel: string | undefined
let defaultSubagentCacheTtl: string | undefined
let defaultSubagentCliCaps: AgentCliCaps = {}
let providerFallbackModels: string[] = []
/** What the registry was built from on disk, or undefined when set by hand. */
let registrySource: AgentRegistrySource | undefined
let refreshInFlight: Promise<boolean> | undefined

/**
 * Set the registry outright. Whatever it was built from on disk is forgotten,
 * so `refreshAgentRegistry` can never replace records a caller set by hand.
 */
export function setAgentRegistry(records: Record<string, AgentRecord>): void {
  registry = records
  registrySource = undefined
}

export function getAgentRegistry(): Record<string, AgentRecord> {
  return registry
}

/** `undefined` (the default) means no implicit override for any agent. */
export function setDefaultSubagentModel(model: string | undefined): void {
  defaultSubagentModel = model?.trim() || undefined
}

export function getDefaultSubagentModel(): string | undefined {
  return defaultSubagentModel
}

/**
 * The prompt cache TTL every discovered subagent falls back to. `undefined`
 * (the default) means the plugin sets nothing and the CLI keeps deciding.
 */
export function setDefaultSubagentCacheTtl(ttl: string | undefined): void {
  defaultSubagentCacheTtl = ttl?.trim() || undefined
}

export function getDefaultSubagentCacheTtl(): string | undefined {
  return defaultSubagentCacheTtl
}

/**
 * `defaultSubagentMaxTurns` / `defaultSubagentMaxBudgetUsd`, already
 * checked by the config hook. Empty (the default) passes nothing.
 */
export function setDefaultSubagentCliCaps(caps: AgentCliCaps): void {
  defaultSubagentCliCaps = {
    ...(caps.maxTurns !== undefined ? { maxTurns: caps.maxTurns } : {}),
    ...(caps.maxBudgetUsd !== undefined ? { maxBudgetUsd: caps.maxBudgetUsd } : {}),
  }
}

export function getDefaultSubagentCliCaps(): AgentCliCaps {
  return { ...defaultSubagentCliCaps }
}

/**
 * The chain every agent that declares none falls back along. Empty (the
 * default) means no chain at all, for the same reason `defaultSubagentModel`
 * is unset by default: an upgrade must not silently start running somebody's
 * turns on a model they did not pick.
 */
export function setProviderFallbackModels(models: string[] | undefined): void {
  providerFallbackModels = models ?? []
}

export function getProviderFallbackModels(): string[] {
  return providerFallbackModels
}

export function _resetAgentRegistryForTests(): void {
  registry = {}
  defaultSubagentModel = undefined
  defaultSubagentCacheTtl = undefined
  defaultSubagentCliCaps = {}
  providerFallbackModels = []
  refusedMainAgentBudgets.clear()
  registrySource = undefined
  refreshInFlight = undefined
  recheckMs = AGENT_REGISTRY_RECHECK_MS
}

/** `claude-opus-5-fast@work` -> `@work`; a default-account id has none. */
function accountMarker(modelId: string): string {
  const at = modelId.indexOf("@")
  return at === -1 ? "" : modelId.slice(at)
}

function withoutAccountMarker(modelId: string): string {
  const at = modelId.indexOf("@")
  return at === -1 ? modelId : modelId.slice(0, at)
}

/**
 * A declared model NAME, turned into an id that can be spawned on the
 * caller's account, or null when the plugin does not know that model.
 *
 * The two halves are the whole contract every declaration in this file obeys.
 * A name carrying its own `@account` would be forcing an account, which is
 * the thing these overrides exist to avoid, so the marker is taken from the
 * id the request arrived with and never from the declaration. And a name that
 * is not in the model registry is refused rather than forwarded, because the
 * alternative is spawning the CLI with a `--model` it rejects on a turn
 * someone is waiting for.
 *
 * Shared with `src/model-fallback.ts`: a fallback chain entry has exactly the
 * same two requirements as a `forceModel`, and one of them failing silently
 * in only one of the two places is how they would drift.
 *
 * A retired fast id (`claude-opus-4-8-fast`, h #g298) is accepted although it
 * is no longer registered: the spawn runs its model at standard speed with
 * one WARN, which is the honest outcome for a config written before the
 * retirement, where refusing it would silently run some other model. A
 * retired model (`claude-sonnet-4-5`, h #g302) is accepted for the same
 * reason: the spawn runs its named replacement, with one WARN that says so.
 *
 * An alias (`opus`, `sonnet`, `haiku`, `fable`, h #g354) is resolved here, to
 * the newest registered model of its family the installed Claude Code can
 * run, so every declaration that goes through this function takes one and the
 * resolved id, never the alias, reaches the session key and the spawn.
 */
export function qualifyModelName(
  wanted: string,
  referenceModelId: string,
): string | null {
  const declared = withoutAccountMarker(wanted.trim())
  const base = resolveModelAlias(declared) ?? declared
  if (!isRegisteredModelName(base) && !retiredFastModel(base) && !retiredModel(base)) return null
  return `${base}${accountMarker(referenceModelId)}`
}

/** Retired model ids already reported this process. */
const warnedRetiredModels = new Set<string>()

function formatPrice(price: { input: number; output: number }): string {
  return `$${price.input}/$${price.output}`
}

/**
 * Say, once per id per process, that a retired model runs as its replacement
 * (`RETIRED_MODELS`, h #g302), naming the replacement and both list prices,
 * because the operator picked the old model by name and is billed for the new
 * one. Every spawn asks, compaction included, since a `compactionModel` can
 * name it too; the dedup keeps it to one toast. Returns whether the id was a
 * retired one.
 */
export function reportRetiredModel(modelId: string): boolean {
  const retired = retiredModel(modelId)
  if (!retired) return false
  if (warnedRetiredModels.has(retired.model)) return true
  warnedRetiredModels.add(retired.model)
  const insteadPrice = retired.insteadPrice ? `${formatPrice(retired.insteadPrice)}, against ` : ""
  log.warn(
    `${retired.model} is retired on the Claude API on ${retired.retiredOn}, so it runs as ${retired.instead} (${insteadPrice}${formatPrice(retired.price)} per million input/output tokens). Pick ${retired.instead} or another model to stop this warning.`,
    {
      model: retired.model,
      retiredOn: retired.retiredOn,
      instead: retired.instead,
      inputUsd: retired.price.input,
      outputUsd: retired.price.output,
      ...(retired.insteadPrice
        ? { insteadInputUsd: retired.insteadPrice.input, insteadOutputUsd: retired.insteadPrice.output }
        : {}),
    },
  )
  return true
}

/** Test-only. */
export function _resetRetiredModelReports(): void {
  warnedRetiredModels.clear()
}

/**
 * Whether the plugin registers this bare model id. The one registry check, so
 * a name `forceModel` accepts and a name a per-call subagent `model` is
 * completed from (h #g255) can never disagree. The one exception is a retired
 * fast id, which `qualifyModelName` still takes and this does not: completing
 * it to this provider would only trade opencode's own error for a "model not
 * found", because opencode no longer has it.
 */
export function isRegisteredModelName(name: string): boolean {
  return name.length > 0 && (Object.hasOwn(defaultModels, name) || isCliAddedModel(name))
}

/**
 * The model a request should actually spawn with.
 *
 * Order, first match wins:
 *   1. The agent declared `forceModel`.
 *   2. The agent is a discovered subagent and `defaultSubagentModel` is set.
 *   3. Anything else: the id opencode asked for, untouched.
 *
 * An agent that pinned a full `provider/model` is out of scope entirely:
 * opencode already routed the call to that provider, and second-guessing it
 * here would silently undo a choice the user made explicitly.
 *
 * Fails closed. An id that is not in the model registry is refused and the
 * original kept, because the alternative is spawning the CLI with a `--model`
 * it will reject, on a turn someone is waiting for.
 */
export function resolveAgentModel(
  agent: string | undefined,
  modelId: string,
  overrides?: {
    records?: Record<string, AgentRecord>
    defaultSubagentModel?: string
  },
): string {
  if (!agent) return modelId

  const record = (overrides?.records ?? registry)[agent]
  if (!record) return modelId
  if (record.model?.includes("/")) return modelId

  const fallback = overrides
    ? overrides.defaultSubagentModel
    : defaultSubagentModel
  const declared = record.forceModel?.trim()
  const wanted =
    declared || (record.mode === "subagent" ? fallback : undefined)
  if (!wanted) return modelId

  const resolved = qualifyModelName(wanted, modelId)
  if (!resolved) {
    log.warn("agent model override refused: unknown model", {
      agent,
      wanted: withoutAccountMarker(wanted),
      keeping: modelId,
    })
    return modelId
  }

  if (resolved !== modelId) {
    log.debug("agent model override", { agent, from: modelId, to: resolved })
  }
  return resolved
}

/**
 * The thinking budget a request should actually spawn with.
 *
 * opencode resolves one effort for the whole session (the model picker's
 * selector, or a variant), and a subagent inherits it. That inheritance is
 * wrong in the expensive direction: a caller who picked `max` for their own
 * turn silently hands `max` to every worker it dispatches, so a mechanical
 * lane runs at the most costly setting available and burns a weekly cap that
 * the caller never spent on the work in front of them.
 *
 * An agent that states its own budget wins. Same reasoning as `forceModel`:
 * the declaration lives with the agent, so a file on disk is the whole
 * configuration and the caller's picker stays a choice about the caller.
 *
 * Unknown values are ignored rather than passed on, since the CLI refuses a
 * level it does not recognise and the turn would die at spawn.
 */
export function resolveAgentEffort(
  agent: string | undefined,
  inherited: string | undefined,
  overrides?: { records?: Record<string, AgentRecord> },
): string | undefined {
  if (!agent) return inherited

  const record = (overrides?.records ?? registry)[agent]
  const declared = record?.reasoningEffort?.trim()
  if (!declared) return inherited

  if (!REASONING_EFFORTS.includes(declared)) {
    log.warn("agent effort override refused: unknown level", {
      agent,
      wanted: declared,
      keeping: inherited,
    })
    return inherited
  }

  if (declared !== inherited) {
    log.debug("agent effort override", {
      agent,
      from: inherited,
      to: declared,
    })
  }
  return declared
}

/**
 * The prompt cache TTL a request should actually spawn with, or `undefined`
 * to leave the CLI's own default alone.
 *
 * Why this is a MAIN-conversation setting. Claude Code has a per-agent
 * `experimental.cacheTtl` in agent-definition frontmatter, and it is useless
 * here: it only applies to subagents the CLI itself runs through its `Task`
 * tool, and this plugin disallows that tool by default (`Task` is in
 * `DEFAULT_PROXY_TOOL_NAMES`) so opencode can run the subagent instead. An
 * opencode subagent arrives as its own `doStream` and its own `claude
 * --print` process, which the CLI counts as a main conversation, not a
 * subagent. Measured on 2.1.280: `CLAUDE_CODE_PROMPT_CACHE_TTL=5m` moves a
 * `-p` turn's writes to `ephemeral_5m_input_tokens`, while
 * `CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL=5m` leaves them at 1h. So the
 * main-conversation knob is the one that reaches every process this plugin
 * spawns, and the subagent knob reaches none of them.
 *
 * Why an operator wants it per agent. The CLI's automatic default is 1 hour
 * on a subscription, and a 1-hour cache write is billed above a 5-minute one.
 * A long-lived main session re-reads that cache and comes out ahead; a fan-out
 * of short subagents writes a 1-hour cache each and never reads it again,
 * which is pure cost against the same weekly limit. Declaring `cacheTtl: 5m`
 * on the workers while the main session keeps 1h is the whole point.
 *
 * Order, first match wins, mirroring `resolveAgentModel`:
 *   1. The agent declared `cacheTtl`.
 *   2. The agent is a discovered subagent and `defaultSubagentCacheTtl` is set.
 *   3. Anything else: nothing, and the CLI decides as it always did.
 *
 * Unknown values are refused rather than forwarded, for the same reason as
 * `resolveAgentEffort`: see `PROMPT_CACHE_TTLS`.
 */
export function resolveAgentCacheTtl(
  agent: string | undefined,
  overrides?: {
    records?: Record<string, AgentRecord>
    defaultSubagentCacheTtl?: string
  },
): string | undefined {
  if (!agent) return undefined

  const record = (overrides?.records ?? registry)[agent]
  if (!record) return undefined

  const fallback = overrides
    ? overrides.defaultSubagentCacheTtl
    : defaultSubagentCacheTtl
  const declared = record.cacheTtl?.trim()
  const wanted =
    declared || (record.mode === "subagent" ? fallback?.trim() : undefined)
  if (!wanted) return undefined

  if (!PROMPT_CACHE_TTLS.includes(wanted)) {
    log.warn("agent prompt cache ttl refused: unknown value", {
      agent,
      wanted,
      allowed: PROMPT_CACHE_TTLS.join(", "),
    })
    return undefined
  }

  log.debug("agent prompt cache ttl", { agent, ttl: wanted })
  return wanted
}

/** The two CLI caps an agent's own `claude` process can be started with. */
export interface AgentCliCaps {
  /** `--max-turns`: API round trips the CLI allows per user message. */
  maxTurns?: number
  /** `--max-budget-usd`: dollars the CLI allows over the process's life. */
  maxBudgetUsd?: number
}

const refusedMainAgentBudgets = new Set<string>()

/**
 * The `--max-turns` and `--max-budget-usd` an agent's spawn carries, or an
 * empty object for neither. Measured on 2.1.293 (h #g245), and the two
 * differ in exactly the way that decides who may have them:
 *
 *   - `--max-turns` counts per USER MESSAGE: a stream-json process capped at 3
 *     answered three two-call messages in a row, and a message that hit a cap
 *     of 1 ended `error_max_turns` while the same process took the next one.
 *     So it is safe on any agent, a reused main conversation included.
 *   - `--max-budget-usd` counts over the PROCESS's life: at $0.03 the second
 *     message ended `error_max_budget_usd` and the third was refused at once
 *     with no API call, and a `--resume` started from zero again. On a reused
 *     main conversation it would end every later message once spent, and it
 *     would reset whenever the process did, so it is honoured only for a
 *     discovered `mode: subagent` agent, whose dispatch gets a process of its
 *     own. A main agent declaring it is refused with one WARN per agent;
 *     `maxBudgetUsd` in the provider options is the conversation-wide cap.
 *
 * Order, first match wins for each cap, mirroring `resolveAgentCacheTtl`: the
 * agent's own value, then for a discovered subagent the provider default. A
 * value that is not a positive number (a whole one for turns) is refused
 * rather than forwarded, because the CLI would reject it at spawn.
 */
export function resolveAgentCliCaps(
  agent: string | undefined,
  overrides?: {
    records?: Record<string, AgentRecord>
    defaults?: AgentCliCaps
  },
): AgentCliCaps {
  if (!agent) return {}
  const record = (overrides?.records ?? registry)[agent]
  if (!record) return {}
  const defaults = overrides?.defaults ?? defaultSubagentCliCaps
  const isSubagent = record.mode === "subagent"
  const caps: AgentCliCaps = {}

  const turns = parseCap(record.maxTurns, true)
  if (record.maxTurns !== undefined && turns === undefined) {
    log.warn("agent maxTurns refused: not a positive whole number", { agent })
  }
  const maxTurns = turns ?? (isSubagent ? defaults.maxTurns : undefined)
  if (maxTurns !== undefined) caps.maxTurns = maxTurns

  const budget = parseCap(record.maxBudgetUsd, false)
  if (record.maxBudgetUsd !== undefined && budget === undefined) {
    log.warn("agent maxBudgetUsd refused: not a positive number of dollars", { agent })
  }
  if (budget !== undefined && !isSubagent) {
    if (!refusedMainAgentBudgets.has(agent)) {
      refusedMainAgentBudgets.add(agent)
      log.warn(
        "agent maxBudgetUsd ignored: the CLI counts it over a reused process's whole life, so it applies to subagents only",
        { agent },
      )
    }
  } else {
    const maxBudgetUsd = budget ?? (isSubagent ? defaults.maxBudgetUsd : undefined)
    if (maxBudgetUsd !== undefined) caps.maxBudgetUsd = maxBudgetUsd
  }
  return caps
}

function parseCap(value: number | string | undefined, integer: boolean): number | undefined {
  if (value === undefined) return undefined
  const parsed = typeof value === "string" ? (value.trim() ? Number(value) : NaN) : value
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  if (integer && !Number.isInteger(parsed)) return undefined
  return parsed
}

/**
 * Read the fields that matter out of an agent markdown file's YAML
 * frontmatter. Hand-parsed rather than pulling a YAML dependency in for four
 * scalars and one list, and deliberately top-level only: `permission:` has
 * nested keys (`bash:`, `edit:`) that must not be mistaken for agent fields.
 *
 * `fallbackModels` is the one list, and it accepts both YAML spellings,
 * because a person writing an agent file will reach for either:
 *
 *   fallbackModels: [claude-opus-5, claude-sonnet-5]
 *   fallbackModels:
 *     - claude-opus-5
 *     - claude-sonnet-5
 *
 * The block form is the reason this loop tracks a key across lines at all.
 * Its items are consumed only while they keep the `- item` shape, so the
 * next `key:` line ends the list exactly as YAML would.
 */
export function parseAgentFrontmatter(text: string): AgentRecord {
  const record: AgentRecord = {}
  if (!text.startsWith("---")) return record

  const lines = text.split(/\r?\n/)
  let listKey: "fallbackModels" | null = null
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === "---") break

    if (listKey) {
      const item = /^[ \t]*-[ \t]+(.*)$/.exec(line)
      if (item) {
        const value = item[1].trim().replace(/^["']|["']$/g, "")
        if (value) (record[listKey] ??= []).push(value)
        continue
      }
      listKey = null
    }

    const match = /^([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line)
    if (!match) continue

    const key = match[1]
    const value = match[2].trim().replace(/^["']|["']$/g, "")

    if (key === "fallbackModels") {
      if (value) record.fallbackModels = parseFallbackModelList(value)
      else listKey = "fallbackModels"
      continue
    }

    if (!value) continue
    if (key === "mode") record.mode = value
    else if (key === "model") record.model = value
    else if (key === "forceModel") record.forceModel = value
    else if (key === "reasoningEffort") record.reasoningEffort = value
    else if (key === "cacheTtl") record.cacheTtl = value
    else if (key === "maxTurns") record.maxTurns = value
    else if (key === "maxBudgetUsd") record.maxBudgetUsd = value
  }

  return record
}

/**
 * An agent file's body, which opencode uses as that agent's prompt: what
 * follows the frontmatter, trimmed, or undefined when there is none.
 */
export function agentMarkdownBody(text: string): string | undefined {
  if (!text.startsWith("---")) return text.trim() || undefined
  const lines = text.split(/\r?\n/)
  const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---")
  if (close === -1) return undefined
  return lines.slice(close + 1).join("\n").trim() || undefined
}

/**
 * A declared fallback list, from frontmatter, from opencode.json's `agent`
 * block, or from the provider options. Accepts the three shapes a person
 * actually writes: a YAML/JSON array, a comma or whitespace separated string,
 * and the inline bracket form `[a, b]`, which the line-based frontmatter
 * parser above hands over as one string.
 */
export function parseFallbackModelList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
      .filter(Boolean)
  }
  if (typeof value !== "string") return []
  return value
    .trim()
    .replace(/^\[|\]$/g, "")
    .split(/[,\s]+/)
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
}

/**
 * Unquoted YAML scalars that do not read as a string. opencode parses agent
 * frontmatter with gray-matter (js-yaml) and takes `name:` only when its value
 * is a string, so `name: 7`, `name: true` or `name: 2026-01-01` names nothing.
 */
const NON_STRING_YAML_SCALAR =
  /^(?:true|false|null|~|[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|[-+]?\.inf|\.nan|0x[0-9a-f]+|0o[0-7]+|\d{4}-\d\d-\d\d(?:[Tt ].*)?)$/i

/**
 * The `name:` an agent file's frontmatter declares, or undefined when it
 * declares none (top level only, like `parseAgentFrontmatter`).
 *
 * opencode 2.4.3 and later take it as the agent's id: its loader
 * (`config/plugin/agent.ts`) uses `name` when it is a string and the file's
 * path otherwise, so `alias-file.md` holding `name: probe-alias` is the agent
 * `probe-alias` there, and that is the name a turn arrives with (h #g332).
 * opencode 1 and opencode 2 before 2.4.3 still name it after the file.
 */
export function declaredAgentName(text: string): string | undefined {
  if (!text.startsWith("---")) return undefined
  const lines = text.split(/\r?\n/)
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === "---") return undefined
    const match = /^name:[ \t]*(.*)$/.exec(line)
    if (!match) continue
    const raw = match[1].trim()
    const quoted = /^(["']).*\1$/.test(raw)
    const value = quoted ? raw.slice(1, -1).trim() : raw
    if (!value || (!quoted && NON_STRING_YAML_SCALAR.test(value))) return undefined
    return value
  }
  return undefined
}

function isModeDirectory(directory: string): boolean {
  return MODE_DIR_NAMES.includes(path.basename(directory))
}

interface AgentFile {
  /** What opencode names the agent: the path below the directory, no `.md`. */
  name: string
  file: string
}

/**
 * The agent files under one of opencode's agent directories, named as opencode
 * names them on both majors (`agents/team/reviewer.md` is `team/reviewer`, with
 * `/` on Windows too, h #g362), or null when the directory is not there.
 *
 * A `readdir` per folder, and a `stat` for a link only. Links are followed, as
 * opencode's glob does, except one that leads back to a folder it was reached
 * through, which would never end. Never throws: a folder that cannot be read
 * is left out.
 */
async function listAgentFiles(directory: string): Promise<AgentFile[] | null> {
  const nested = !isModeDirectory(directory)
  let root: string
  try {
    root = await realpath(directory)
  } catch {
    return null
  }

  const files: AgentFile[] = []
  // `real` is this folder's real path and those of the folders above it.
  const folders: Array<{ at: string; prefix: string; real: string[] }> = [
    { at: directory, prefix: "", real: [root] },
  ]
  for (let i = 0; i < folders.length && i < MAX_AGENT_FOLDERS; i++) {
    const { at, prefix, real } = folders[i]
    let entries: Dirent[]
    try {
      entries = await readdir(at, { withFileTypes: true })
    } catch {
      if (i === 0) return null
      continue
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(at, entry.name)
      const markdown = entry.name.endsWith(".md")
      const enter = nested && !IGNORED_AGENT_FOLDERS.has(entry.name)
      let isFile = entry.isFile()
      let isFolder = entry.isDirectory()
      if (entry.isSymbolicLink() && (markdown || enter)) {
        const target = await stat(full).catch(() => null)
        isFile = target?.isFile() === true
        isFolder = target?.isDirectory() === true
      }
      if (isFile && markdown) {
        files.push({ name: `${prefix}${entry.name.slice(0, -3)}`, file: full })
      } else if (isFolder && enter) {
        const target = entry.isSymbolicLink()
          ? await realpath(full).catch(() => null)
          : path.join(real[0], entry.name)
        if (target === null || real.includes(target)) continue
        folders.push({ at: full, prefix: `${prefix}${entry.name}/`, real: [target, ...real] })
      }
    }
  }
  return files
}

/**
 * Discover agents from markdown on disk. opencode merges these into its own
 * registry, but whether they reach a plugin's config hook is not documented,
 * so they are read directly rather than assumed.
 *
 * A record is keyed by its file's name, and ALSO by the `name:` its
 * frontmatter declares when that differs (`declaredAgentName`): opencode
 * 2.4.3 and later name the agent after `name:`, the older hosts after the
 * file, and keying by both is what lets one registry answer either. A file's
 * own name is never displaced by another file's `name:`, because opencode 1
 * never reads `name:` and the file IS the agent there.
 */
export async function readAgentMarkdownRecords(
  directories: string[],
): Promise<Record<string, AgentRecord>> {
  const records: Record<string, AgentRecord> = {}
  const declaredNames: Array<{ declared: string; file: string }> = []

  for (const directory of directories) {
    const primary = isModeDirectory(directory)
    for (const { name, file } of (await listAgentFiles(directory)) ?? []) {
      if (records[name]) continue

      try {
        const text = await readFile(file, "utf8")
        records[name] = parseAgentFrontmatter(text)
        if (primary) records[name].mode = "primary"
        const prompt = agentMarkdownBody(text)
        if (prompt) records[name].prompt = prompt
        const declared = declaredAgentName(text)
        if (declared && declared !== name) declaredNames.push({ declared, file: name })
      } catch (err) {
        log.debug("failed to read agent markdown", { file, error: String(err) })
      }
    }
  }

  for (const { declared, file } of declaredNames) {
    if (!records[declared]) records[declared] = { ...records[file] }
  }

  return records
}

/**
 * Every directory opencode would read agent markdown from, the one that wins
 * first. opencode merges in the opposite order, so a later one wins there:
 * global before project, and in each the `agent` folders before the `mode`
 * ones, `agent` before `agents` and `mode` before `modes` (opencode 2 sorts
 * the paths; opencode 1 leaves the last two pairs to its glob).
 */
export function agentDirectories(
  home: string | undefined,
  projectDirectory: string | undefined,
): string[] {
  const directories: string[] = []

  const names = [...MODE_DIR_NAMES, ...AGENT_DIR_NAMES]

  if (projectDirectory) {
    for (const name of names) {
      directories.push(path.join(projectDirectory, ".opencode", name))
    }
  }
  if (home) {
    for (const name of names) {
      directories.push(path.join(home, ".config", "opencode", name))
    }
  }

  return directories
}

// ---------------------------------------------------------------------------
// Keeping the registry current with the agent files (h #g313)
// ---------------------------------------------------------------------------

/**
 * The keys this plugin reads and acts on itself, which is why a change to them
 * in an agent file applies on the next turn. `mode`, `model` and the prompt are
 * opencode's own keys: opencode reads them when it sets the plugin up, so the
 * registry keeps the values opencode is running the agent with until then.
 */
const PLUGIN_AGENT_KEYS = [
  "forceModel",
  "reasoningEffort",
  "cacheTtl",
  "maxTurns",
  "maxBudgetUsd",
  "fallbackModels",
] as const

/** Every key a merged record carries, plugin-owned or not. */
const AGENT_RECORD_KEYS = [
  "mode",
  "model",
  "forceModel",
  "reasoningEffort",
  "cacheTtl",
  "maxTurns",
  "maxBudgetUsd",
  "fallbackModels",
  "prompt",
] as const

type AgentRecordKey = (typeof AGENT_RECORD_KEYS)[number]

/**
 * How often a turn may look at the agent files. A look is a `readdir` per
 * agent folder and a `stat` per agent file, so this bounds the cost on a
 * busy process, and two seconds is shorter than an operator takes between
 * saving a file and dispatching the agent.
 */
export const AGENT_REGISTRY_RECHECK_MS = 2_000

let recheckMs = AGENT_REGISTRY_RECHECK_MS

/** Test seam: the recheck window, or the default with null. */
export function _setAgentRegistryRecheckMs(ms: number | null): void {
  recheckMs = ms ?? AGENT_REGISTRY_RECHECK_MS
}

interface AgentRegistrySource {
  directories: string[]
  /** What the config's `agent` block declared, per agent, field by field. */
  overlay: Record<string, AgentRecord>
  /** The agent files as they were read when the registry was built. */
  baseline: Record<string, AgentRecord>
  /** The agent files as they were read last, by the build or a refresh. */
  lastRead: Record<string, AgentRecord>
  /** `fingerprintAgentDirectories` of what the registry was last read from. */
  fingerprint: string
  checkedAt: number
}


function sameDeclaredValue(left: unknown, right: unknown): boolean {
  if (left === undefined || right === undefined) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.join("\u0000") === right.join("\u0000")
  }
  // A cap is a number in opencode.json and a string in frontmatter.
  return String(left) === String(right)
}

/**
 * The agent files overlaid with the config's `agent` block, which is
 * authoritative when both describe one agent.
 *
 * Except where the config only ECHOES a file: opencode 1 copies every agent
 * file's frontmatter into `config.agent` (its loader spreads `...data`, read
 * out of the 1.19.4 binary), so a value the config holds that equals what the
 * file said when the registry was built (`baseline`) came from the file and
 * follows the file when it changes. A value only opencode.json gives, or one
 * opencode.json gives differently, still wins. At build time `baseline` IS
 * `markdown`, which makes this exactly the overlay the builder always did.
 */
export function mergeAgentRecords(
  markdown: Record<string, AgentRecord>,
  overlay: Record<string, AgentRecord>,
  baseline: Record<string, AgentRecord> = markdown,
): Record<string, AgentRecord> {
  const records: Record<string, AgentRecord> = { ...markdown }
  for (const [name, declared] of Object.entries(overlay)) {
    const fromDisk = markdown[name]
    const atBuild = baseline[name]
    const merged: AgentRecord = {}
    for (const key of AGENT_RECORD_KEYS) {
      const value = declared[key]
      const echo = sameDeclaredValue(value, atBuild?.[key])
      ;(merged as Record<AgentRecordKey, unknown>)[key] =
        value !== undefined && !echo ? value : fromDisk?.[key]
    }
    records[name] = merged
  }
  return records
}

/**
 * Every agent file's name, modification time, size and inode, per directory,
 * or `-` for a directory that is not there. Cheap by construction: no file is
 * opened. Never throws.
 */
export async function fingerprintAgentDirectories(directories: string[]): Promise<string> {
  const lines: string[] = []
  for (const directory of directories) {
    const files = await listAgentFiles(directory)
    if (!files) {
      lines.push(`${directory}\u0000-`)
      continue
    }
    const stats = await Promise.all(
      files.map(async ({ file }) => {
        try {
          const info = await stat(file)
          return `${info.mtimeMs}:${info.size}:${info.ino}`
        } catch {
          return "gone"
        }
      }),
    )
    for (const [index, { name }] of files.entries()) {
      lines.push(`${directory}\u0000${name}\u0000${stats[index]}`)
    }
  }
  return lines.join("\n")
}

/**
 * Build the registry from the agent files plus the config's `agent` block,
 * and remember both so `refreshAgentRegistry` can read the files again when
 * they change. `overlay` holds only what the config declared: a field it does
 * not set is `undefined` there, and the file's value stands.
 */
export async function installAgentRegistry(input: {
  directories: string[]
  overlay: Record<string, AgentRecord>
  now?: number
}): Promise<void> {
  const fingerprint = await fingerprintAgentDirectories(input.directories)
  const markdown = await readAgentMarkdownRecords(input.directories)
  registry = mergeAgentRecords(markdown, input.overlay)
  registrySource = {
    directories: [...input.directories],
    overlay: input.overlay,
    baseline: markdown,
    lastRead: markdown,
    fingerprint,
    checkedAt: input.now ?? Date.now(),
  }
}

function describeValue(value: unknown): string | null {
  if (value === undefined) return null
  return Array.isArray(value) ? value.join(", ") : String(value)
}

/**
 * Read the agent files again when they changed since the registry was built
 * or last refreshed, at most once per `AGENT_REGISTRY_RECHECK_MS`, and say
 * what changed. Returns whether the registry changed. Never throws: a failed
 * look keeps the registry it had.
 *
 * Without this an edited agent file waited for opencode to set the plugin up
 * again (a restart on opencode 1, the next set-up on opencode 2) and nothing
 * said so: a `forceModel` changed on 2026-11-13 kept spawning the old model
 * (h #g313). Only the plugin's own keys move (`PLUGIN_AGENT_KEYS`); opencode
 * reads `mode`, `model` and the prompt itself at set-up, so those stay what
 * opencode is running the agent with. A value the config's `agent` block sets
 * still wins, and the NOTICE names the agent and key when it does.
 */
export async function refreshAgentRegistry(now: number = Date.now()): Promise<boolean> {
  const source = registrySource
  if (!source) return false
  if (refreshInFlight) return refreshInFlight
  if (now - source.checkedAt < recheckMs) return false
  source.checkedAt = now
  refreshInFlight = (async () => {
    try {
      const fingerprint = await fingerprintAgentDirectories(source.directories)
      if (fingerprint === source.fingerprint) return false
      const markdown = await readAgentMarkdownRecords(source.directories)
      // A rebuild (a fresh set-up) landed while the files were read: it is
      // newer than this look, so this look keeps out of its way.
      if (registrySource !== source) return false
      source.fingerprint = fingerprint
      return applyRefreshedRecords(source, markdown)
    } catch (err) {
      log.warn("could not re-read the agent files; keeping the agent settings already loaded", {
        error: err instanceof Error ? err.message : String(err),
      })
      return false
    } finally {
      refreshInFlight = undefined
    }
  })()
  return refreshInFlight
}

function applyRefreshedRecords(
  source: AgentRegistrySource,
  markdown: Record<string, AgentRecord>,
): boolean {
  const previous = registry
  const merged = mergeAgentRecords(markdown, source.overlay, source.baseline)
  const next: Record<string, AgentRecord> = {}
  for (const [name, record] of Object.entries(merged)) {
    const kept = previous[name]
    next[name] = kept ? { ...record, mode: kept.mode, model: kept.model, prompt: kept.prompt } : record
  }

  const changes: Array<{ agent: string; key: string; from: string | null; to: string | null }> = []
  const heldByConfig: Array<{ agent: string; key: string }> = []
  for (const name of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    for (const key of PLUGIN_AGENT_KEYS) {
      const from = describeValue(previous[name]?.[key])
      const to = describeValue(next[name]?.[key])
      if (from !== to) changes.push({ agent: name, key, from, to })
      // Said once, on the refresh that read the file's new value.
      const onDisk = describeValue(markdown[name]?.[key])
      const before = describeValue(source.lastRead[name]?.[key])
      if (onDisk !== before && onDisk !== to) heldByConfig.push({ agent: name, key })
    }
  }

  registry = next
  source.lastRead = markdown
  if (changes.length > 0) {
    log.notice("agent files changed on disk; their new settings apply from this turn", {
      changes,
    })
  }
  if (heldByConfig.length > 0) {
    log.notice(
      "an agent file changed a setting that opencode's config also sets for that agent; the config's value stays, because it wins over the file",
      { held: heldByConfig },
    )
  }
  for (const change of changes) {
    if (change.key !== "forceModel" || change.to === null) continue
    if (qualifyModelName(change.to, change.to) === null) {
      log.warn(
        "an agent file names a forceModel this install does not have; that agent keeps the model opencode asks for until the file names one it has",
        { agent: change.agent, wanted: withoutAccountMarker(change.to) },
      )
    }
  }
  return changes.length > 0
}
