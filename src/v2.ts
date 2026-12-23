import type { LanguageModelV3 } from "@ai-sdk/provider"
import { randomUUID } from "node:crypto"
import {
  BASE_PROVIDER_ID,
  accountDisplayName,
  accountModelSuffix,
  accountProviderId,
  ensureAccountRuntime,
  resolveAccounts,
} from "./accounts.js"
import { readAccountTier, registerSidebarAccounts } from "./account-tier.js"
import { configureApiCreditLedger } from "./api-credit-ledger.js"
import { ensureExtraUsageWatch, resolveShowExtraUsage } from "./extra-usage-fetch.js"
import { configureQuotaSource, resolvePublishToOpencodeQuota } from "./quota-source.js"
import { log, setToastNotifier, type LogSinkEntry } from "./logger.js"
import {
  activateCliModelCatalog,
  effectiveModels,
  refreshCliModelCatalog,
} from "./cli-model-catalog.js"
import type { OpenCodeModel } from "./opencode-types.js"
import { beginUserModelLimitPass, withUserModelLimit } from "./user-model-limits.js"
import {
  BTW_COMMAND_DESCRIPTION,
  askBtwThenRelease,
  type BtwSdkClient,
  type BtwWaitOptions,
} from "./btw-command.js"
import { DOCTOR_COMMAND, DOCTOR_COMMAND_DESCRIPTION } from "./doctor.js"
import { TERMINAL_COMMAND, TERMINAL_COMMAND_DESCRIPTION } from "./terminal-sessions.js"
import { claudeMenuFor, logClaudeMenu, refreshClaudeCommands } from "./claude-command-probe.js"
import { opencodeCommandNames } from "./claude-commands.js"
import type {
  V2Cleanup,
  V2CommandInvocation,
  V2Context,
  V2Delivery,
  V2Event,
  V2ModelInfo,
  V2ProviderInfo,
  V2Registration,
  V2RequestKind,
  V2RpcRegistration,
} from "./opencode-v2-types.js"
import {
  NOTICE_EVENT,
  NOTICE_RPC_DEFINITION,
  pluginNotice,
  type PluginNotice,
  type PluginNoticeLevel,
} from "./plugin-notice.js"
import {
  busySessionsFromEvents,
  isUsableDirectory,
  noteSessionRunEvent,
  openSessionRunEventFeed,
  setOpencodeClient,
  setOpencodeProjectDirectory,
} from "./runtime-status.js"
import { createV1ClientShim, type V2ClientContext } from "./v2-client.js"
import {
  deleteActiveProcessesForSession,
  ensureProcessExitCleanup,
  holdsNoClaudeState,
  noWorkInFlightHere,
  releaseClaudeSessionsAfterCompaction,
  releaseIdleForHandover,
  releaseParkedProxyCallsForSession,
  sessionHeldHere,
} from "./session-manager.js"
import {
  defineOwnRelayMember,
  leaveSessionEventRelay,
  openRelayFollower,
  relayMemberHasServed,
  relaySessionEvent,
} from "./session-event-relay.js"
import {
  isActivePluginCopy,
  registerPluginCopy,
  routeTurn,
  unregisterPluginCopy,
  type PluginCopy,
  type PluginCopyTurn,
} from "./plugin-copies.js"
import { resolveSessionAffinity } from "./call-options.js"
import { flattenCliToolParts } from "./portable-history.js"
import { OPENCODE_REQUEST_KIND_HEADER } from "./session-generate.js"
import { staleBuildWatch } from "./stale-build.js"
import { readBundledSkillInfos } from "./skill-bridge.js"
import { logStartupDiagnostics } from "./startup-diagnostics.js"
import type { ClaudeCodeProviderSettings } from "./types.js"
import {
  applyConnectEntries,
  followConnectEvents,
  refreshConnection,
  type ConnectTarget,
  type ConnectWiring,
} from "./v2-connect.js"

/**
 * opencode 2.x entrypoint. V1 calls the default export's `server()`, V2 calls
 * its `setup(ctx)`; the two never run in the same process, and nothing here
 * translates one API into the other.
 *
 * The provider is split across two V2 surfaces where V1 had one hook:
 * `provider.transform` publishes the metadata (providers and models) and the
 * `aisdk` `sdk` hook hands opencode the object that builds the language model.
 * opencode never imports `package` itself: `AISDK.language` only checks that it
 * carries the `aisdk:` prefix and then asks the `sdk` hooks for the SDK, which
 * is how its own bundled providers work too. So the name below is a label, not
 * something that has to resolve.
 */
export const V2_PLUGIN_PACKAGE = "aisdk:@khalilgharbaoui/opencode-claude-code-plugin"

/** The same header opencode 1.x sets itself, so the language model needs no V2 branch to read it. */
export const SESSION_AFFINITY_HEADER = "x-session-affinity"

/**
 * V1 tags the opencode agent into `providerOptions` from `chat.params`. V2's
 * `model.request` hook can only set headers, so the agent travels as one.
 */
export const OPENCODE_AGENT_HEADER = "x-opencode-agent"

// Keys the plugin itself consumes. They configure the provider set, not a
// language model, so they are never passed to `createClaudeCode`.
const PLUGIN_ONLY_SETTINGS = ["accounts", "defaultSubagentModel"]

// Keys opencode adds to the SDK options on its own (`prepareOptions` in the
// V2 aisdk runtime). None of them means anything to the Claude CLI.
const OPENCODE_SDK_OPTION_KEYS = ["fetch", "headers", "body", "name"]

export function isClaudeCodeProviderId(providerID: string | undefined): boolean {
  if (typeof providerID !== "string") return false
  return providerID === BASE_PROVIDER_ID || providerID.startsWith(`${BASE_PROVIDER_ID}-`)
}

/**
 * The agent name the language model keys its special paths on. V2 tells the
 * request kind apart from the agent, so a compaction or title call arrives with
 * the session's ordinary agent; map the kind back onto the names V1 used, which
 * are what `isCompactionCall` and the title stub already test for.
 */
export function agentForRequest(kind: V2RequestKind, agent: string): string {
  if (kind === "compaction") return "compaction"
  if (kind === "title") return "title"
  return agent
}

function releasedAt(date: string | undefined): number {
  const ms = date ? Date.parse(date) : Number.NaN
  return Number.isFinite(ms) ? ms : 0
}

function modalities(flags: Record<string, boolean | undefined>): string[] {
  return Object.entries(flags)
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
}

/** One registry entry in V2's `Model.Info` shape. */
export function toV2Model(
  model: OpenCodeModel,
  providerID: string,
  modelId: string,
): V2ModelInfo {
  return {
    id: modelId,
    modelID: modelId,
    providerID,
    name: model.name,
    family: model.family,
    capabilities: {
      tools: model.capabilities.toolcall,
      input: modalities(model.capabilities.input),
      output: modalities(model.capabilities.output),
    },
    variants: Object.entries(model.variants ?? {}).map(([id, settings]) => ({
      id,
      settings: { ...settings },
    })),
    time: { released: releasedAt(model.release_date) },
    cost: [
      {
        input: model.cost.input,
        output: model.cost.output,
        cache: { read: model.cost.cache.read, write: model.cost.cache.write },
      },
    ],
    status: model.status ?? "active",
    enabled: true,
    limit: {
      context: model.limit.context,
      ...(model.limit.input !== undefined ? { input: model.limit.input } : {}),
      output: model.limit.output,
    },
    package: V2_PLUGIN_PACKAGE,
  }
}

/**
 * Every registered model in V2's shape. `userModels` is the operator's own
 * `models` block for this provider; only its `limit` is applied (issue #206).
 */
export function v2ModelsForProvider(
  providerID: string,
  modelSuffix?: string,
  userModels?: Record<string, unknown>,
): V2ModelInfo[] {
  return Object.entries(effectiveModels()).map(([id, model]) => {
    const modelId = modelSuffix ? `${id}@${modelSuffix}` : id
    const limit = withUserModelLimit(model.limit, userModels, id, modelId)
    return toV2Model(limit === model.limit ? model : { ...model, limit }, providerID, modelId)
  })
}

export interface V2ProviderPlan {
  info: V2ProviderInfo
  models: V2ModelInfo[]
}

/**
 * The opencode version this process runs, from the first V2 setup's
 * `ctx.app.version`. Read by `resolveSdkSettings` for every model it builds.
 */
let hostVersionHere: string | undefined

/** Test seam: forget the recorded opencode version. */
export function _resetHostVersionForTests(): void {
  hostVersionHere = undefined
}

function stripPluginOnly(settings: Record<string, unknown> | undefined): Record<string, unknown> {
  const result = { ...(settings ?? {}) }
  for (const key of PLUGIN_ONLY_SETTINGS) delete result[key]
  return result
}

/**
 * The providers to publish, from the `claude-code` settings the operator
 * configured. Mirrors V1's config hook: no `accounts` means one `claude-code`
 * provider, and a list means one `claude-code-<account>` provider per entry
 * with the seed removed. The account wrapper script is not built here because
 * provider transforms are synchronous; `resolveSdkSettings` builds it when the
 * model is first asked for.
 */
export function planV2Providers(
  seedSettings: Record<string, unknown> | undefined,
  defaultProxyTools: readonly string[],
  // The operator's `models` block for a provider id (`configuredModelEntries`).
  // An account provider uses its own block, else the seed's, as V1's config
  // hook does: opencode 2 applies the seed's limits only to `claude-code`,
  // which an account expansion removes.
  userModels: (providerID: string) => Record<string, unknown> | undefined = () => undefined,
): V2ProviderPlan[] {
  const base: Record<string, unknown> = {
    cliPath: "claude",
    proxyTools: [...defaultProxyTools],
    ...stripPluginOnly(seedSettings),
  }
  const accounts = resolveAccounts(seedSettings?.accounts)

  if (!accounts) {
    return [
      {
        info: {
          id: BASE_PROVIDER_ID,
          name: "Claude Code",
          activation: "enabled",
          package: V2_PLUGIN_PACKAGE,
          settings: { ...base, providerID: BASE_PROVIDER_ID },
        },
        models: v2ModelsForProvider(BASE_PROVIDER_ID, undefined, userModels(BASE_PROVIDER_ID)),
      },
    ]
  }

  return accounts.map((account) => {
    const providerID = accountProviderId(account)
    return {
      info: {
        id: providerID,
        name: accountDisplayName(account, readAccountTier(account)),
        activation: "enabled",
        package: V2_PLUGIN_PACKAGE,
        settings: {
          ...base,
          account,
          // The resolved list, so this account's language model can offer the
          // others when it runs out of usage (src/account-failover.ts).
          failoverAccounts: accounts,
          providerID,
          // Kept separately because the wrapper replaces `cliPath`, and a
          // failover builds another account's wrapper on the same base.
          baseCliPath: String(base.cliPath ?? "claude"),
        },
      },
      models: v2ModelsForProvider(
        providerID,
        accountModelSuffix(account),
        userModels(providerID) ?? userModels(BASE_PROVIDER_ID),
      ),
    }
  })
}

/**
 * The settings `createClaudeCode` is called with. What opencode hands the hook
 * wins over the planned copy: by then its config plugin has merged the
 * operator's provider settings over ours, and model or variant settings sit on
 * top of that. The planned copy fills what opencode's lacks, which is
 * everything for an account provider the config never names. opencode's own
 * transport keys are removed first. An account provider's wrapper is built
 * here, once per SDK, since it writes a script to disk.
 */
export async function resolveSdkSettings(
  providerID: string,
  planned: Record<string, unknown> | undefined,
  eventOptions: Record<string, unknown>,
  // `ctx.app.version`: opencode 2.3.0 and later runs every subagent in the
  // background (h #g321), and only the version can say so. Undefined leaves
  // the model to ask the binary.
  hostVersion: string | undefined = hostVersionHere,
): Promise<ClaudeCodeProviderSettings> {
  const fromEvent = { ...eventOptions }
  for (const key of OPENCODE_SDK_OPTION_KEYS) delete fromEvent[key]
  const merged: Record<string, unknown> = {
    ...stripPluginOnly({ ...(planned ?? {}), ...fromEvent }),
    providerID,
    // The only place a model is told it serves opencode 2.
    hostApi: "v2",
    ...(hostVersion ? { hostVersion } : {}),
  }

  const account = typeof merged.account === "string" ? merged.account : undefined
  if (account) {
    const base = String(merged.baseCliPath ?? merged.cliPath ?? "claude")
    const runtime = await ensureAccountRuntime(account, base)
    Object.assign(merged, runtime, { baseCliPath: base })
  }

  return merged as ClaudeCodeProviderSettings
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * The `claude-code` settings the operator configured, as the provider set is
 * planned. This cannot come from the provider editor: opencode 2 applies the
 * config file's provider block through its own `opencode.config.provider`
 * plugin, after plugin transforms, so config overrides plugin defaults and a
 * plugin never sees it (measured on 2.0.11: `accounts` was absent from the
 * seed record). So it is read from the same on-disk layers opencode reads.
 *
 * Both config shapes are accepted, because V2 promises to keep reading V1
 * files: V1's `provider.options` and V2's `providers.settings`, the latter
 * winning (also accept `provider.settings`). The V2-native
 * home for plugin-level settings, the plugin's own `options` in the `plugins`
 * array, wins over both.
 */
export function configuredSeedSettings(
  config: Record<string, unknown>,
  pluginOptions: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const provider = plainObject(plainObject(config.provider)?.[BASE_PROVIDER_ID])
  const nativeProvider = plainObject(plainObject(config.providers)?.[BASE_PROVIDER_ID])
  return {
    ...(plainObject(provider?.options) ?? {}),
    ...(plainObject(provider?.settings) ?? {}),
    ...(plainObject(nativeProvider?.settings) ?? {}),
    ...(pluginOptions ?? {}),
  }
}

/**
 * The operator's `models` block for one provider id, from either config shape:
 * V1's `provider.<id>.models` and V2's `providers.<id>.models`, V2's entry
 * winning for a model both name. Undefined when neither has one. Read for the
 * `limit` only (`withUserModelLimit`).
 */
export function configuredModelEntries(
  config: Record<string, unknown>,
  providerID: string,
): Record<string, unknown> | undefined {
  const legacy = plainObject(plainObject(plainObject(config.provider)?.[providerID])?.models)
  const native = plainObject(plainObject(plainObject(config.providers)?.[providerID])?.models)
  if (!legacy && !native) return undefined
  return { ...(legacy ?? {}), ...(native ?? {}) }
}

/**
 * Whether `setup` is really running inside opencode 2. opencode 1.18 calls a
 * dual export's `setup` as well as its `server` (measured on 1.18.32), with its
 * own smaller v2-compat context that has no `provider` or `session` domain.
 * Registering anything there would put a second provider path next to the one
 * `server()` already built, so a context without every domain we use, or one
 * that names a 1.x version, gets nothing.
 */
export function isOpencodeV2Context(ctx: unknown): ctx is V2Context {
  const context = plainObject(ctx)
  if (!context) return false
  const version = plainObject(context.app)?.version
  if (typeof version === "string") {
    const major = Number.parseInt(version.replace(/^v/, ""), 10)
    if (Number.isFinite(major) && major < 2) return false
  }
  const hasHook = (domain: unknown, name: "transform" | "hook") =>
    typeof plainObject(domain)?.[name] === "function"
  return (
    hasHook(context.provider, "transform") &&
    hasHook(context.aisdk, "hook") &&
    hasHook(context.session, "hook")
  )
}

/**
 * What a command sends as the session's next message: the same text V1's
 * config template produces (`/<name> $ARGUMENTS`), so the language model's
 * existing `/btw` and doctor branches answer it unchanged.
 */
export function commandPromptText(command: string, args: string | undefined): string {
  const rest = (args ?? "").trim()
  return rest ? `/${command} ${rest}` : `/${command}`
}

/**
 * The command names opencode 2 already answers, minus this plugin's own
 * entries. Bounded, because setup must never wait on it: no answer in
 * `COMMAND_LIST_WAIT_MS` (or no `list` at all) is the empty set, and the
 * reserved names (`OPENCODE_RESERVED_COMMAND_NAMES`) still apply.
 */
export async function opencodeCommandNamesV2(command: V2Context["command"]): Promise<Set<string>> {
  if (typeof command?.list !== "function") return new Set()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const listed = await Promise.race([
      command.list(),
      new Promise<undefined>((done) => {
        timer = setTimeout(() => done(undefined), COMMAND_LIST_WAIT_MS)
        timer.unref?.()
      }),
    ])
    return opencodeCommandNames(listed)
  } catch {
    return new Set()
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const COMMAND_LIST_WAIT_MS = 2_000

/** The session a V2 `session.deleted` event names (`data.sessionID`). */
export function deletedSessionIdV2(event: V2Event | undefined): string | undefined {
  if (!event || event.type !== "session.deleted") return undefined
  const id = event.data?.sessionID
  return typeof id === "string" && id.length > 0 ? id : undefined
}

/**
 * The session the operator stopped, from a V2 `session.execution.interrupted`
 * event (`data.reason: "user"`). Only that reason: `shutdown` is the host
 * exiting, whose own cleanup ends every process, and nothing measured says
 * what a `superseded` or `inactivity` execution leaves behind, so those keep
 * today's behaviour (the next message's orphan sweep).
 */
export function stoppedSessionIdV2(event: V2Event | undefined): string | undefined {
  if (!event || event.type !== "session.execution.interrupted") return undefined
  if (event.data?.reason !== "user") return undefined
  const id = event.data?.sessionID
  return typeof id === "string" && id.length > 0 ? id : undefined
}

/**
 * The session the operator compacted with `/compact`, from a V2
 * `session.compaction.ended` event (`data.reason: "manual"`). Only that
 * reason: a Claude session survives an automatic compaction on purpose
 * (`classifyConversationChange`), and that stays as it is.
 */
export function manuallyCompactedSessionIdV2(event: V2Event | undefined): string | undefined {
  if (!event || event.type !== "session.compaction.ended") return undefined
  if (event.data?.reason !== "manual") return undefined
  const id = event.data?.sessionID
  return typeof id === "string" && id.length > 0 ? id : undefined
}

/**
 * This copy's own handling of one session event, every action idempotent:
 *   - feeds the run-state map `fetchSessionRunState` answers from on a host
 *     with no status route, which is what lets the proxy deadline guard keep a
 *     call opencode is still serving (h #g27) and settles a background task
 *     without its transcript;
 *   - releases a deleted session's `claude` state, as V1's `event` hook does;
 *   - releases a manually compacted session's Claude sessions, so its next
 *     turn starts from opencode's summary;
 *   - releases a stopped session's parked proxy calls, as V1's abort does.
 */
function handleSessionEventHere(event: V2Event | undefined): void {
  noteSessionRunEvent(event)
  const deleted = deletedSessionIdV2(event)
  if (deleted) {
    const released = deleteActiveProcessesForSession(deleted)
    if (released.length > 0) {
      log.info("released claude state for deleted session", { sessionID: deleted, released })
    }
    return
  }
  const compacted = manuallyCompactedSessionIdV2(event)
  if (compacted) {
    const released = releaseClaudeSessionsAfterCompaction(compacted)
    // Every copy and every location handles the event (h #g268); only the one
    // that held something says so.
    if (released.length > 0) {
      log.info("released claude sessions after a manual compaction", { sessionID: compacted, released })
    }
    return
  }
  const stopped = stoppedSessionIdV2(event)
  if (stopped) releaseParkedProxyCallsForSession(stopped)
}

// ---------------------------------------------------------------------------
// This copy among the copies opencode 2 has loaded (h #g269)
// ---------------------------------------------------------------------------

/** What `createProvider` returns, as far as the routing needs it. */
type ModelProvider = { languageModel(modelId: string): LanguageModelV3 }

let ownCopy: PluginCopy | undefined
let liveSetups = 0
/** Each live setup's provider plans, by its location: what `modelFor` builds from. */
const plannedByDirectory = new Map<string | undefined, Map<string, Record<string, unknown>>>()
/** Providers built for turns another copy was called for, so each is built once. */
const forwardedProviders = new Map<string, ModelProvider>()
const MAX_FORWARDED_PROVIDERS = 32

function plannedSettings(
  directory: string | undefined,
  providerID: string,
): Record<string, unknown> | undefined {
  const here = plannedByDirectory.get(directory)?.get(providerID)
  if (here) return here
  for (const planned of plannedByDirectory.values()) {
    const found = planned.get(providerID)
    if (found) return found
  }
  return undefined
}

/** This module's entry in the process's list of copies, created on its first setup. */
function pluginCopyFor(deps: V2SetupDeps): PluginCopy {
  if (ownCopy) return ownCopy
  const loaded = staleBuildWatch().loaded
  ownCopy = {
    id: randomUUID(),
    version: loaded.version,
    build: { entryPath: loaded.entryPath, mtimeMs: loaded.mtimeMs, size: loaded.size },
    disposed: false,
    holds: (sessionID) => sessionHeldHere(sessionID),
    quiet: () => noWorkInFlightHere(),
    release: (sessionID) => releaseIdleForHandover(sessionID),
    async modelFor(turn) {
      const planned = plannedSettings(turn.directory, turn.providerID)
      if (!planned) throw new Error(`no provider ${turn.providerID} is planned in this build`)
      const cacheKey = JSON.stringify([turn.directory ?? null, turn.providerID, turn.sdkOptions])
      let provider = forwardedProviders.get(cacheKey)
      if (!provider) {
        const settings = await resolveSdkSettings(turn.providerID, planned, turn.sdkOptions)
        provider = deps.createProvider(settings)
        forwardedProviders.set(cacheKey, provider)
        while (forwardedProviders.size > MAX_FORWARDED_PROVIDERS) {
          const oldest = forwardedProviders.keys().next().value
          if (oldest === undefined) break
          forwardedProviders.delete(oldest)
        }
      }
      return provider.languageModel(turn.modelId)
    },
  }
  return ownCopy
}

/**
 * A disposed copy that holds nothing any more leaves the list of copies and
 * the event relay, so the copies a day of rebuilds leaves behind are not all
 * pinned in memory. Asked on every relayed event, which is how a copy learns
 * that its last conversation has moved on.
 */
function retireWhenSpent(): void {
  const copy = ownCopy
  if (!copy?.disposed || isActivePluginCopy(copy) || !holdsNoClaudeState()) return
  unregisterPluginCopy(copy)
  leaveSessionEventRelay()
  log.info("a disposed plugin build left the process", { version: copy.version })
}

/**
 * The language model opencode is handed, routed: each turn asks the process's
 * copies which one serves it (`routeTurn`), so the newest build takes over at
 * the next quiet moment instead of at the next restart. Everything else is the
 * model this copy built.
 */
function routedModel(
  model: LanguageModelV3,
  copy: PluginCopy,
  turn: PluginCopyTurn,
): LanguageModelV3 {
  const sessionOf = (options: Parameters<LanguageModelV3["doStream"]>[0]) =>
    resolveSessionAffinity(
      options.headers as Record<string, string | undefined> | undefined,
      options.providerOptions as Record<string, unknown> | undefined,
      turn.providerID,
    )
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doStream: (options) =>
      routeTurn({
        own: copy,
        turn,
        sessionID: sessionOf(options),
        runHere: () => model.doStream(options),
        runOn: (other) => other.doStream(options),
      }),
    doGenerate: (options) =>
      routeTurn({
        own: copy,
        turn,
        sessionID: sessionOf(options),
        runHere: () => model.doGenerate(options),
        runOn: (other) => other.doGenerate(options),
      }),
  }
}

/** `provider` with every model it hands out routed. Keeps its callable shape. */
export function routedProvider<P extends ModelProvider>(
  provider: P,
  copy: PluginCopy,
  base: Omit<PluginCopyTurn, "modelId">,
): P {
  const languageModel = (modelId: string) =>
    routedModel(provider.languageModel(modelId), copy, { ...base, modelId })
  return Object.assign((modelId: string) => languageModel(modelId), provider, {
    languageModel,
  }) as unknown as P
}

let closeOwnFeed: (() => void) | undefined
defineOwnRelayMember({
  handle: (event) => {
    handleSessionEventHere(event as V2Event | undefined)
    retireWhenSpent()
  },
  feedOpened: () => {
    closeOwnFeed ??= openSessionRunEventFeed()
  },
  feedClosed: () => {
    const close = closeOwnFeed
    closeOwnFeed = undefined
    close?.()
  },
})

/**
 * One subscription per `setup`, so one per location (opencode 2 sets a plugin
 * up once per location, all in one process; measured on 2.0.31 for the project
 * and the home directory, h #g253), and each can see the same event. Every
 * event goes to every copy of the plugin in the process (`relaySessionEvent`),
 * not only this one: opencode 2 disposes a reloaded copy's setup and keeps
 * serving turns from it (h #g268), so the copy whose subscription is alive is
 * often not the copy that owns the `claude` processes.
 */
export async function followSessionEvents(
  subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<V2Event>,
  signal: AbortSignal,
): Promise<void> {
  const closeFollower = openRelayFollower()
  try {
    for await (const event of subscribe({ signal })) {
      if (signal.aborted) break
      relaySessionEvent(event)
    }
  } catch (err) {
    if (!signal.aborted) {
      log.warn(
        "opencode 2 event subscription ended; deleted sessions keep their claude process until idle eviction, and stopped turns keep their proxy calls until the next message",
        { error: err instanceof Error ? err.message : String(err) },
      )
    }
  } finally {
    closeFollower()
  }
}

/** Every live notice registration, one per `setup` (so one per location). */
const noticeEmitters = new Set<(notice: PluginNotice) => void>()

/** A notice id has to be unique across processes: the sidebar drops copies by it. */
const NOTICE_PROCESS_TAG = randomUUID().slice(0, 8)
let noticeCounter = 0

/**
 * The logger's notifier on opencode 2: a warn/error line that passed the toast
 * policy, handed to every registration. Never throws and never logs, because
 * the logger calls it from inside `emit`.
 */
function emitNotice(entry: LogSinkEntry): void {
  if (entry.level !== "warn" && entry.level !== "error") return
  announce(entry.level, entry.message)
}

/** One toast in the TUI, past the logger: the answer to something the operator just did. */
function announce(level: PluginNoticeLevel, message: string): void {
  noticeCounter += 1
  const notice = pluginNotice(`${NOTICE_PROCESS_TAG}-${noticeCounter}`, level, message)
  for (const emit of noticeEmitters) emit(notice)
}

/**
 * Register the channel the plugin's warnings reach its sidebar half on
 * (`src/plugin-notice.ts`). Undefined on a host without `ctx.rpc`, or one that
 * refuses the definition: warnings then stay in the plugin log file, exactly
 * as before.
 */
async function registerNoticeChannel(ctx: V2Context): Promise<V2Registration | undefined> {
  const rpc = ctx.rpc
  if (typeof rpc?.register !== "function") return undefined
  let registration: V2RpcRegistration
  try {
    registration = await rpc.register(NOTICE_RPC_DEFINITION, {})
  } catch (err) {
    log.debug("opencode 2 refused the notice channel; warnings stay in the plugin log", {
      error: err instanceof Error ? err.message : String(err),
    })
    return undefined
  }
  const emitter = (notice: PluginNotice): void => {
    try {
      void Promise.resolve(registration.events.emit(NOTICE_EVENT, { ...notice })).catch(() => undefined)
    } catch {
      // intentionally silent: the logger is calling
    }
  }
  noticeEmitters.add(emitter)
  setToastNotifier(emitNotice)
  return {
    dispose: async () => {
      noticeEmitters.delete(emitter)
      if (noticeEmitters.size === 0) setToastNotifier(null)
      await registration.dispose()
    },
  }
}

/**
 * The client `/btw` reads on opencode 2: the conversation's earlier asides
 * from the shim's `session.messages`, and the busy state from the event stream
 * in opencode 1's status-map shape. The route is absent while no event feed is
 * open, so `/btw` falls back to the process's own stream, as it does on any
 * client without one.
 */
function v2BtwClient(shim: Record<string, unknown>): BtwSdkClient {
  const shimSession = shim.session as BtwSdkClient["session"] | undefined
  const messages = shimSession?.messages
  const status = async () => ({ data: busySessionsFromEvents() ?? {} })
  return {
    session: {
      ...(typeof messages === "function"
        ? { messages: (options: { path: { id: string } }) => messages.call(shimSession, options) }
        : {}),
      get status() {
        return busySessionsFromEvents() === undefined ? undefined : status
      },
    },
  }
}

export interface V2SetupDeps {
  /** `createClaudeCode`, passed in so this module never imports the entrypoint. */
  createProvider: (settings: ClaudeCodeProviderSettings) => {
    languageModel(modelId: string): LanguageModelV3
  }
  defaultProxyTools: readonly string[]
  /** The merged on-disk opencode config for a directory (`loadMergedOpencodeConfig`). */
  loadConfig: (directory: string) => Record<string, unknown>
  /**
   * V1's registry builder, reused so the same agents are eligible for
   * `forceModel`, `defaultSubagentModel` and `reasoningEffort` on both majors:
   * markdown agents on disk plus the config's `agent` block. Not V2's
   * `agent.list()`, which includes opencode's built-ins; those must never be
   * rewritten (src/agent-models.ts).
   */
  buildAgentRegistry?: (config: Record<string, unknown>) => Promise<void>
  /** Test seam for `/btw`'s waits; production uses the defaults. */
  btwWaitOptions?: BtwWaitOptions
}

export function createV2Setup(deps: V2SetupDeps): (ctx: V2Context) => Promise<V2Cleanup> {
  return async (ctx) => {
    if (!isOpencodeV2Context(ctx)) {
      log.debug("setup called outside opencode 2; leaving it to server()", {
        version: (ctx as { app?: { version?: unknown } } | undefined)?.app?.version,
      })
      return () => undefined
    }
    // One opencode per process, so every location's setup names the same one.
    const appVersion = (ctx as { app?: { version?: unknown } }).app?.version
    if (typeof appVersion === "string" && appVersion.length > 0) hostVersionHere = appVersion
    ensureProcessExitCleanup()
    // The live-state calls (MCP status, tool registry, session lookups) are
    // answered in V1's shapes, so their callers need no V2 branch.
    const shim = createV1ClientShim(ctx as unknown as V2ClientContext)
    setOpencodeClient(shim)
    const directory = ctx.location?.directory
    setOpencodeProjectDirectory(isUsableDirectory(directory) ? directory : undefined)

    const registrations: V2Registration[] = []
    // First, so a warning raised while the providers are planned below already
    // has a way to the screen.
    const noticeChannel = await registerNoticeChannel(ctx)
    if (noticeChannel) registrations.push(noticeChannel)

    if (deps.buildAgentRegistry) {
      try {
        const config = deps.loadConfig(directory ?? process.cwd())
        // V1's builder reads `provider.claude-code.options`; hand it the seed
        // settings in that slot whichever config shape they came from.
        await deps.buildAgentRegistry({
          ...config,
          provider: {
            ...(plainObject(config.provider) ?? {}),
            [BASE_PROVIDER_ID]: {
              options: configuredSeedSettings(config, plainObject(ctx.options)),
            },
          },
        })
      } catch (err) {
        log.warn("failed to build the agent registry for opencode 2", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    const planned = new Map<string, Record<string, unknown>>()
    // This copy joins the process's copies, and a turn another copy was called
    // for can be built from this location's plans (h #g269).
    const copy = pluginCopyFor(deps)
    // opencode 2 also sets a loaded module up again (roughly hourly on 2.1.3,
    // h #g265), so a copy disposed a moment ago is live once more.
    copy.disposed = false
    registerPluginCopy(copy)
    liveSetups += 1
    plannedByDirectory.set(directory, planned)

    registrations.push(
      await ctx.provider.transform((editor) => {
        const seed = editor.get(BASE_PROVIDER_ID)
        const config = deps.loadConfig(directory ?? process.cwd())
        // Whatever the editor already holds is plugin-level (ours from an
        // earlier pass, or another plugin's); the operator's config wins.
        const seedSettings = {
          ...(seed?.provider.settings ?? {}),
          ...configuredSeedSettings(config, plainObject(ctx.options)),
        }
        // The catalog as the installed `claude` describes it (h #g279). A probe
        // that learns something new reloads the providers, which runs this
        // transform again and picks the new entry up.
        activateCliModelCatalog(seedSettings)
        void refreshCliModelCatalog(seedSettings, {
          onLearned: () => ctx.provider.reload?.(),
        })
        // A user `limit` beats the catalog (issue #206). opencode 2 merges the
        // config's limit onto `claude-code` itself after this transform, but
        // never onto an account provider, so the plugin applies it to all.
        beginUserModelLimitPass()
        const plans = planV2Providers(seedSettings, deps.defaultProxyTools, (providerID) =>
          configuredModelEntries(config, providerID),
        )
        // The accounts in opencode-quota, on unless `publishToOpencodeQuota` is
        // false (h #g350), started before the registration below writes.
        configureQuotaSource(
          resolveAccounts(seedSettings.accounts),
          resolvePublishToOpencodeQuota(seedSettings.publishToOpencodeQuota),
        )
        // Every configured account into the usage store, so the sidebar's
        // `Accounts` section lists them all from its first draw (h #g248).
        registerSidebarAccounts(resolveAccounts(seedSettings.accounts))
        // `apiCredits` (h #g343), off unless configured. A later pass with the
        // same settings changes nothing.
        configureApiCreditLedger(seedSettings)
        // Paid extra usage per claude.ai account, opt-in (h #g342); once per
        // process however often the transform runs.
        ensureExtraUsageWatch(resolveAccounts(seedSettings.accounts), resolveShowExtraUsage(seedSettings.showExtraUsage))
        planned.clear()

        for (const plan of plans) {
          planned.set(plan.info.id, plan.info.settings ?? {})
          if (editor.get(plan.info.id)) {
            editor.update(plan.info.id, (provider) => {
              provider.name = plan.info.name
              provider.activation = plan.info.activation
              provider.package = plan.info.package
              provider.settings = plan.info.settings
            })
            editor.models.set(plan.info.id, plan.models)
          } else {
            editor.add({ info: plan.info, models: plan.models })
          }
        }

        // An account expansion replaces the seed, exactly as V1 deletes it.
        if (seed && !plans.some((plan) => plan.info.id === BASE_PROVIDER_ID)) {
          editor.remove(BASE_PROVIDER_ID)
        }

        logStartupDiagnostics(
          Object.fromEntries(
            plans.map((plan) => [plan.info.id, { name: plan.info.name, options: plan.info.settings }]),
          ),
          ctx.app?.version,
        )
      }),
    )

    registrations.push(
      await ctx.aisdk.hook("sdk", async (event) => {
        const providerID = event.model.providerID
        if (!isClaudeCodeProviderId(providerID)) return
        const settings = await resolveSdkSettings(providerID, planned.get(providerID), event.options)
        event.sdk = routedProvider(deps.createProvider(settings), copy, {
          directory,
          providerID,
          sdkOptions: event.options,
        })
        log.debug("v2 sdk created", { providerID, cliPath: settings.cliPath })
      }),
    )

    registrations.push(
      await ctx.session.hook("model.request", (event) => {
        if (!isClaudeCodeProviderId(event.model.providerID)) return
        event.headers[SESSION_AFFINITY_HEADER] = event.sessionID
        event.headers[OPENCODE_AGENT_HEADER] = agentForRequest(event.kind, event.agent)
        // A `generate` request carries the session's own agent, so the kind
        // is the only thing that keeps it out of the conversation (h #g299).
        event.headers[OPENCODE_REQUEST_KIND_HEADER] = event.kind
      }),
    )

    // opencode 2 runs a turn that ended on an error part again, ten more times
    // (measured on 2.2.5, h #g277). For this provider every such retry is a
    // fresh `claude` spawn that resumes the session and sends the prompt
    // again: a killed CLI left the prompt in Claude's transcript 12 times and
    // made 11 API requests, and a CLI that crashes at once took 84 s to
    // report it. The CLI already retries API errors itself, and the failures
    // that reach this hook (a crash, a watchdog giving up, a spawn that cannot
    // start, a budget or account stop) do not get better by asking again.
    // Usage limits, max turns and refused models finish without an error
    // part, so opencode never retried them. Older opencode 2 releases have no
    // such hook; registering it there must not cost the rest of setup.
    try {
      registrations.push(
        await ctx.session.hook("retry", (event) => {
          if (!isClaudeCodeProviderId(event.model?.providerID)) return
          event.decision = { retry: false }
          log.info("declined opencode's retry of a failed turn", {
            attempt: event.attempt,
            error: event.error?.type,
          })
        }),
      )
    } catch (err) {
      log.debug("opencode 2 has no retry hook here; failed turns may be retried", {
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // A session that used Claude CLI tools and then switches to another
    // provider replays those tools as provider-executed parts, which an
    // OpenAI-compatible provider refuses. Flatten only the CLI's own tool
    // parts, only in the request copy (src/portable-history.ts).
    try {
      registrations.push(
        await ctx.session.hook("context", (event) => {
          if (isClaudeCodeProviderId(event.model?.providerID)) return
          const flattened = flattenCliToolParts(event.messages)
          if (flattened > 0) {
            log.debug("flattened Claude CLI tool parts for another provider", {
              providerID: event.model?.providerID,
              flattened,
            })
          }
        }),
      )
    } catch (err) {
      log.debug("opencode 2 has no context hook here; Claude CLI tools stay provider-executed", {
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // `/connect`: each provider's entry, and the login check behind it
    // (src/v2-connect.ts, h #g277). Planned from the operator's config on
    // every rebuild, so it never depends on which transform opencode applies
    // first.
    const connectTargets = (): ConnectTarget[] =>
      planV2Providers(
        configuredSeedSettings(deps.loadConfig(directory ?? process.cwd()), plainObject(ctx.options)),
        deps.defaultProxyTools,
      ).map((plan) => ({ id: plan.info.id, name: plan.info.name, settings: plan.info.settings ?? {} }))
    let connectWiring: ConnectWiring | undefined
    const integration = ctx.integration
    if (typeof integration?.transform === "function" && typeof integration.connection?.active === "function") {
      try {
        registrations.push(
          await integration.transform((editor) => {
            applyConnectEntries(editor, connectTargets())
          }),
        )
        connectWiring = { integration, targets: connectTargets, notify: announce }
      } catch (err) {
        log.debug("opencode 2 refused the /connect entry", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // `/btw` and `/claude-code-doctor`. V1 injects templates into the user's
    // config and has to guard against clobbering a command of the same name;
    // here they are real commands, and the config's own commands are applied
    // after plugin transforms, so a user-defined one still wins.
    const prompt = ctx.session.prompt
    const btwClient = v2BtwClient(shim)
    if (ctx.command?.transform && typeof prompt === "function") {
      const send = (
        input: V2CommandInvocation,
        command: string,
        delivery: V2Delivery,
      ): Promise<void> =>
        prompt
          .call(ctx.session, {
            ...input.prompt,
            sessionID: input.sessionID,
            text: commandPromptText(command, input.prompt.text),
            delivery,
          })
          .then(() => undefined)
      // Claude Code's own commands and skills (h #g322). The names opencode
      // already has are read once, before this transform exists: a plugin
      // command REPLACES a built-in of the same name (measured on 2.3.2 with
      // `init`), and `list()` answered in 1 ms at setup.
      const command = ctx.command
      const claudeSettings = () =>
        configuredSeedSettings(deps.loadConfig(directory ?? process.cwd()), plainObject(ctx.options))
      const claudeCwd = (settings: Record<string, unknown>) =>
        (typeof settings.cwd === "string" && settings.cwd) || directory || process.cwd()
      const opencodeNames = await opencodeCommandNamesV2(command)
      opencodeNames.add(DOCTOR_COMMAND)
      opencodeNames.add(TERMINAL_COMMAND)
      opencodeNames.add("btw")
      registrations.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: DOCTOR_COMMAND,
            description: DOCTOR_COMMAND_DESCRIPTION,
            execute: (input) => send(input, DOCTOR_COMMAND, input.delivery),
          })
          editor.add({
            name: TERMINAL_COMMAND,
            description: TERMINAL_COMMAND_DESCRIPTION,
            execute: (input) => send(input, TERMINAL_COMMAND, input.delivery),
          })
          // Asked early, as V1's `command.execute.before` asks it: `execute`
          // runs the moment the command is issued, busy or not (h #g253), so
          // the answer can land inside the running turn. Its message, when one
          // is still needed, is always queued: a `/btw` steered into a running
          // turn becomes that turn's next step, the one carrying the results
          // of the tools opencode just ran, and answering the aside there
          // swallows the continuation. Not awaited, so opencode's command
          // route is never held for a turn's length.
          editor.add({
            name: "btw",
            description: BTW_COMMAND_DESCRIPTION,
            execute: (input) => {
              void askBtwThenRelease(
                btwClient,
                { command: "btw", sessionID: input.sessionID, arguments: input.prompt.text ?? "" },
                () => send(input, "btw", "queue"),
                deps.btwWaitOptions,
              )
              return Promise.resolve()
            },
          })
          // Read from the store on every pass, so `reload()` after a probe
          // that learned something lists the new set.
          try {
            const settings = claudeSettings()
            const plan = claudeMenuFor(settings, claudeCwd(settings), opencodeNames)
            for (const entry of plan.entries) {
              try {
                editor.add({
                  name: entry.name,
                  description: entry.description,
                  execute: (input) => send(input, entry.command, input.delivery),
                })
              } catch (err) {
                log.debug("opencode 2 refused a claude code command", {
                  name: entry.name,
                  error: err instanceof Error ? err.message : String(err),
                })
              }
            }
            logClaudeMenu(plan, "v2")
          } catch (err) {
            log.debug("could not list claude code's own commands", {
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }),
      )
      // In the background: a changed answer runs the transform above again,
      // which updates opencode's command list; the 2.3.2 TUI re-reads its menu
      // only at startup and on `/reload` (measured).
      try {
        const settings = claudeSettings()
        void refreshClaudeCommands(settings, claudeCwd(settings), {
          onChanged: () => command.reload?.(),
        })
      } catch (err) {
        log.debug("could not start the claude code command probe", {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // The bundled `claude-code-plugin` skill, listed by opencode for every
    // provider. V1 adds its directory to the config's `skills.paths`; V2 has no
    // config hook, so it is registered directly. A skill of the same id that
    // opencode already found (the operator's own copy) is left alone.
    const bundledSkills = readBundledSkillInfos()
    if (typeof ctx.skill?.transform === "function" && bundledSkills.length > 0) {
      registrations.push(
        await ctx.skill.transform((editor) => {
          const added: string[] = []
          for (const skill of bundledSkills) {
            if (editor.get(skill.id)) continue
            editor.add(skill)
            added.push(skill.id)
          }
          log.debug("v2 bundled skills registered", { added })
        }),
      )
    }

    // Session run state, deleted sessions and stopped turns, from opencode's
    // own event stream (`followSessionEvents`).
    const events = new AbortController()
    if (typeof ctx.event?.subscribe === "function") {
      void followSessionEvents(ctx.event.subscribe.bind(ctx.event), events.signal)
      if (connectWiring) {
        void followConnectEvents(ctx.event.subscribe.bind(ctx.event), events.signal, connectWiring)
      }
    }
    // A provider connected earlier gets its sign-in state at startup; one that
    // never was costs nothing (`refreshConnection` spawns only for a connection).
    if (connectWiring) {
      for (const target of connectTargets()) {
        void refreshConnection(connectWiring, target).catch(() => undefined)
      }
    }

    log.info("claude-code plugin set up for opencode 2", {
      opencode: ctx.app?.version,
      directory,
    })

    return async () => {
      events.abort()
      // `plannedByDirectory` keeps this setup's plans: a disposed copy can still
      // hold a session (a parked call) and has to build its model to finish it.
      liveSetups = Math.max(0, liveSetups - 1)
      if (liveSetups === 0) {
        // opencode 2 disposed every setup of this copy: a rebuild replaced it,
        // or the plugin was removed. It is never switched to again, and one
        // that never ran a `claude` has nothing to finish (h #g269).
        copy.disposed = true
        if (!relayMemberHasServed()) unregisterPluginCopy(copy)
      }
      for (const registration of registrations.splice(0)) {
        await registration.dispose().catch(() => undefined)
      }
    }
  }
}
