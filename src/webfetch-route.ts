/**
 * Who opens web pages for Claude on an opencode without a `webfetch` tool
 * (h #g366).
 *
 * `WebFetch` is proxied by default, and proxying it puts Claude's own WebFetch
 * on `--disallowedTools`. opencode's `dev` branch dropped the standalone tool
 * on 2026-12-23 (anomalyco/opencode#75741) and kept the `webfetch` permission,
 * which Code Mode's `fetch` asks. There the proxied def would call a tool that
 * does not exist while Claude's own was off, so nothing could open a page.
 *
 * Two questions, asked of the host and never of its version, because the tool
 * was removed and put back once before:
 *
 *  - **Does this opencode have the tool?** Read off its tool REGISTRY. The
 *    list of tools a turn hands the model cannot say it: opencode leaves
 *    `webfetch` out of that one for an agent that may not use it, and under
 *    full Code Mode for every agent. The registry changes for neither
 *    (measured on 2.6.7 and `dev` 16cf4bee, both ways round).
 *  - **May Claude's own WebFetch stand in?** It never asks opencode, so only
 *    where opencode would have allowed every page without asking: the rules
 *    that agent runs under are a plain `allow`, which is opencode's default.
 *
 * A single denied URL keeps the tool off too. opencode matches its pattern
 * against the whole URL and Claude's `WebFetch(domain:...)` against a host, so
 * a rule carried over would deny something else than the operator wrote.
 *
 * Pure apart from the remembered route and the WARN, never throws.
 */
import { log } from "./logger.js"
import { wildcardMatch } from "./read-rules.js"

import type { PermissionEffect, PermissionRule } from "./runtime-status.js"

/** The opencode permission both its tool and Code Mode's `fetch` ask for. */
const WEBFETCH_ACTION = "webfetch"

/**
 * Built-ins that show the registry is loaded: `read` on both majors, `shell`
 * on opencode 2 and `bash` on 1.x. A list with none of them says nothing about
 * what this opencode has.
 */
const REGISTRY_WITNESSES: ReadonlySet<string> = new Set(["read", "shell", "bash"])

/**
 * Whether opencode's own tool registry answered and has no `webfetch`. A
 * lookup that failed, or a list without a single known built-in, is not that
 * answer: the proxied tool then stays as it was.
 */
export function hostLacksWebfetch(items: readonly { id: string }[] | undefined): boolean {
  if (!items?.some((item) => REGISTRY_WITNESSES.has(item.id))) return false
  return !items.some((item) => item.id === WEBFETCH_ACTION)
}

/** opencode's `isUniversalPattern`: a resource that matches everything. */
const UNIVERSAL_RESOURCE = /^\*+(?: \*)?$/

/**
 * Every effect opencode could answer for some resource of `action`, folded the
 * way its own `reachableEffects` does it: no rule is an `ask`, a rule for
 * everything replaces what came before it, any other rule adds its effect.
 */
export function reachableEffects(
  rules: readonly PermissionRule[],
  action: string,
): ReadonlySet<PermissionEffect> {
  let effects = new Set<PermissionEffect>(["ask"])
  for (const rule of rules) {
    if (!wildcardMatch(action, rule.action)) continue
    if (UNIVERSAL_RESOURCE.test(rule.resource)) effects = new Set([rule.effect])
    else effects.add(rule.effect)
  }
  return effects
}

/** The policy actions that can refuse a tool call or force a prompt for it. */
const LIMITING_POLICY_ACTIONS: ReadonlySet<unknown> = new Set(["tool.use", "experimental.tool.auto"])

/**
 * Whether a `policies` entry in opencode 2's config can limit a page fetch.
 * They sit above the permission rules and are not part of an agent's. The
 * resource is a pattern over `webfetch:<url>`, so anything whose literal start
 * fits that counts, a wider pattern such as `*` included.
 */
export function policiesLimitWebfetch(layers: readonly Record<string, unknown>[]): boolean {
  return layers.some(({ policies, experimental }) =>
    // `experimental.policies` is the older place, which opencode still reads.
    [policies, (experimental as { policies?: unknown } | null | undefined)?.policies].some(
      (list) => Array.isArray(list) && list.some(limitsWebfetch),
    ),
  )
}

function limitsWebfetch(policy: unknown): boolean {
  if (typeof policy !== "object" || policy === null) return false
  const { action, resource, effect } = policy as Record<string, unknown>
  if (effect !== "deny" || !LIMITING_POLICY_ACTIONS.has(action)) return false
  if (typeof resource !== "string") return true
  const literal = resource.split(/[*?]/, 1)[0]
  return `${WEBFETCH_ACTION}:`.startsWith(literal) || literal.startsWith(`${WEBFETCH_ACTION}:`)
}

/** Why neither tool opens pages, as the kebab token a log line can carry. */
export type WebfetchOffReason = "denied" | "asks" | "some-urls" | "policy" | "unreadable"

/** What an opencode without `webfetch` leaves Claude with. */
export type WebfetchRoute =
  | { by: "claude" }
  | { by: "nobody"; reason: WebfetchOffReason }

/**
 * Whether Claude's own WebFetch may open pages in opencode's place. `rules`
 * are the ones the turn's agent and session run under, in opencode's order;
 * undefined means opencode did not say, which is never a permission.
 */
export function resolveWebfetchRoute(input: {
  rules: readonly PermissionRule[] | undefined
  layers: readonly Record<string, unknown>[]
}): WebfetchRoute {
  if (!input.rules) return { by: "nobody", reason: "unreadable" }
  const effects = reachableEffects(input.rules, WEBFETCH_ACTION)
  if (effects.size > 1) return { by: "nobody", reason: "some-urls" }
  if (effects.has("deny")) return { by: "nobody", reason: "denied" }
  if (effects.has("ask")) return { by: "nobody", reason: "asks" }
  if (policiesLimitWebfetch(input.layers)) return { by: "nobody", reason: "policy" }
  return { by: "claude" }
}

let lastRoute: WebfetchRoute | undefined
let warnedNotAllowed = false
let warnedUnreadable = false

/**
 * Remember what the last spawn decided, for the doctor, and say once per
 * process that Claude's own tool stays off. `undefined` is an opencode that has
 * the tool, where there is nothing to say.
 */
export function noteWebfetchRoute(route: WebfetchRoute | undefined): void {
  lastRoute = route
  if (route?.by !== "nobody") return
  if (route.reason === "unreadable") {
    if (warnedUnreadable) return
    warnedUnreadable = true
    log.warn(
      "this opencode has no webfetch tool, and Claude's own WebFetch stays off because opencode's webfetch permission could not be read (/claude-code-doctor has the detail)",
      { reason: route.reason },
    )
    return
  }
  if (warnedNotAllowed) return
  warnedNotAllowed = true
  log.warn(
    "this opencode has no webfetch tool, and Claude's own WebFetch stays off because opencode's webfetch permission is not a plain allow (/claude-code-doctor has the detail)",
    { reason: route.reason },
  )
}

/** What the last spawn decided, for the doctor. */
export function snapshotWebfetchRoute(): WebfetchRoute | undefined {
  return lastRoute
}

/** Test-only. */
export function _resetWebfetchRoute(): void {
  lastRoute = undefined
  warnedNotAllowed = false
  warnedUnreadable = false
}
