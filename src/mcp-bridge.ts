import * as fs from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import * as crypto from "node:crypto"
import {
  parse as parseJsonc,
  printParseErrorCode,
  type ParseError,
} from "jsonc-parser"
import { log } from "./logger.js"
import { pluginTmpDir } from "./tmp.js"
import {
  buildFreshnessKey,
  injectBearerHeaders,
  opencodeStateDir,
  readMcpAuthStore,
  selectBearerToken,
  type McpAuthStore,
} from "./mcp-auth.js"

/**
 * Bridge opencode's MCP config into a Claude CLI `--mcp-config` file.
 * V2 uses `mcp.servers` and `disabled`, replaces whole server specs at each
 * layer, and discovers ancestors through filesystem root (direct configs
 * first, then .opencode configs, parent first in each group). The host is
 * passed per call; the V1 behavior described below remains the default.
 *
 * Opencode core schema (packages/opencode/src/config/mcp.ts):
 *   {
 *     "mcp": {
 *       "name": {
 *         "type": "local" | "remote",
 *         "command"?: string[],          // local
 *         "environment"?: Record<string,string>,
 *         "url"?: string,                // remote
 *         "headers"?: Record<string,string>,
 *         "oauth"?: object | false,      // remote, NOT bridged (Claude --mcp-config has no slot)
 *         "timeout"?: number,            // NOT bridged: Claude DOES have the slot (a
 *                                        // positive int in ms, capped at 300000, on
 *                                        // 2.1.280 and 2.1.286), but the two opencode
 *                                        // majors disagree about the shape. V1 gives a
 *                                        // number; V2 gives {startup, catalog, execution}
 *                                        // (@opencode/schema Mcp.TimeoutConfig), so
 *                                        // there is no faithful single value. V2's
 *                                        // per-server "cwd" has no Claude slot at all.
 *                                        // (h #g191)
 *         "enabled"?: boolean
 *       }
 *     }
 *   }
 *
 * Claude CLI `--mcp-config` schema:
 *   {
 *     "mcpServers": {
 *       "name": {
 *         "type": "stdio" | "http",
 *         "command"?: string, "args"?: string[], "env"?: Record<string,string>,
 *         "url"?: string, "headers"?: Record<string,string>
 *       }
 *     }
 *   }
 *
 * Discovery + merge are aligned with opencode core's `loadInstanceState`
 * (packages/opencode/src/config/config.ts). In merge order (last wins),
 * opencode loads:
 *
 *   1. Auth `.well-known` remote configs              ← NOT bridged
 *   2. Global: ~/.config/opencode/{config.json,opencode.json,opencode.jsonc}
 *      — all three deep-merged, jsonc highest priority
 *   3. OPENCODE_CONFIG env var (single file)
 *   4. Project walk-up: opencode.json[c] in each dir from cwd up to (not past)
 *      worktree, both extensions per dir, parent-most first
 *   5. .opencode/ siblings: from cwd up + home dir + OPENCODE_CONFIG_DIR,
 *      both extensions per dir, opencode-iteration order (cwd-most first
 *      in walk-up — so parent-most `.opencode/` wins, matching upstream)
 *   6. OPENCODE_CONFIG_CONTENT env var (inline JSON)  ← NOT bridged
 *   7. Active org remote config                       ← NOT bridged
 *   8. Managed config dir / macOS MDM                 ← NOT bridged
 *
 * Sources marked NOT bridged are niche and would require live opencode
 * runtime state (auth tokens, account context, MDM access). Document them
 * here so the gap is explicit; functionality of the common path is intact.
 *
 * Per-server merge is deep-merge (matching opencode's `mergeConfigConcatArrays`
 * → `mergeDeep`), so a project layer can override one field of a global server
 * spec — e.g. `{ "linear": { "enabled": true } }` lifts global linear's URL.
 */

const FILE_NAMES = ["opencode.jsonc", "opencode.json", "config.json"] as const
const PROJECT_FILE_NAMES = ["opencode.json", "opencode.jsonc"] as const

export type McpHostApi = "v1" | "v2"

function fileExists(p: string): boolean {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

function dirExists(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

function readAndParse(file: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(file, "utf8")
    const errors: ParseError[] = []
    const parsed = parseJsonc(raw, errors, { allowTrailingComma: true })
    if (errors.length > 0) {
      const first = errors[0]
      throw new Error(
        `${printParseErrorCode(first.error)} at offset ${first.offset}`,
      )
    }
    return parsed as Record<string, unknown>
  } catch (e) {
    log.warn("failed to parse opencode config", {
      file,
      error: e instanceof Error ? e.message : String(e),
    })
    return null
  }
}

/**
 * Deep merge two plain-object trees. Arrays and primitives are replaced
 * (not concatenated). Matches the effective behavior of opencode's
 * `mergeDeep` from `remeda` for the MCP block — opencode does not special
 * case array fields inside `mcp.<server>` (its only special case is
 * `instructions`, which is concat-deduped at the config root).
 */
function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x)
}

function deepMerge(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target }
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue
    const existing = out[k]
    if (isPlainObject(existing) && isPlainObject(v)) {
      out[k] = deepMerge(existing, v)
    } else {
      out[k] = v
    }
  }
  return out
}

/**
 * Walk up from `start` toward filesystem root (or `stop` if provided),
 * collecting paths where each `target` exists. Mirrors opencode core's
 * `FileSystem.up` (packages/core/src/filesystem.ts): cwd-most first,
 * parent-most last.
 */
function walkUp(opts: {
  start: string
  stop?: string
  targets: readonly string[]
  predicate: (p: string) => boolean
}): string[] {
  const out: string[] = []
  let current = path.resolve(opts.start)
  while (true) {
    for (const target of opts.targets) {
      const candidate = path.join(current, target)
      if (opts.predicate(candidate)) out.push(candidate)
    }
    if (opts.stop && current === path.resolve(opts.stop)) break
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return out
}

/**
 * Find the worktree root by walking up from `cwd` looking for a `.git`
 * entry (file or directory — submodules use a file). If no `.git` is
 * found, walk to filesystem root. Honors OPENCODE_WORKTREE override.
 */
export function detectWorktree(cwd: string): string | undefined {
  const override = process.env.OPENCODE_WORKTREE
  if (override) return path.resolve(override)
  let current = path.resolve(cwd)
  while (true) {
    const gitPath = path.join(current, ".git")
    try {
      if (fs.existsSync(gitPath)) return current
    } catch {
      // ignore
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

function globalConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config")
  return path.join(xdg, "opencode")
}

/**
 * Load the merged global config from `~/.config/opencode/`. Mirrors
 * opencode core's `loadGlobal`: deep-merges config.json → opencode.json
 * → opencode.jsonc in that order (jsonc wins).
 */
function loadGlobalConfig(hostApi: McpHostApi = "v1"): Record<string, unknown> {
  const dir = globalConfigDir()
  let merged: Record<string, unknown> = {}
  for (const name of FILE_NAMES.slice().reverse()) {
    // FILE_NAMES is jsonc-first; reverse to get config.json-first order.
    const file = path.join(dir, name)
    if (!fileExists(file)) continue
    const parsed = readAndParse(file)
    if (parsed) merged = mergeConfigLayer(merged, parsed, hostApi)
  }
  return merged
}

/** Load both `opencode.json` and `opencode.jsonc` in `dir`, deep-merged. */
function loadProjectFilesInDir(dir: string, hostApi: McpHostApi = "v1"): Record<string, unknown> {
  let merged: Record<string, unknown> = {}
  for (const name of PROJECT_FILE_NAMES) {
    const file = path.join(dir, name)
    if (!fileExists(file)) continue
    const parsed = readAndParse(file)
    if (parsed) merged = mergeConfigLayer(merged, parsed, hostApi)
  }
  return merged
}

/**
 * Build the list of `.opencode/` directories to consider, in opencode core's
 * order (matching `ConfigPaths.directories`):
 *   project walk-up (cwd-most first) → home-dir `.opencode/` → OPENCODE_CONFIG_DIR
 */
function dotOpencodeDirs(cwd: string, worktree?: string): string[] {
  const dirs: string[] = []
  const seen = new Set<string>()
  const push = (p: string) => {
    const abs = path.resolve(p)
    if (!seen.has(abs) && dirExists(abs)) {
      seen.add(abs)
      dirs.push(abs)
    }
  }

  for (const dir of walkUp({
    start: cwd,
    stop: worktree,
    targets: [".opencode"],
    predicate: dirExists,
  })) {
    push(dir)
  }

  const home = os.homedir()
  if (home) {
    const homeDot = path.join(home, ".opencode")
    if (dirExists(homeDot)) push(homeDot)
  }

  const envDir = process.env.OPENCODE_CONFIG_DIR
  if (envDir && dirExists(envDir)) push(envDir)

  return dirs
}

interface OpencodeLocalServer {
  type?: "local"
  command?: string[]
  environment?: Record<string, string>
  enabled?: boolean
  disabled?: boolean
}

interface OpencodeRemoteServer {
  type?: "remote"
  url?: string
  headers?: Record<string, string>
  enabled?: boolean
  disabled?: boolean
}

type OpencodeServer = OpencodeLocalServer | OpencodeRemoteServer | { enabled?: boolean; disabled?: boolean }

/**
 * Substitute opencode's `{env:VAR}` interpolation in a string-keyed record
 * using values from `process.env`. Returns a new object. If the source is
 * not a flat string-valued record, returns it unchanged.
 *
 * Opencode performs this substitution itself when it spawns MCP servers
 * directly, but the spec we read from disk still contains the literal
 * placeholders. Without substituting them here, Claude CLI hands the
 * literal string `{env:FOO}` to the MCP subprocess as the env value, and
 * any server that validates credentials at startup (e.g. slack-mcp-server)
 * crashes before exposing tools. Servers that defer validation to
 * request time (e.g. github-mcp-server) appear to register but every API
 * call 401s.
 */
function substituteEnvPlaceholders(
  source: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(source)) {
    if (typeof v !== "string") continue
    out[k] = v.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name) => {
      const resolved = process.env[name]
      return typeof resolved === "string" ? resolved : ""
    })
  }
  return out
}

/**
 * One WARN per server per process for a token this feature found and could
 * not use. Only the expired case is reported: an operator can act on that
 * (re-authenticate the server in opencode), and the alternative is a server
 * that silently keeps answering `needs-auth` with the option switched on.
 * Every other refusal means "this server was never meant to get a token from
 * us", which is the normal state of every server on a default install.
 */
const warnedExpiredBearer = new Set<string>()

/** Test seam: the WARN dedup is per process, and a spec needs to re-arm it. */
export function _resetBearerWarnings(): void {
  warnedExpiredBearer.clear()
}

/**
 * Add the bearer token opencode holds for `name`, when the operator has
 * turned `bridgeMcpOauthTokens` on and the store has a live one.
 *
 * Returns the spec UNCHANGED for every other outcome. The fork dropped a
 * server whose token was missing or expired, on the argument that an
 * unauthenticated call to an OAuth-required server is a fatal MCP error. That
 * trade is not taken here for three measured reasons: a server the operator
 * authenticated by hand with their own `headers.Authorization` would be
 * dropped along with it; one of the three entries in this machine's real
 * store has a `serverUrl` and no `tokens` at all (an abandoned handshake), so
 * "has an entry" does not mean "needs our token"; and a server that merely
 * reports `needs-auth` is the behaviour every install has today, while a
 * server that vanishes from the spawn is a new failure with no trace in the
 * CLI's own `mcp_servers` list. Additive only.
 */
function withBearerToken(
  name: string,
  spec: Record<string, unknown>,
  url: string,
  auth: BearerAuthContext | undefined,
): Record<string, unknown> {
  if (!auth) return spec
  const lookup = selectBearerToken(auth.store, name, url)
  if (lookup.token === null) {
    if (lookup.refusal === "expired" && !warnedExpiredBearer.has(name)) {
      warnedExpiredBearer.add(name)
      log.warn(
        "opencode's stored OAuth token for this MCP server has expired, so the bridged server carries no credential; re-authenticate it in opencode",
        { server: name },
      )
    } else {
      log.debug("no opencode OAuth token for bridged MCP server", {
        server: name,
        reason: lookup.refusal,
      })
    }
    return spec
  }
  log.info("bridged MCP server carries opencode's stored OAuth token", { server: name })
  return injectBearerHeaders(spec, lookup.token)
}

/** The store, read once per bridge call. Absent means the option is off. */
interface BearerAuthContext {
  store: McpAuthStore
}

/**
 * Read the store for this bridge call, or nothing at all when the option is
 * off. Off is the default, and off must never touch the file: a plugin that
 * stats a credential store on every turn whether or not the operator asked
 * for the feature is a worse default than one that does not.
 */
function bearerAuthContext(options: McpBridgeAuthOptions | undefined): BearerAuthContext | undefined {
  if (!options?.oauthTokens) return undefined
  return { store: readMcpAuthStore(options.stateDir ?? opencodeStateDir()) }
}

/**
 * How a bridge call reaches opencode's MCP OAuth store.
 *
 * `oauthTokens` is the `bridgeMcpOauthTokens` provider option and is false
 * unless the operator set it. `stateDir` exists so a spec can point the read
 * at a scratch directory; production callers never pass it.
 */
export interface McpBridgeAuthOptions {
  oauthTokens?: boolean
  stateDir?: string
}

function translateServer(
  name: string,
  spec: Record<string, unknown>,
  auth?: BearerAuthContext,
): Record<string, unknown> | null {
  if (spec.enabled === false) return null

  const type = spec.type
  if (type === "local") {
    const cmd = spec.command
    if (!Array.isArray(cmd) || cmd.length === 0) {
      log.warn("skipping local MCP server with no command", { name })
      return null
    }
    const out: Record<string, unknown> = {
      type: "stdio",
      command: String(cmd[0]),
    }
    if (cmd.length > 1) out.args = cmd.slice(1).map((s) => String(s))
    if (spec.environment && typeof spec.environment === "object") {
      out.env = substituteEnvPlaceholders(
        spec.environment as Record<string, unknown>,
      )
    }
    return out
  }

  if (type === "remote") {
    if (typeof spec.url !== "string" || !spec.url) {
      log.warn("skipping remote MCP server with no url", { name })
      return null
    }
    let out: Record<string, unknown> = {
      type: "http",
      url: spec.url,
    }
    if (spec.headers && typeof spec.headers === "object") {
      out.headers = substituteEnvPlaceholders(
        spec.headers as Record<string, unknown>,
      )
    }
    // Opt-in, additive, and keyed on this server's own name. See
    // `withBearerToken` for why a server without a usable token is bridged
    // unchanged rather than dropped.
    return withBearerToken(name, out, spec.url, auth)
  }

  log.warn("skipping MCP server with unknown type", {
    name,
    type: type ?? null,
  })
  return null
}

function extractMcpBlock(
  config: Record<string, unknown>,
): Record<string, OpencodeServer> {
  const mcp = config.mcp
  if (!isPlainObject(mcp)) return {}
  // A V1 server may itself be named `servers`; its type distinguishes it
  // from V2's container. Do not interpret V2's timeout defaults as a server.
  if ("servers" in mcp && !isPlainObject(mcp.servers)) return {}
  const native = isPlainObject(mcp.servers) &&
    typeof mcp.servers.type !== "string" &&
    typeof mcp.servers.enabled !== "boolean" &&
    typeof mcp.servers.disabled !== "boolean"
  const block = native ? mcp.servers as Record<string, unknown> : mcp
  return Object.fromEntries(
    Object.entries(block)
      .filter(([name, spec]) => isPlainObject(spec) &&
        (native || name !== "timeout" || typeof spec.type === "string"))
      .map(([name, spec]) => {
        const server = spec as Record<string, unknown>
        return [name, {
          ...server,
          ...(typeof server.disabled === "boolean" ? { enabled: !server.disabled } : {}),
        }]
      }),
  ) as Record<string, OpencodeServer>
}

/** V2 replaces a server at each layer; V1 keeps its historical deep merge. */
function mergeConfigLayer(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  hostApi: McpHostApi,
): Record<string, unknown> {
  const merged = deepMerge(target, source)
  if (hostApi === "v2" && isPlainObject(source.mcp)) {
    merged.mcp = {
      ...(isPlainObject(merged.mcp) ? merged.mcp : {}),
      servers: { ...extractMcpBlock(target), ...extractMcpBlock(source) },
    }
  }
  // opencode adds up the policies of every file. The last list alone would
  // hide a deny written in the other file (h #g366).
  if (Array.isArray(target.policies) && Array.isArray(source.policies)) {
    merged.policies = [...target.policies, ...source.policies]
  }
  return merged
}

/** Where an administrator puts opencode's config: its `systemDirectory`. */
function systemConfigDir(): string {
  if (process.platform === "darwin") return "/Library/Application Support/opencode"
  if (process.platform === "win32") return path.join(process.env.ProgramData ?? "C:\\ProgramData", "opencode")
  return "/etc/opencode"
}

/**
 * An administrator's config for the whole machine. Not one of
 * `opencodeConfigLayers`, whose readers never had it: only its `policies`
 * matter here, which opencode's own answers about an agent leave out
 * (h #g366).
 */
export function opencodeSystemConfig(dir = systemConfigDir()): Record<string, unknown> {
  return loadProjectFilesInDir(dir, "v2")
}

/**
 * Deep-merge per-server specs from `source` into `target`. Mirrors opencode's
 * `mergeDeep` semantics for the `mcp` record: each server entry is recursively
 * merged so a partial layer (e.g. `{ "linear": { "enabled": true } }`) can
 * override one field without dropping the rest.
 */
function mergeMcp(
  target: Record<string, OpencodeServer>,
  source: Record<string, OpencodeServer>,
): Record<string, OpencodeServer> {
  const out: Record<string, OpencodeServer> = { ...target }
  for (const [name, spec] of Object.entries(source)) {
    if (!spec || typeof spec !== "object") continue
    const existing = out[name]
    if (existing && typeof existing === "object") {
      out[name] = deepMerge(
        existing as Record<string, unknown>,
        spec as Record<string, unknown>,
      ) as OpencodeServer
    } else {
      out[name] = spec
    }
  }
  return out
}

export interface BridgedMcp {
  /** Path to the temp file containing the translated `--mcp-config`. */
  path: string
  /** Stable hash of the merged opencode mcp block (pre-translation). */
  hash: string
  /**
   * Names of opencode MCP servers that were bridged into Claude CLI's
   * `--mcp-config`. Excludes any servers passed in `excludeServers`.
   */
  serverNames: string[]
  /**
   * Names of every enabled opencode MCP server after merge + runtime
   * overlay, regardless of whether they ended up bridged or excluded.
   * Callers (e.g. the proxy-tool builder) use this to decide which
   * `<server>_<tool>` IDs in opencode's tool catalog are MCP-origin.
   */
  allEnabledServerNames: string[]
}

/** Result of merging opencode's MCP config layers + applying runtime overlay. */
export interface MergedMcp {
  /** Merged, overlay-applied server specs keyed by opencode server name. */
  servers: Record<string, OpencodeServer>
  /** Server names whose final spec is enabled (or implicitly enabled). */
  enabledServerNames: string[]
  /** Stable hash of the merged (pre-translation) MCP block. */
  hash: string
}

/**
 * Per-server runtime status from opencode's `client.mcp.status()`. Used as
 * an overlay on top of the on-disk merged config so opencode's UI-toggled
 * state — which lives only in-memory; `connect()`/`disconnect()` never
 * touch disk — propagates to the bridged claude subprocess.
 *
 * Treatment per server:
 *   - "connected"      → force `enabled: true` (mirror opencode)
 *   - "pending"        → leave disk value (opencode 2 is still connecting;
 *     see `MCP_PENDING_STATUS`)
 *   - any other status → force `enabled: false` (don't ship a server
 *     opencode can't run; user fixes it in opencode first)
 *   - missing entry    → leave disk value
 *
 * Omit the overlay and the bridge falls back to disk-only.
 */
export type RuntimeMcpStatus = Record<string, string>

/**
 * The status opencode 2 reports for a server it has not finished connecting
 * to. opencode 1 has no equivalent: its five `McpStatus` variants are all
 * decisions (`connected`, `disabled`, `failed`, `needs_auth`,
 * `needs_client_registration`) and `GET /mcp` blocks until every server has
 * reached one, so a 1.x overlay never sees an undecided server. opencode 2
 * added a sixth, `pending`, and answers immediately.
 *
 * It is deliberately NOT treated as "not connected": a server the host is
 * still starting would be dropped from the spawn that is about to happen,
 * and the process would keep that config for the rest of the conversation.
 */
export const MCP_PENDING_STATUS = "pending"

/**
 * Read opencode config layers, deep-merge their `mcp` blocks per opencode's
 * own semantics, optionally apply an opencode runtime-status overlay, then
 * translate each server to Claude CLI format, write a scratch file, and
 * return its path + a stable hash. Returns null when no enabled MCP servers
 * remain after the merge + overlay.
 *
 * @param stateDir  Override the opencode state directory (`~/.local/share/opencode`
 *                  by default) where `mcp-auth.json` is read from. Exposed for
 *                  testing; production callers should omit it.
 */
export function bridgeOpencodeMcp(
  cwd: string,
  runtimeStatus?: RuntimeMcpStatus,
  excludeServers?: ReadonlySet<string>,
  hostApi: McpHostApi = "v1",
  auth?: McpBridgeAuthOptions,
): BridgedMcp | null {
  const {
    servers: merged,
    enabledServerNames: allEnabledServerNames,
    hash,
  } = mergeOpencodeMcp(cwd, runtimeStatus, hostApi, auth)

  // Read opencode's OAuth store once per call, and only when the operator
  // asked for it: with the option off this is `undefined` and nothing below
  // touches the file.
  const authContext = bearerAuthContext(auth)

  // Translate every still-enabled server, skipping any caller has asked us
  // to exclude (because they're being routed through the proxy instead).
  const servers: Record<string, unknown> = {}
  const bridgedServerNames: string[] = []
  for (const [name, spec] of Object.entries(merged)) {
    if (!spec || typeof spec !== "object") continue
    if (excludeServers?.has(name)) continue
    const translated = translateServer(name, spec as Record<string, unknown>, authContext)
    if (translated) {
      servers[name] = translated
      bridgedServerNames.push(name)
    }
  }
  return finishBridge({
    servers,
    bridgedServerNames,
    allEnabledServerNames,
    hash,
    excludeServers,
  })
}

/**
 * Every opencode config layer that lives on disk, lowest precedence first:
 * global → `OPENCODE_CONFIG` → project walk-up → `.opencode/` siblings. The
 * order is the whole contract, so the MCP bridge and anything else reading
 * opencode's config (the V2 entrypoint's `accounts` lookup) share it rather
 * than each walking the layers themselves.
 */
export function opencodeConfigLayers(cwd: string, hostApi: McpHostApi = "v1"): Record<string, unknown>[] {
  const worktree = hostApi === "v2" ? undefined : detectWorktree(cwd)
  const layers: Record<string, unknown>[] = []

  // Layer 1: global merged
  layers.push(loadGlobalConfig(hostApi))

  // Layer 2: OPENCODE_CONFIG (single file, applied before project walk-up)
  const explicitConfig = process.env.OPENCODE_CONFIG
  if (explicitConfig && fileExists(explicitConfig)) {
    const parsed = readAndParse(explicitConfig)
    if (parsed) layers.push(parsed)
  }

  // Layer 3: project walk-up — opencode.json[c] in each dir from cwd to
  // (not past) worktree, both extensions per dir. walkUp returns cwd-most
  // first; collect distinct dirs in that order then reverse for merge so
  // cwd-most wins under last-merge-wins.
  const projectFiles = walkUp({
    start: cwd,
    stop: worktree,
    targets: PROJECT_FILE_NAMES,
    predicate: fileExists,
  })
  const projectDirs: string[] = []
  const seenProjectDirs = new Set<string>()
  for (const f of projectFiles) {
    const d = path.dirname(f)
    if (!seenProjectDirs.has(d)) {
      seenProjectDirs.add(d)
      projectDirs.push(d)
    }
  }
  for (const dir of projectDirs.slice().reverse()) {
    layers.push(loadProjectFilesInDir(dir, hostApi))
  }

  // Layer 4: .opencode configs. V1 retains its historical cwd-first walk,
  // home-dir and OPENCODE_CONFIG_DIR order; V2 applies parent-first layers.
  if (hostApi === "v2") {
    // V2 discovers ancestors through filesystem root, and all .opencode
    // layers come after direct configs, parent first / nearest last.
    const dirs = walkUp({ start: cwd, targets: [".opencode"], predicate: dirExists }).reverse()
    const extra = process.env.OPENCODE_CONFIG_DIR
    if (extra && dirExists(extra)) layers.push(loadProjectFilesInDir(extra, hostApi))
    for (const dir of dirs) layers.push(loadProjectFilesInDir(dir, hostApi))
  } else {
    for (const dir of dotOpencodeDirs(cwd, worktree)) {
      layers.push(loadProjectFilesInDir(dir))
    }
  }

  return layers
}

/** The on-disk config, with host-specific MCP merging in precedence order. */
export function loadMergedOpencodeConfig(cwd: string, hostApi: McpHostApi = "v1"): Record<string, unknown> {
  let merged: Record<string, unknown> = {}
  for (const layer of opencodeConfigLayers(cwd, hostApi)) merged = mergeConfigLayer(merged, layer, hostApi)
  return merged
}

/**
 * Merge opencode's MCP config layers (see `opencodeConfigLayers`), apply the
 * opencode runtime-status overlay, and hash the result. Split out of
 * `bridgeOpencodeMcp` so read-only callers (startup diagnostics) can inspect
 * what would be bridged without translating servers or writing a scratch
 * config file.
 *
 * When `stateDir` is provided, bearer-token freshness keys from
 * `mcp-auth.json` are folded into the hash so token rotation forces a
 * process respawn even when the on-disk opencode config is unchanged.
 */
export function mergeOpencodeMcp(
  cwd: string,
  runtimeStatus?: RuntimeMcpStatus,
  hostApi: McpHostApi = "v1",
  auth?: McpBridgeAuthOptions,
): MergedMcp {
  let merged: Record<string, OpencodeServer> = {}
  for (const layer of opencodeConfigLayers(cwd, hostApi)) {
    const servers = extractMcpBlock(layer)
    merged = hostApi === "v2" ? { ...merged, ...servers } : mergeMcp(merged, servers)
  }

  // Layer 5: opencode runtime overlay. opencode's `/mcps` UI toggle calls
  // `mcp.connect()` / `mcp.disconnect()` which only mutate in-memory state,
  // never the on-disk config. Without this overlay the bridge can't see
  // those toggles and claude misses servers the user just enabled.
  if (runtimeStatus) {
    for (const name of Object.keys(merged)) {
      const status = runtimeStatus[name]
      if (status === undefined) continue
      // `pending` is opencode 2 saying "still connecting", which is not a
      // decision to mirror. Forcing `enabled: false` here is what dropped a
      // late-connecting server from the first spawn of a conversation, and a
      // reused process keeps the config it was spawned with. Leave the disk
      // value, exactly as a missing entry does; `getRuntimeMcpStatus` gives
      // the host a bounded moment to decide before it gets here.
      if (status === MCP_PENDING_STATUS) continue
      const existing = merged[name]
      const base =
        existing && typeof existing === "object"
          ? (existing as Record<string, unknown>)
          : {}
      merged[name] = { ...base, enabled: status === "connected" } as OpencodeServer
    }
  }

  // Compute the set of enabled server names BEFORE exclusion so callers can
  // tell whether a tool ID like `slack_conversations_add_message` came from
  // an opencode MCP server (vs a built-in tool that happens to contain `_`).
  const enabledServerNames: string[] = []
  for (const [name, spec] of Object.entries(merged)) {
    if (!spec || typeof spec !== "object") continue
    const enabled = (spec as { enabled?: unknown }).enabled
    if (enabled === false) continue
    enabledServerNames.push(name)
  }

  // Hash the pre-exclusion merged block so the hot-reload detector picks up
  // upstream config changes even when every server is excluded.
  //
  // With `bridgeMcpOauthTokens` on, also fold in a freshness key per server
  // that got a token. The token lives in opencode's own store rather than in
  // opencode.json, so a rotation leaves the config hash unchanged, nothing
  // respawns, and the long-lived child keeps a credential that has died. The
  // key is the token's EXPIRY and never anything derived from the token
  // itself (`buildFreshnessKey`), because this hash is logged and compared by
  // the hot-reload diff.
  //
  // With the option off, which is the default, nothing below runs and the
  // hash is byte-identical to every release before this one.
  const mergedBody = JSON.stringify({ mcpServers: merged }, null, 2)
  const hasher = crypto.createHash("sha256").update(mergedBody)

  const authContext = bearerAuthContext(auth)
  if (authContext) {
    for (const [name, spec] of Object.entries(merged)) {
      if (!spec || typeof spec !== "object") continue
      const server = spec as Record<string, unknown>
      if (server.type !== "remote" || typeof server.url !== "string") continue
      const lookup = selectBearerToken(authContext.store, name, server.url)
      if (lookup.token === null) continue
      hasher.update(`\x00bearer:${name}:${buildFreshnessKey(lookup.expiresAt)}`)
    }
  }

  const hash = hasher.digest("hex").slice(0, 12)

  return { servers: merged, enabledServerNames, hash }
}

/** Write the translated config (if any) and shape `bridgeOpencodeMcp`'s result. */
function finishBridge(input: {
  servers: Record<string, unknown>
  bridgedServerNames: string[]
  allEnabledServerNames: string[]
  hash: string
  excludeServers?: ReadonlySet<string>
}): BridgedMcp | null {
  const { servers, bridgedServerNames, allEnabledServerNames, hash, excludeServers } =
    input

  if (Object.keys(servers).length === 0) {
    const allEnabledServersExcluded =
      excludeServers &&
      allEnabledServerNames.length > 0 &&
      allEnabledServerNames.every((name) => excludeServers.has(name))

    if (!allEnabledServersExcluded) return null

    return {
      path: "",
      hash,
      serverNames: [],
      allEnabledServerNames,
    }
  }

  const body = JSON.stringify({ mcpServers: servers }, null, 2)
  // Content-addressed on purpose. `hash` covers the merged opencode config and
  // NOT `excludeServers`, so two calls that differ only in exclusions share it,
  // and the file is written only when absent. Naming the file after `hash`
  // alone therefore let the first writer win: the hot-reload probe runs first
  // with no exclusions, so the spawn's own exclusions never reached disk and a
  // server being routed through the proxy stayed in the bridged config as well,
  // reachable by both routes. That is the double execution this whole option
  // exists to prevent. The returned `hash` is unchanged, because drift
  // detection still wants to track the config rather than the exclusions.
  const bodyDigest = crypto
    .createHash("sha256")
    .update(body)
    .digest("hex")
    .slice(0, 12)
  const outPath = path.join(
    pluginTmpDir(),
    `mcp-${bodyDigest}.json`,
  )
  try {
    if (!fileExists(outPath)) {
      fs.writeFileSync(outPath, body, { encoding: "utf8", mode: 0o600 })
    }
  } catch (e) {
    log.warn("failed to write bridged MCP config", {
      error: e instanceof Error ? e.message : String(e),
    })
    return null
  }

  log.info("bridged opencode MCP config", {
    target: outPath,
    hash,
    servers: bridgedServerNames,
    excluded: excludeServers ? Array.from(excludeServers) : [],
  })
  return {
    path: outPath,
    hash,
    serverNames: bridgedServerNames,
    allEnabledServerNames,
  }
}

// Internal helpers exported for tests only.
export const __test = {
  deepMerge,
  mergeMcp,
  translateServer,
  substituteEnvPlaceholders,
  detectWorktree,
  loadGlobalConfig,
  loadProjectFilesInDir,
  dotOpencodeDirs,
  extractMcpBlock,
}
