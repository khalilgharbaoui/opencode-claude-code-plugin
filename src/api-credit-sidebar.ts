/**
 * The `apiCredits` line in the sidebar's `Accounts` section (h #g343,
 * h #g358): what an API-key account has left of the credit the operator said
 * it has, or what it spent, from the figure the server half stores
 * (`src/api-credit.ts`). One shape per basis:
 *
 *     api · $72.36 of $100 left · resets 01-03     a Console balance, with the renewal day set
 *     api · $72.36 left · balance 3d old           a Console balance, no renewal day
 *     api · $100.00 left · unconfirmed             the grant after a renewal nobody confirmed
 *     api · $27.65 spent this month (UTC)          nothing to count down from
 *
 * It replaces the account's `no reading yet` line (an API key reports no
 * usage windows), and goes under the account's last line otherwise, set in
 * like the other detail lines. Nothing is drawn for an account with no figure,
 * which is every account on an install that did not configure `apiCredits`.
 *
 * The reset is a date, never a time: Anthropic grants the credit shortly after
 * the plan payment on the renewal day, at no hour the plugin knows. Each shape
 * has a list of spellings, widest first (`creditTails`); the first that fits
 * the row is drawn, and it is cut only when none does. What says the amount is
 * old or unconfirmed is given up last, after `of $100` and the date.
 *
 * Colours as the usage lines: what is left in the success colour, the warning
 * colour from 75% of the grant spent (the CLI's own first warning level, as
 * `WARNING_PERCENT`), the error colour once nothing is left; `unconfirmed` in
 * the warning colour; the date and the balance's age in the reset colour, the
 * age in the warning colour from 30 days, when Claude Code starts deleting the
 * transcripts the count needs; an amount spent in the cost colour the subagent
 * rows use. `≤` ahead of an amount left (`≥` ahead of one spent) says some
 * call could not be priced.
 *
 * Pure, and imports nothing that logs: the TUI bundle runs it on the
 * terminal's own thread (h #g193).
 */
import type { AccountUsageLine } from "./account-sidebar.js"
import { currentFigure, type ApiCreditFigure, type ApiCreditFigures } from "./api-credit.js"
import { SIDEBAR_ROW_WIDTH, truncate, type Segment } from "./subagent-sidebar.js"

/** The `window` an `apiCredits` line carries, so a caller can tell it apart. */
export const API_CREDIT_LINE = "api_credit"

/** Where the amount takes the warning colour, in percent of the grant spent. */
export const API_CREDIT_WARNING_PERCENT = 75

/** From here a balance's age is a warning: Claude Code deletes transcripts after 30 days by default. */
export const OLD_BALANCE_MS = 30 * 24 * 60 * 60 * 1000

const SEPARATOR = " · "
const RESET_WORD = "resets "
/** The furthest a detail line is set in, as `src/account-sidebar.ts` does. */
const MAX_DETAIL_INDENT = 12

const cells = (value: string) => Array.from(value).length
const segmentsCells = (segments: Segment[]) => segments.reduce((sum, segment) => sum + cells(segment.text), 0)
const pad = (value: number) => String(value).padStart(2, "0")

/** `$95.47`: dollars to the cent. */
export function formatCreditUsd(value: number): string {
  return `$${Math.abs(value).toFixed(2)}`
}

/** `$100` for a whole grant, `$12.50` otherwise. */
export function formatGrantUsd(value: number): string {
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`
}

/** `12-26`: the local date the grant renews. */
export function formatCreditDate(resetsAt: number): string {
  const when = new Date(resetsAt)
  return `${pad(when.getMonth() + 1)}-${pad(when.getDate())}`
}

/** `3d`, `5h`, `12m`: how long ago a balance was read. */
export function formatBalanceAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`
}

/**
 * `limited` once nothing is left, `warning` from 75% of the grant spent, else
 * `ok`: also for an amount spent, and for a balance with no grant to measure
 * it against, since neither says how much there is.
 */
export function creditState(figure: ApiCreditFigure): "limited" | "warning" | "ok" {
  if (figure.leftUsd === undefined) return "ok"
  if (figure.leftUsd <= 0) return "limited"
  if (figure.grantUsd === undefined) return "ok"
  const spentPercent = ((figure.grantUsd - figure.leftUsd) / figure.grantUsd) * 100
  return spentPercent >= API_CREDIT_WARNING_PERCENT ? "warning" : "ok"
}

/** The tail after the account's name, in every spelling its basis has, widest first. */
export function creditTails(figure: ApiCreditFigure, now: number): Segment[][] {
  const separator: Segment = { text: SEPARATOR, role: "muted" }
  if (figure.leftUsd === undefined) {
    const amount = `${figure.unpriced > 0 ? "≥" : ""}${formatCreditUsd(figure.spentUsd)}`
    return ["spent this month (UTC)", "spent this month", "spent"].map((words): Segment[] => [
      { text: amount, role: "cost" },
      { text: ` ${words}`, role: "muted" },
    ])
  }
  const state = creditState(figure)
  const role: Segment["role"] = state === "limited" ? "error" : state === "warning" ? "effort" : "ok"
  const over = figure.leftUsd < 0
  // Some call could not be priced: what is left is at most the figure, what
  // is over at least it.
  const amount = `${figure.unpriced > 0 ? (over ? "≥" : "≤") : ""}${formatCreditUsd(figure.leftUsd)}`
  const short: Segment = { text: over ? `${amount} over` : `${amount} left`, role }
  const grant = figure.grantUsd === undefined ? undefined : formatGrantUsd(figure.grantUsd)
  const full: Segment = grant === undefined ? short : { text: over ? `${amount} over ${grant}` : `${amount} of ${grant} left`, role }

  if (figure.basis === "balance" && figure.until === undefined) {
    const age = now - figure.since
    const text = formatBalanceAge(age)
    const old = (words: string): Segment => ({ text: words, role: age >= OLD_BALANCE_MS ? "effort" : "reset" })
    return [
      [full, separator, old(`balance ${text} old`)],
      [short, separator, old(`balance ${text} old`)],
      [short, separator, old(`${text} old`)],
      [short],
    ]
  }
  const date: Segment = { text: formatCreditDate(figure.until ?? now), role: "reset" }
  const dated = [separator, { text: RESET_WORD, role: "muted" } as Segment, date]
  if (figure.basis === "grant") {
    const unconfirmed: Segment[] = [separator, { text: "unconfirmed", role: "effort" }]
    return [
      [full, ...unconfirmed, ...dated],
      [full, ...unconfirmed, separator, date],
      [full, ...unconfirmed],
      [short, ...unconfirmed],
      // Too narrow for the word: a question mark still says it.
      [{ ...short, text: `${short.text}?` }],
    ]
  }
  return [[full, ...dated], [full, separator, date], [short, separator, date], [short]]
}

/**
 * One account's `apiCredits` line for `width` cells: the account's first line
 * (its name ahead) or a detail line under its others (set in like them).
 */
export function apiCreditLine(
  account: string,
  figure: ApiCreditFigure,
  now: number,
  width: number = SIDEBAR_ROW_WIDTH,
  detail = false,
): AccountUsageLine {
  const current = currentFigure(figure, now)
  const name = truncate(account, Math.max(1, Math.floor(width / 2)))
  const lead: Segment[] = detail
    ? [{ text: " ".repeat(Math.min(MAX_DETAIL_INDENT, cells(name) + cells(SEPARATOR))), role: "muted" }]
    : [
        { text: name, role: "agent" },
        { text: SEPARATOR, role: "muted" },
      ]
  const budget = Math.max(0, width - segmentsCells(lead))
  const tails = creditTails(current, now)
  let tail = tails.find((candidate) => segmentsCells(candidate) <= budget)
  if (!tail) {
    const narrowest = tails[tails.length - 1]
    const cut = truncate(narrowest.map((segment) => segment.text).join(""), budget)
    tail = cut ? [{ ...narrowest[0], text: cut }] : []
  }
  return {
    account,
    window: API_CREDIT_LINE,
    state: creditState(current),
    detail,
    segments: [...lead, ...tail],
  }
}

/**
 * The account lines with each `apiCredits` figure in its place: in place of
 * the account's `no reading yet` line, else under its last line, else (an
 * account no other line lists) as a line of its own, in alphabetical order.
 */
export function withApiCreditLines(
  lines: AccountUsageLine[],
  credits: ApiCreditFigures,
  now: number,
  width: number = SIDEBAR_ROW_WIDTH,
): AccountUsageLine[] {
  if (credits.size === 0) return lines
  const out: AccountUsageLine[] = []
  const placed = new Set<string>()
  const pending = [...credits.keys()].filter((account) => !lines.some((line) => line.account === account)).sort()
  const flushBefore = (account: string | undefined) => {
    while (pending.length > 0 && (account === undefined || pending[0] < account)) {
      const next = pending.shift()!
      out.push(apiCreditLine(next, credits.get(next)!, now, width))
    }
  }
  lines.forEach((line, index) => {
    const first = index === 0 || lines[index - 1].account !== line.account
    if (first) flushBefore(line.account)
    const figure = credits.get(line.account)
    if (!figure) {
      out.push(line)
      return
    }
    if (line.state === "none" && !line.detail && !placed.has(line.account)) {
      out.push(apiCreditLine(line.account, figure, now, width))
      placed.add(line.account)
      return
    }
    out.push(line)
    const last = lines[index + 1]?.account !== line.account
    if (last && !placed.has(line.account)) {
      out.push(apiCreditLine(line.account, figure, now, width, true))
      placed.add(line.account)
    }
  })
  flushBefore(undefined)
  return out
}
