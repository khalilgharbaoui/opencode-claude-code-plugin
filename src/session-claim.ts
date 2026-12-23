import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { log } from "./logger.js"

/**
 * One Claude Code turn per opencode session across every opencode process on
 * this machine (h #g353).
 *
 * opencode 2's background service resumes, when it starts, every session whose
 * database row says an execution was running (`session_v2.time_suspended`),
 * minus the ones running in ITS OWN process (`SessionRestart`'s
 * `resumeSuspendedSessions`, read out of 2.5.1). That mark is a bare timestamp
 * with no owner, so a session another opencode server is still running looks
 * exactly like one a crash abandoned. Measured on 2026-11-26: a service started
 * at 21:50:51 sent "The server restarted while you were working" into 16
 * sessions, and a `general` subagent whose turn was still running under its
 * pane's own server got a second `claude` from the service's plugin; the
 * database holds both copies' steps interleaved for eight minutes.
 *
 * The plugin cannot stop opencode from asking, but it can refuse to start a
 * second `claude` for a session whose turn another live process is running.
 * That is this module: a lock file per opencode session under
 * `$XDG_STATE_HOME/opencode-claude-code-plugin/session-claims/`, created
 * atomically (`link` of a finished temp file, so a reader never sees half of
 * one) and naming the process that holds it by pid AND process start time, so a
 * dead process or a reused pid never holds a session. No clock decides
 * anything: a process that crashed or was SIGKILLed is dead, a machine that
 * slept wakes up with its processes and their claims as they were.
 *
 * A claim is HELD while this process has the session's Claude turn in flight
 * (a turn streaming, parked in a proxied call, or waiting on a plan-mode
 * answer), plus the short stretch from the prologue to the child's first
 * write. Between turns nothing is held, so the session can be continued from
 * any opencode process, as it always could. Who served the session last is
 * kept in a second file (`<session>.owner`), and a process that finds another
 * one there stops its own idle `claude` for the session before resuming from
 * the record (h #g269's handover, across processes), because that child's
 * conversation is missing whatever the other process added.
 */

/** Leads the note a refused turn writes; registered in `PLUGIN_NOTE_MARKERS`. */
export const SESSION_ELSEWHERE_MARKER = "▌ **running elsewhere:**"

/** How long a claim taken in the prologue holds before a stream attaches to it. */
export const CLAIM_PENDING_HOLD_MS = 60_000

/**
 * A safety bound on a stream's hold. A step is never this long (a long turn is
 * many steps, and between them the in-flight turn holds the claim); this exists
 * only so a turn whose teardown never ran cannot hold a session until the
 * process exits.
 */
export const CLAIM_ATTACHED_HOLD_MS = 2 * 60 * 60 * 1000

/** How often a process with claims re-checks whether it still needs them. */
export const CLAIM_SWEEP_MS = 15_000

/** Two readings of one process's start time within this are the same process. */
export const START_TOLERANCE_MS = 2_000

/** An owner marker untouched this long is removed by the first claim of a process. */
export const OWNER_MARKER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

/** What a claim file says. */
export interface ClaimRecord {
  pid: number
  /** The holding process's start time, ms since the epoch, when it could be read. */
  start?: number
  /** When the claim was taken. */
  at: number
}

export type SessionClaimResult =
  | {
      ok: true
      /** Another process served this session since this one last did. */
      servedElsewhere: boolean
    }
  | { ok: false; holder: ClaimRecord }

/** How the liveness of another process is read; replaceable in tests. */
export interface ProcessProbe {
  /** `dead` covers a pid that is gone and one that belongs to another user. */
  alive(pid: number): "alive" | "dead"
  startMs(pid: number): Promise<number | undefined>
}

interface OwnedClaim {
  pendingUntil: number
  attached: number
  attachedUntil: number
}

/**
 * Shared by every copy of the plugin a process loads (h #g268), because a
 * claim belongs to the PROCESS: two copies are one pid, and only the last one
 * to need a session may let it go. The shape may only grow.
 */
interface ClaimRegistry {
  owned: Map<string, OwnedClaim>
  busyChecks: Set<(sessionID: string) => boolean>
  sweeper?: ReturnType<typeof setInterval>
  exitHooked?: boolean
  swept?: boolean
}

const REGISTRY_KEY = Symbol.for("opencode-claude-code-plugin.session-claims.v1")

function registry(): ClaimRegistry {
  const host = globalThis as Record<symbol, unknown>
  let found = host[REGISTRY_KEY] as ClaimRegistry | undefined
  if (!found) {
    found = { owned: new Map(), busyChecks: new Set() }
    host[REGISTRY_KEY] = found
  }
  return found
}

let dirOverride: string | null = null
let probeOverride: ProcessProbe | null = null
let selfStart: Promise<number | undefined> | null = null

/**
 * When this module was loaded, as a fallback for this process's own start time
 * where it cannot be read from the system. Taken once, at load, because
 * `process.uptime()` stops while the machine sleeps and a reading taken after a
 * sleep would be wrong by its length.
 */
const LOAD_ESTIMATE = Date.now() - Math.round(process.uptime() * 1000)

export function sessionClaimDir(): string {
  if (dirOverride) return dirOverride
  const stateRoot = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state")
  return join(stateRoot, "opencode-claude-code-plugin", "session-claims")
}

/** A file name for a session id: the id itself when it is a plain token, else a hash. */
function fileStem(sessionID: string): string {
  if (/^[A-Za-z0-9_-]{1,160}$/.test(sessionID)) return sessionID
  return `h-${createHash("sha256").update(sessionID).digest("hex").slice(0, 40)}`
}

function lockPath(sessionID: string): string {
  return join(sessionClaimDir(), `${fileStem(sessionID)}.lock`)
}

function ownerPath(sessionID: string): string {
  return join(sessionClaimDir(), `${fileStem(sessionID)}.owner`)
}

function isClaimRecord(value: unknown): value is ClaimRecord {
  const record = value as ClaimRecord | null
  return (
    !!record &&
    Number.isInteger(record.pid) &&
    record.pid > 0 &&
    typeof record.at === "number" &&
    (record.start === undefined || typeof record.start === "number")
  )
}

function readRecord(file: string): ClaimRecord | "missing" | "unreadable" {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable"
  }
  try {
    const parsed = JSON.parse(text)
    return isClaimRecord(parsed) ? parsed : "unreadable"
  } catch {
    return "unreadable"
  }
}

// ---------------------------------------------------------------------------
// Process liveness
// ---------------------------------------------------------------------------

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/**
 * `ps -o lstart=` under the C locale: `Wed Dec 23 02:37:00 2026`, local time,
 * the day space-padded. Parsed by hand rather than through `Date`, whose
 * reading of this shape is not specified.
 */
export function parsePsStart(text: string): number | undefined {
  const fields = text.trim().split(/\s+/)
  if (fields.length !== 5) return undefined
  const month = MONTHS.indexOf(fields[1]!)
  const day = Number(fields[2])
  const clock = fields[3]!.split(":").map(Number)
  const year = Number(fields[4])
  if (month < 0 || !Number.isInteger(day) || !Number.isInteger(year) || clock.length !== 3) {
    return undefined
  }
  if (clock.some((part) => !Number.isInteger(part))) return undefined
  const when = new Date(year, month, day, clock[0]!, clock[1]!, clock[2]!)
  const ms = when.getTime()
  return Number.isNaN(ms) ? undefined : ms
}

/**
 * A process's start time from `/proc` (Linux): field 22 of `/proc/<pid>/stat`
 * is its start in clock ticks after boot, and `/proc/stat`'s `btime` is the
 * boot in seconds. Ticks are taken as 100 a second, which every mainstream
 * Linux build uses; the tolerance absorbs anything finer.
 */
function procStartMs(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8")
    // The command name is in parentheses and may hold spaces, so count from
    // the LAST closing one: the field after it is field 3.
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const ticks = Number(rest[19])
    const boot = /^btime (\d+)$/m.exec(readFileSync("/proc/stat", "utf8"))
    if (!Number.isFinite(ticks) || !boot) return undefined
    return Math.round((Number(boot[1]) + ticks / 100) * 1000)
  } catch {
    return undefined
  }
}

function psStartMs(pid: number): Promise<number | undefined> {
  return new Promise((resolve) => {
    try {
      execFile(
        "ps",
        ["-o", "lstart=", "-p", String(pid)],
        { timeout: 2_000, env: { ...process.env, LC_ALL: "C", LANG: "C" } },
        (error, stdout) => resolve(error ? undefined : parsePsStart(String(stdout))),
      )
    } catch {
      resolve(undefined)
    }
  })
}

const systemProbe: ProcessProbe = {
  alive(pid) {
    try {
      process.kill(pid, 0)
      return "alive"
    } catch {
      // ESRCH is gone. EPERM is a live process of ANOTHER user: never an
      // opencode of ours, so the pid was reused and the claim is stale.
      return "dead"
    }
  },
  async startMs(pid) {
    if (process.platform === "win32") return undefined
    if (process.platform === "linux") {
      const fromProc = procStartMs(pid)
      if (fromProc !== undefined) return fromProc
    }
    return psStartMs(pid)
  },
}

function probe(): ProcessProbe {
  return probeOverride ?? systemProbe
}

/** This process's start time, read the way another process will read it. */
function ownStart(): Promise<number | undefined> {
  if (!selfStart) {
    selfStart = probe()
      .startMs(process.pid)
      .then((ms) => ms ?? LOAD_ESTIMATE)
      .catch(() => LOAD_ESTIMATE)
  }
  return selfStart
}

function sameStart(a: number | undefined, b: number | undefined): boolean {
  if (a === undefined || b === undefined) return true
  return Math.abs(a - b) <= START_TOLERANCE_MS
}

/** Whether a record names THIS process. */
async function namesThisProcess(record: ClaimRecord): Promise<boolean> {
  return record.pid === process.pid && sameStart(record.start, await ownStart())
}

/**
 * Whether the process a record names is still the one that wrote it. A pid
 * that is gone, belongs to another user, or now runs a process that started at
 * another time is not. A start time that cannot be read (Windows, or `ps`
 * failing) trusts the pid.
 */
export async function claimHolderAlive(record: ClaimRecord): Promise<boolean> {
  if (record.pid === process.pid) return namesThisProcess(record)
  if (probe().alive(record.pid) !== "alive") return false
  if (record.start === undefined) return true
  return sameStart(record.start, await probe().startMs(record.pid))
}

// ---------------------------------------------------------------------------
// Claiming
// ---------------------------------------------------------------------------

function ensureDir(): void {
  mkdirSync(sessionClaimDir(), { recursive: true, mode: 0o700 })
}

/**
 * Create `file` holding `content`, or fail with EEXIST if it is there: write a
 * temp file and hard-link it into place, which is atomic and leaves no window
 * where the file exists half-written. Where the filesystem refuses hard links,
 * an exclusive create stands in.
 */
function createExclusive(file: string, content: string): boolean {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  try {
    linkSync(tmp, file)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EEXIST") return false
    try {
      writeFileSync(file, content, { mode: 0o600, flag: "wx" })
      return true
    } catch (fallback) {
      if ((fallback as NodeJS.ErrnoException).code === "EEXIST") return false
      throw fallback
    }
  } finally {
    try {
      unlinkSync(tmp)
    } catch {}
  }
}

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  writeFileSync(tmp, content, { mode: 0o600 })
  renameSync(tmp, file)
}

function removeFile(file: string): void {
  try {
    unlinkSync(file)
  } catch {}
}

/**
 * Remove a claim judged stale, but only if it is still that claim: two
 * processes can judge the same dead claim at once, and the slower one must not
 * delete the claim the faster one has just taken in its place. So the file is
 * moved aside first and read back; a claim that is not the one judged is put
 * back where it was.
 */
function removeIfUnchanged(file: string, judged: ClaimRecord): void {
  const aside = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.stale`
  try {
    renameSync(file, aside)
  } catch {
    return
  }
  const moved = readRecord(aside)
  if (typeof moved !== "object" || moved.pid !== judged.pid || moved.at !== judged.at) {
    try {
      linkSync(aside, file)
    } catch {}
  }
  removeFile(aside)
}

/**
 * Once per process, at its first claim: remove temp files a crash left behind
 * and owner markers for sessions nobody has served in a month. Lock files are
 * left alone; each is judged when a process asks for its session.
 */
function sweepDirOnce(now: number): void {
  const reg = registry()
  if (reg.swept) return
  reg.swept = true
  let names: string[]
  try {
    names = readdirSync(sessionClaimDir())
  } catch {
    return
  }
  for (const name of names) {
    const file = join(sessionClaimDir(), name)
    const tooOld = name.endsWith(".tmp") || name.endsWith(".stale")
      ? 60_000
      : name.endsWith(".owner")
        ? OWNER_MARKER_MAX_AGE_MS
        : undefined
    if (tooOld === undefined) continue
    try {
      if (now - statSync(file).mtimeMs > tooOld) unlinkSync(file)
    } catch {}
  }
}

function hookExit(): void {
  const reg = registry()
  if (reg.exitHooked) return
  reg.exitHooked = true
  process.once("exit", () => {
    releaseAllSessionClaimsSync()
  })
}

function startSweeper(): void {
  const reg = registry()
  if (reg.sweeper || reg.owned.size === 0) return
  reg.sweeper = setInterval(() => {
    settleAllSessionClaims()
  }, CLAIM_SWEEP_MS)
  reg.sweeper.unref?.()
}

function stopSweeperIfIdle(): void {
  const reg = registry()
  if (reg.owned.size > 0 || !reg.sweeper) return
  clearInterval(reg.sweeper)
  reg.sweeper = undefined
}

/**
 * Take this opencode session's claim for a turn that is about to spawn or
 * write to a `claude`, or say which live process holds it.
 *
 * Every failure to read or write the directory lets the turn through: the
 * claim exists to stop a second copy, and a broken state directory must never
 * stop the first one.
 */
export async function claimSession(
  sessionID: string,
  now = Date.now(),
): Promise<SessionClaimResult> {
  if (!sessionID || sessionID === "default") return { ok: true, servedElsewhere: false }
  const reg = registry()
  const file = lockPath(sessionID)
  const start = await ownStart()
  const mine: ClaimRecord = { pid: process.pid, start, at: now }
  try {
    ensureDir()
    sweepDirOnce(now)
    hookExit()
    // Two tries: the second follows the removal of a stale claim.
    for (let attempt = 0; attempt < 2; attempt++) {
      const owned = reg.owned.get(sessionID)
      if (createExclusive(file, JSON.stringify(mine))) {
        const servedElsewhere = owned ? false : await markOwner(sessionID, mine)
        holdPending(sessionID, now)
        return { ok: true, servedElsewhere }
      }
      const existing = readRecord(file)
      if (existing === "missing") continue
      if (existing === "unreadable") {
        // Half-written by an exclusive create that is not done yet, or junk.
        // Junk is left behind only by a crash, and is removed once it is
        // older than a minute; a fresh one belongs to a racing process.
        let age = 0
        try {
          age = now - statSync(file).mtimeMs
        } catch {}
        if (age < 60_000) return { ok: false, holder: { pid: 0, at: now } }
        removeFile(file)
        continue
      }
      if (await namesThisProcess(existing)) {
        const servedElsewhere = owned ? false : await markOwner(sessionID, mine)
        holdPending(sessionID, now)
        return { ok: true, servedElsewhere }
      }
      if (await claimHolderAlive(existing)) return { ok: false, holder: existing }
      log.info("removing a session claim whose process is gone", {
        sessionID,
        pid: existing.pid,
        ageMs: Math.max(0, now - existing.at),
      })
      removeIfUnchanged(file, existing)
    }
  } catch (error) {
    log.debug("could not take a session claim; letting the turn through", {
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return { ok: true, servedElsewhere: false }
}

/**
 * Record this process as the session's last server, and say whether another
 * process was. Only another LIVE-at-the-time process matters to the caller, but
 * a dead one says the same thing about this process's memory of the session:
 * something else continued it since.
 */
async function markOwner(sessionID: string, mine: ClaimRecord): Promise<boolean> {
  const file = ownerPath(sessionID)
  const previous = readRecord(file)
  let elsewhere = false
  if (typeof previous === "object") elsewhere = !(await namesThisProcess(previous))
  try {
    writeAtomic(file, JSON.stringify(mine))
  } catch {}
  return elsewhere
}

function holdPending(sessionID: string, now: number): void {
  const reg = registry()
  const owned = reg.owned.get(sessionID) ?? { pendingUntil: 0, attached: 0, attachedUntil: 0 }
  owned.pendingUntil = Math.max(owned.pendingUntil, now + CLAIM_PENDING_HOLD_MS)
  reg.owned.set(sessionID, owned)
  startSweeper()
}

/**
 * A turn's stream took over the claim its prologue made. Returns the release,
 * which the turn's teardown calls once; it settles the claim, so the file goes
 * as soon as nothing in this process needs the session any more.
 */
export function attachSessionClaim(sessionID: string, now = Date.now()): () => void {
  const reg = registry()
  const owned = reg.owned.get(sessionID)
  if (!owned) return () => {}
  owned.attached += 1
  owned.attachedUntil = Math.max(owned.attachedUntil, now + CLAIM_ATTACHED_HOLD_MS)
  owned.pendingUntil = 0
  let released = false
  return () => {
    if (released) return
    released = true
    const current = reg.owned.get(sessionID)
    if (current === owned) {
      owned.attached = Math.max(0, owned.attached - 1)
      if (owned.attached === 0) owned.attachedUntil = 0
    }
    settleSessionClaim(sessionID)
  }
}

/**
 * A prologue that took the claim and then stopped before any stream attached
 * (an abort, a form that ends the step): its hold goes now rather than when
 * the pending hold runs out.
 */
export function abandonSessionClaim(sessionID: string): void {
  const owned = registry().owned.get(sessionID)
  if (!owned) return
  owned.pendingUntil = 0
  settleSessionClaim(sessionID)
}

/**
 * Every copy of the plugin in this process answers whether it still needs a
 * session: a turn in flight in one of its `claude` children, a proxied call
 * parked, a plan-mode answer pending.
 */
export function registerClaimBusyCheck(check: (sessionID: string) => boolean): void {
  registry().busyChecks.add(check)
}

function neededHere(sessionID: string, owned: OwnedClaim, now: number): boolean {
  if (owned.pendingUntil > now) return true
  if (owned.attached > 0 && owned.attachedUntil > now) return true
  for (const check of registry().busyChecks) {
    try {
      if (check(sessionID)) return true
    } catch {}
  }
  return false
}

function removeOwnLock(sessionID: string): void {
  const file = lockPath(sessionID)
  const record = readRecord(file)
  if (typeof record !== "object" || record.pid !== process.pid) return
  removeFile(file)
}

/** Let the session go if nothing in this process needs it any more. */
export function settleSessionClaim(sessionID: string, now = Date.now()): void {
  const reg = registry()
  const owned = reg.owned.get(sessionID)
  if (!owned || neededHere(sessionID, owned, now)) return
  reg.owned.delete(sessionID)
  removeOwnLock(sessionID)
  stopSweeperIfIdle()
}

export function settleAllSessionClaims(now = Date.now()): void {
  for (const sessionID of [...registry().owned.keys()]) settleSessionClaim(sessionID, now)
}

/** A deleted session: its claim and its owner marker go, whatever holds them. */
export function dropSessionClaim(sessionID: string): void {
  if (!sessionID || sessionID === "default") return
  const reg = registry()
  if (reg.owned.delete(sessionID)) removeOwnLock(sessionID)
  removeFile(ownerPath(sessionID))
  stopSweeperIfIdle()
}

/** Host exit: synchronous, because `exit` runs no async work. */
export function releaseAllSessionClaimsSync(): void {
  const reg = registry()
  for (const sessionID of [...reg.owned.keys()]) removeOwnLock(sessionID)
  reg.owned.clear()
  stopSweeperIfIdle()
}

/** Whether this process holds the session's claim (read-only, for tests and the doctor). */
export function holdsSessionClaim(sessionID: string): boolean {
  return registry().owned.has(sessionID)
}

// ---------------------------------------------------------------------------
// The refused turn's note
// ---------------------------------------------------------------------------

function localClock(ms: number, now: number): string {
  const when = new Date(ms)
  const today = new Date(now)
  const pad = (value: number) => String(value).padStart(2, "0")
  const clock = `${pad(when.getHours())}:${pad(when.getMinutes())}`
  if (
    when.getFullYear() === today.getFullYear() &&
    when.getMonth() === today.getMonth() &&
    when.getDate() === today.getDate()
  ) {
    return clock
  }
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${clock}`
}

/**
 * What a refused turn says. Written for two readers: the operator, who needs
 * to know which process has the work and what to do, and, when this session is
 * a subagent, the parent model, which reads it as the subagent's answer and
 * must not start the same work again.
 */
export function formatSessionElsewhereNote(holder: ClaimRecord, now = Date.now()): string {
  const which = holder.pid > 0 ? `opencode process ${holder.pid}` : "another opencode process"
  return (
    `${SESSION_ELSEWHERE_MARKER} ${which} on this machine is still running this ` +
    `session's Claude Code turn (since ${localClock(holder.at, now)}), so this copy ` +
    `sent nothing to Claude and the work is not started twice. That process writes ` +
    `its own result to this session. If it has stopped, send the message again ` +
    `and it continues here.`
  )
}

// ---------------------------------------------------------------------------
// Test seams
// ---------------------------------------------------------------------------

export function _setSessionClaimDir(dir: string | null): void {
  dirOverride = dir
  registry().swept = false
}

export function _setProcessProbe(next: ProcessProbe | null): void {
  probeOverride = next
  selfStart = null
}

/** Forget every claim this process holds in memory, leaving the files alone. */
export function _resetSessionClaimsForTests(): void {
  const reg = registry()
  reg.owned.clear()
  reg.swept = false
  stopSweeperIfIdle()
  selfStart = null
}
