/**
 * The plugin's accounts in opencode-quota: one `claude-code.json` in Quota's
 * external sources folder, in its version 1 format, rewritten from the usage
 * record (`src/account-usage.ts`) shortly after every store write and once at
 * startup (`configureQuotaSource`, from both entrypoints), so Quota's sidebar,
 * status line, `/quota`, Desktop, CLI and export list every account's windows
 * beside its other providers. On by default; `publishToOpencodeQuota: false`
 * stops it and removes the file (`resolvePublishToOpencodeQuota`).
 *
 * ## The folder
 *
 * `<XDG_STATE_HOME, trimmed, or ~/.local/state>/opencode/opencode-quota/sources`,
 * resolved the way Quota resolves it. Quota creates it when it runs, so its
 * existence is the sign Quota is installed: while it is absent nothing is
 * written, and nothing here ever creates it or any parent. A write goes to
 * `claude-code.json.<pid>.tmp`, `0600`, renamed over the file; the temp name
 * must not end in `.json`, or Quota would read it as a source of its own.
 * Nothing is ever written over a file this plugin did not publish (`mayReplace`):
 * Quota's own docs use `claude-code.json` for a hand-written or scripted
 * source, so another publisher's file, one that does not parse, a symlink or
 * anything that is not a regular file is left alone, and the group stays
 * theirs until they remove it.
 *
 * ## When
 *
 * The store writes from the stream parser (`rate_limit_event`, a limit reply,
 * a login date) and from the end of a turn (a noted mark), so a write's
 * publish never runs there: the listener keeps the newest record and one
 * `unref`'d timer publishes it `QUOTA_PUBLISH_DELAY_MS` later, every write of
 * that stretch in one file write. Startup publishes at once, because it is no
 * turn and an unchanged account list writes nothing.
 *
 * ## What the file says
 *
 * One account per plugin account with at least one row, named by its
 * title-cased name (`Eng`, the same words as its provider name, without the
 * plan tier) and by the opencode provider that serves it, so Quota marks the
 * account behind the session's model: `claude-code-<name>` with an `accounts`
 * list configured, and plain `claude-code` for `default` on a single-account
 * install. One row per current window, labelled as in `WINDOW_ROWS`, except
 * that `Extra weekly` has a row only while it is under pressure (refused, paid
 * from extra usage, or at `WARNING_PERCENT` used or more), the rule the
 * sidebar shows it by: at an ordinary level it read as a second weekly limit.
 * The file is rebuilt whole on every write, so the first reading back below
 * that drops the row, and Quota drops it at the reset in any case. A window
 * Claude refused, or serves from paid extra usage, is 0% left whatever number
 * it carries: the plan's share is gone either way. Any other is 100 minus the
 * store's percent, and one with no number has no row, because unknown is not
 * full. A row carries its reading's own observation time and expires at the
 * window's reset, or `UNTIMED_READING_TTL_MS` after the reading when no reset
 * is known; Quota caps every row at eight days after it.
 *
 * Quota throws the whole file away for one invalid account or row, so a name
 * its rules refuse is skipped here instead: the store allows account names up
 * to 64 characters or starting with `-` or `_`, and `-` in a window name. Ids
 * are the plugin's own names and the order is fixed, so Quota's hide, rename
 * and order settings stay on the same rows across rewrites.
 *
 * Account names, window labels, percentages and times, and nothing else: no
 * token, email, organization, plan tier or path.
 *
 * Server-only: `src/index.ts` and `src/v2.ts` import it, and the TUI bundle
 * imports neither. Every function here is silent and never throws: a failed
 * publish leaves the turn, the usage record and the sidebar as they were, and
 * shows in Quota as a stale or missing group.
 */
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import {
  UNTIMED_READING_TTL_MS,
  isPlanWindowSpent,
  isReadingCurrent,
  setAccountUsageWriteListener,
  snapshotAccountUsage,
  usagePercent,
  type AccountUsage,
  type WindowUsage,
} from "./account-usage.js"
import { WARNING_PERCENT } from "./account-sidebar.js"
import { BASE_PROVIDER_ID, DEFAULT_ACCOUNT, accountProviderId, titleizeAccount } from "./accounts.js"

/** `publishToOpencodeQuota` when it is not a boolean. */
export const DEFAULT_PUBLISH_TO_OPENCODE_QUOTA = true

/** The file in Quota's folder; Quota reads it as the source `claude-code`. */
export const QUOTA_SOURCE_FILE = "claude-code.json"

const SOURCE_LABEL = "Claude Code"

/** Quota's own cap on a source file: a larger one is not one this plugin wrote. */
const MAX_SOURCE_BYTES = 128 * 1024

/**
 * How long after a usage store write its publish runs: off the stream parser's
 * handler and the end of a turn, and one file write for every store write in
 * between. Well inside the minute Quota's retry wait looks back over.
 */
export const QUOTA_PUBLISH_DELAY_MS = 250

/** Quota's own rules for an account id and a row id. */
const ACCOUNT_ID = /^[a-z0-9][a-z0-9_-]{0,47}$/
const ROW_ID = /^[a-z0-9_]{1,48}$/

/** The Quota window kinds these rows use, out of the ones Quota accepts. */
type QuotaWindow = "five_hour" | "week"

/**
 * The windows the CLI names, in the order the rows are listed, with each
 * row's label and Quota window kind, and `onlyUnderPressure` for one that has
 * a row only while `isUnderPressure`. Any other window follows them by name,
 * labelled with its own name, as the sidebar shows it.
 */
const WINDOW_ROWS: ReadonlyArray<{ window: string; label: string; kind?: QuotaWindow; onlyUnderPressure?: true }> = [
  { window: "five_hour", label: "5h", kind: "five_hour" },
  { window: "seven_day", label: "Weekly", kind: "week" },
  { window: "seven_day_opus", label: "Opus weekly", kind: "week" },
  { window: "seven_day_sonnet", label: "Sonnet weekly", kind: "week" },
  { window: "seven_day_overage_included", label: "Extra weekly", kind: "week", onlyUnderPressure: true },
  { window: "overage", label: "Extra" },
  { window: "unknown", label: "Usage limit" },
]

export interface QuotaSourceRow {
  id: string
  label: string
  window?: QuotaWindow
  percentRemaining: number
  observedAt: string
  resetsAt?: string
  expiresAt?: string
}

export interface QuotaSourceAccount {
  id: string
  label: string
  opencodeProviderId: string
  rows: QuotaSourceRow[]
}

export interface QuotaSource {
  version: 1
  label: string
  updatedAt: string
  accounts: QuotaSourceAccount[]
}

let dirOverride: string | null = null
let pending: { usage: AccountUsage; namedAccounts: boolean; timer: ReturnType<typeof setTimeout> } | null = null

/** `publishToOpencodeQuota`: a boolean as given, anything else the default. */
export function resolvePublishToOpencodeQuota(value: unknown): boolean {
  return typeof value === "boolean" ? value : DEFAULT_PUBLISH_TO_OPENCODE_QUOTA
}

/** Quota's external sources folder, which only Quota creates. */
export function quotaSourcesDir(): string {
  if (dirOverride) return dirOverride
  const stateRoot = process.env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state")
  return join(stateRoot, "opencode", "opencode-quota", "sources")
}

const iso = (ms: number) => new Date(ms).toISOString()

const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function windowRank(window: string): number {
  const index = WINDOW_ROWS.findIndex((row) => row.window === window)
  return index === -1 ? WINDOW_ROWS.length : index
}

/** What is left of a window in percent, to the store's one decimal, or undefined when unknown. */
function percentRemaining(entry: WindowUsage): number | undefined {
  if (isPlanWindowSpent(entry)) return 0
  if (entry.utilization === null) return undefined
  const left = Math.round((100 - usagePercent(entry.utilization)) * 10) / 10
  return Math.min(100, Math.max(0, left))
}

/** Refused, paid from extra usage, or at `WARNING_PERCENT` used or more: the sidebar's `limited` and `warning`. */
function isUnderPressure(entry: WindowUsage): boolean {
  return isPlanWindowSpent(entry) || (entry.utilization !== null && usagePercent(entry.utilization) >= WARNING_PERCENT)
}

function sourceRow(window: string, entry: WindowUsage, now: number): QuotaSourceRow | undefined {
  if (!ROW_ID.test(window) || !isReadingCurrent(entry, now)) return undefined
  const known = WINDOW_ROWS.find((row) => row.window === window)
  if (known?.onlyUnderPressure && !isUnderPressure(entry)) return undefined
  const percent = percentRemaining(entry)
  if (percent === undefined) return undefined
  return {
    id: window,
    label: known?.label ?? window.replace(/_/g, " "),
    ...(known?.kind ? { window: known.kind } : {}),
    percentRemaining: percent,
    observedAt: iso(entry.observedAt),
    ...(entry.resetsAt === undefined
      ? { expiresAt: iso(entry.observedAt + UNTIMED_READING_TTL_MS) }
      : { resetsAt: iso(entry.resetsAt) }),
  }
}

/** The provider that serves an account: on a single-account install, `default` is plain `claude-code`. */
function opencodeProviderId(account: string, namedAccounts: boolean): string {
  return !namedAccounts && account === DEFAULT_ACCOUNT ? BASE_PROVIDER_ID : accountProviderId(account)
}

/**
 * The version 1 document for a usage record. `namedAccounts` is whether an
 * `accounts` list is configured, which decides the provider `default` maps to.
 */
export function buildQuotaSource(
  usage: AccountUsage,
  namedAccounts: boolean,
  now: number = Date.now(),
): QuotaSource {
  const accounts: QuotaSourceAccount[] = []
  const names = [...usage.keys()].filter((account) => ACCOUNT_ID.test(account)).sort(byName)
  for (const account of names) {
    const windows = [...(usage.get(account) ?? [])].sort(
      ([a], [b]) => windowRank(a) - windowRank(b) || byName(a, b),
    )
    const rows: QuotaSourceRow[] = []
    for (const [window, entry] of windows) {
      const row = sourceRow(window, entry, now)
      if (row) rows.push(row)
    }
    if (rows.length === 0) continue
    accounts.push({
      id: account,
      label: titleizeAccount(account),
      opencodeProviderId: opencodeProviderId(account, namedAccounts),
      rows,
    })
  }
  return { version: 1, label: SOURCE_LABEL, updatedAt: iso(now), accounts }
}

/**
 * Rewrite the file from a usage record, when Quota's folder exists and the
 * file is absent or one this plugin published. Returns whether it was written;
 * false when the folder is absent, another publisher's file is there, or the
 * write failed.
 */
export function publishQuotaSource(
  usage: AccountUsage,
  namedAccounts: boolean,
  now: number = Date.now(),
): boolean {
  const dir = quotaSourcesDir()
  const file = join(dir, QUOTA_SOURCE_FILE)
  const tmp = `${file}.${process.pid}.tmp`
  try {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false
    if (!mayReplace(file)) return false
    writeFileSync(tmp, JSON.stringify(buildQuotaSource(usage, namedAccounts, now)), { mode: 0o600 })
    renameSync(tmp, file)
    return true
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // Nothing more to undo: the folder itself is Quota's.
    }
    return false
  }
}

/**
 * Whether a `claude-code.json` is one this plugin published: every account
 * names one of its providers. Quota's own docs use the same file name for a
 * hand-written Claude Code source, which must survive the option turning off.
 */
function isOwnSource(text: string): boolean {
  const doc: unknown = JSON.parse(text)
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return false
  const accounts = (doc as { accounts?: unknown }).accounts
  return (
    Array.isArray(accounts) &&
    accounts.every((account: { opencodeProviderId?: unknown } | null) => {
      const id = account?.opencodeProviderId
      return id === BASE_PROVIDER_ID || (typeof id === "string" && id.startsWith(`${BASE_PROVIDER_ID}-`))
    })
  )
}

/**
 * Whether a publish may rename over `file`: there is none, or it is a regular
 * file this plugin published (`isOwnSource`). Anything else stays, a file
 * that does not parse included: this plugin's writes are atomic, so a broken
 * file is never one of its own.
 */
function mayReplace(file: string): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return true
  if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return false
  try {
    return isOwnSource(readFileSync(file, "utf8"))
  } catch {
    return false
  }
}

/**
 * Delete the file a publish left, and only that: a `claude-code.json` another
 * publisher wrote stays. Returns whether none of ours is left; a missing file
 * counts.
 */
export function removeQuotaSource(): boolean {
  const file = join(quotaSourcesDir(), QUOTA_SOURCE_FILE)
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })) return true
    if (!mayReplace(file)) return false
    rmSync(file, { force: true })
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT"
  }
}

/** Publish the record the last store write left, if one is waiting. Never throws. */
function flushPending(): boolean {
  const job = pending
  pending = null
  if (!job) return false
  clearTimeout(job.timer)
  try {
    return publishQuotaSource(job.usage, job.namedAccounts)
  } catch {
    return false
  }
}

/** Keep the newest record and publish it once, `QUOTA_PUBLISH_DELAY_MS` after the first write waiting. */
function schedulePublish(usage: AccountUsage, namedAccounts: boolean): void {
  if (pending) {
    pending.usage = usage
    pending.namedAccounts = namedAccounts
    return
  }
  const timer = setTimeout(flushPending, QUOTA_PUBLISH_DELAY_MS)
  timer.unref?.()
  pending = { usage, namedAccounts, timer }
}

function cancelPending(): void {
  if (pending) clearTimeout(pending.timer)
  pending = null
}

/**
 * Start or stop the accounts in opencode-quota for this process, at each
 * startup on both majors, before the account list is registered so that
 * registration's own write publishes with these settings. On, every store
 * write republishes a moment later (`schedulePublish`), and the record is
 * published once now, because an unchanged account list writes nothing. Off,
 * nothing republishes, a publish still waiting is dropped, and a file this
 * plugin published is removed. `accounts` is `resolveAccounts`' answer: a
 * list exactly when an `accounts` list is configured, which decides whether
 * `default` is served by `claude-code-default` or plain `claude-code`.
 */
export function configureQuotaSource(accounts: readonly string[] | null | undefined, publish: boolean): void {
  cancelPending()
  if (!publish) {
    setAccountUsageWriteListener(null)
    removeQuotaSource()
    return
  }
  const namedAccounts = Array.isArray(accounts)
  setAccountUsageWriteListener((usage) => schedulePublish(usage, namedAccounts))
  publishQuotaSource(snapshotAccountUsage(), namedAccounts)
}

/** Test-only. Points the publisher at another folder, null restoring Quota's, and drops a waiting publish. */
export function _setQuotaSourcesDirForTests(dir: string | null): void {
  dirOverride = dir
  cancelPending()
}

/** Test-only. Runs a waiting publish now; returns whether one ran and wrote. */
export function _flushQuotaSourceForTests(): boolean {
  return flushPending()
}

/** Test-only. Whether a store write left a publish waiting. */
export function _quotaSourcePublishPendingForTests(): boolean {
  return pending !== null
}
