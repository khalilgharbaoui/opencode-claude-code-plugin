/**
 * The `apiCredits` line in the sidebar's `Accounts` section (h #g343): what
 * an API-key account has left of its monthly API credit, from the figure the
 * server half stores (`src/api-credit.ts`):
 *
 *     api · $95.47 of $100 left · resets 12-26
 *
 * It replaces the account's `no reading yet` line (an API key reports no
 * usage windows), and goes under the account's last line otherwise, set in
 * like the other detail lines. Nothing is drawn for an account with no figure,
 * which is every account on an install that did not configure `apiCredits`.
 *
 * The reset is a date, never a time: Anthropic grants the credit shortly after
 * the plan payment on the renewal day, at no hour the plugin knows. When the
 * row is too narrow the line gives up, in order, the word `resets`, then `of
 * $100`, then the date, and is cut only after that.
 *
 * Colours as the usage lines: the amount in the success colour, the warning
 * colour from 75% of the grant spent (the CLI's own first warning level, as
 * `WARNING_PERCENT`), the error colour once nothing is left; the date in the
 * reset colour; the word `resets` and the separators muted. `≤` ahead of the
 * amount says some call could not be priced, so the figure is at most that.
 *
 * `~` ahead of the amount or the date says it is an estimate (h #g358): the
 * grant or the renewal day was assumed from the Max login rather than set
 * (`assumedParts`). `api · ~$95.47 of $100 left · ~12-26` is 35 cells, so it
 * fits the row like the plain line does; the progress line writes its
 * estimated total the same way.
 *
 * Pure, and imports nothing that logs: the TUI bundle runs it on the
 * terminal's own thread (h #g193).
 */
import type { AccountUsageLine } from "./account-sidebar.js"
import { assumedParts, currentFigure, type ApiCreditFigure, type ApiCreditFigures } from "./api-credit.js"
import { SIDEBAR_ROW_WIDTH, truncate, type Segment } from "./subagent-sidebar.js"

/** The `window` an `apiCredits` line carries, so a caller can tell it apart. */
export const API_CREDIT_LINE = "api_credit"

/** Where the amount takes the warning colour, in percent of the grant spent. */
export const API_CREDIT_WARNING_PERCENT = 75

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

/** `limited` once nothing is left, `warning` from 75% spent, else `ok`. */
export function creditState(figure: ApiCreditFigure): "limited" | "warning" | "ok" {
  if (figure.leftUsd <= 0) return "limited"
  const spentPercent = ((figure.grantUsd - figure.leftUsd) / figure.grantUsd) * 100
  return spentPercent >= API_CREDIT_WARNING_PERCENT ? "warning" : "ok"
}

/**
 * The tail after the account's name, widest first: the level with `of $100`
 * and the word `resets`, then without the word, then without `of $100`, then
 * the level alone.
 */
export function creditTails(figure: ApiCreditFigure): Segment[][] {
  const state = creditState(figure)
  const role: Segment["role"] = state === "limited" ? "error" : state === "warning" ? "effort" : "ok"
  const over = figure.leftUsd < 0
  // Some call could not be priced: what is left is at most the figure, what
  // is over at least it.
  const bound = figure.unpriced > 0 ? (over ? "≥" : "≤") : ""
  const assumed = assumedParts(figure)
  const amount = `${bound}${assumed.amount ? "~" : ""}${formatCreditUsd(figure.leftUsd)}`
  const grant = formatGrantUsd(figure.grantUsd)
  const full = over ? `${amount} over ${grant}` : `${amount} of ${grant} left`
  const short = over ? `${amount} over` : `${amount} left`
  const date = `${assumed.date ? "~" : ""}${formatCreditDate(figure.resetsAt)}`
  const separator: Segment = { text: SEPARATOR, role: "muted" }
  return [
    [{ text: full, role }, separator, { text: RESET_WORD, role: "muted" }, { text: date, role: "reset" }],
    [{ text: full, role }, separator, { text: date, role: "reset" }],
    [{ text: short, role }, separator, { text: date, role: "reset" }],
    [{ text: short, role }],
  ]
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
  const tails = creditTails(current)
  let tail = tails.find((candidate) => segmentsCells(candidate) <= budget)
  if (!tail) {
    const level = tails[tails.length - 1][0]
    const cut = truncate(level.text, budget)
    tail = cut ? [{ ...level, text: cut }] : []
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
