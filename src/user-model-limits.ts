/**
 * A `limit` the operator sets on a model this plugin registers
 * (`provider.claude-code.models.<id>.limit`), applied on top of the built-in
 * catalog and the CLI catalog's window (issue #206, h #g336).
 *
 * Only `limit` is taken from the entry. Its `cost`, `name` and every other
 * field stay the plugin's, so prices and the `(N×)` labels never change. A
 * partial limit (only `context`, say) keeps the other fields from the model it
 * lands on, which is how opencode 2 merges a config limit itself
 * (`N.limit = {...N.limit, ...U.limit}`, read out of 2.5.1).
 *
 * A value that is not a positive whole number is dropped with one WARN per
 * model and field per process, never thrown: a config hook that throws
 * unregisters the whole provider (h #g163).
 *
 * Imports only the logger, so both entrypoints can read it.
 */
import { log } from "./logger.js"

/** The limit fields both majors know: `input` is optional on both. */
export const USER_LIMIT_FIELDS = ["context", "input", "output"] as const
export type UserLimitField = (typeof USER_LIMIT_FIELDS)[number]
export type UserModelLimit = Partial<Record<UserLimitField, number>>

export interface ModelLimit {
  context: number
  input?: number
  output: number
}

const warned = new Set<string>()
let applied = new Map<string, UserModelLimit>()

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function warnInvalid(model: string, field: UserLimitField | "limit"): void {
  const key = `${model}\0${field}`
  if (warned.has(key)) return
  warned.add(key)
  log.warn("ignoring a model limit that is not a positive whole number", { model, field })
}

/**
 * The valid limit fields a user model entry sets, or undefined when it sets
 * none. `model` is the entry's own key, named in the WARN.
 */
export function readUserModelLimit(entry: unknown, model: string): UserModelLimit | undefined {
  if (!isRecord(entry) || entry.limit === undefined) return undefined
  if (!isRecord(entry.limit)) {
    warnInvalid(model, "limit")
    return undefined
  }
  const limit: UserModelLimit = {}
  for (const field of USER_LIMIT_FIELDS) {
    const value = entry.limit[field]
    if (value === undefined) continue
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) limit[field] = value
    else warnInvalid(model, field)
  }
  return Object.keys(limit).length > 0 ? limit : undefined
}

/**
 * `limit` with the user's fields on top, for the registered model `modelId`
 * (`id`, or `id@account` on an account provider). The user entry is looked up
 * by the bare id first and the registered id second, the same precedence the
 * rest of the entry has always been matched with. Returns `limit` itself when
 * the user set nothing for the model.
 */
export function withUserModelLimit(
  limit: ModelLimit,
  entries: Record<string, unknown> | undefined,
  id: string,
  modelId: string = id,
): ModelLimit {
  if (!entries) return limit
  const key = entries[id] != null ? id : modelId
  const user = readUserModelLimit(entries[key], key)
  if (!user) return limit
  applied.set(modelId, user)
  return { ...limit, ...user }
}

/**
 * Forget what the previous registration applied, at the start of a new one
 * (V1's config hook, each run of V2's provider transform), so the doctor never
 * lists a limit the operator has since removed.
 */
export function beginUserModelLimitPass(): void {
  applied = new Map()
}

/** What the last registration applied, by registered model id, for the doctor. */
export function snapshotUserModelLimits(): ReadonlyMap<string, UserModelLimit> {
  return new Map(applied)
}

/** Test seam. */
export function _resetUserModelLimitsForTests(): void {
  warned.clear()
  applied = new Map()
}
