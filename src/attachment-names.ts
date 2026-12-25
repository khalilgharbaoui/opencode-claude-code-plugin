/**
 * What an attached file is called, as Claude is told it (h #g367).
 *
 * opencode hands a provider the name beside the bytes (`filename` on the file
 * part, on both majors). A `document` block has a field for it, `title`; an
 * image block has none, so an image's name goes in a text line right before
 * it, as opencode's own Claude Agent provider does.
 *
 * That line is always followed by its image, and Claude Code reads a message's
 * LAST block as typing only when that block is text (measured on 2.1.332 and
 * 2.1.356), so the line changes neither which text can run a command nor which
 * `@path` is attached.
 *
 * A name is the operator's own text: never log one. Imports nothing.
 */

/** Characters of a name that are kept. The API refuses a longer `title` than 500. */
const MAX_NAME_CHARS = 200
/** How many of them are the end, where the extension is. */
const KEPT_END_CHARS = 40

/**
 * A file name as one line of plain text, or undefined when there is none.
 *
 * Line breaks and other control characters become spaces, a lone surrogate
 * (which makes the request invalid) too, and invisible formatting characters
 * go, bar the two joiners emoji and Persian names need. Angle brackets become
 * look-alikes, so a name can never open or close a tag such as
 * `<system-reminder>`.
 */
export function attachmentName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const line = raw
    .replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
    .replace(/</g, "\u2039")
    .replace(/>/g, "\u203a")
    .replace(/\s+/g, " ")
    .trim()
  if (!line) return undefined
  // By code point, so a cut never splits a surrogate pair.
  const chars = Array.from(line)
  if (chars.length <= MAX_NAME_CHARS) return line
  const start = chars.slice(0, MAX_NAME_CHARS - KEPT_END_CHARS - 1).join("")
  return `${start}…${chars.slice(-KEPT_END_CHARS).join("")}`
}

const IMAGE_LINE = "Attached image: "

/** The text line that carries an image's name, right before the image. */
export function imageNameLine(name: string): string {
  return `${IMAGE_LINE}${name}`
}

export function isImageNameLine(text: unknown): text is string {
  return typeof text === "string" && text.startsWith(IMAGE_LINE) && !text.includes("\n")
}

/** The same for a PDF on the interactive transport, which has no `title` to fill. */
export function pdfNameLine(name: string): string {
  return `Attached PDF: ${name}`
}

/**
 * Whether Claude Code's TUI would read part of a name line as an `@path`
 * mention and attach that file. Such a line is not typed there: Claude then
 * does not learn the name, as before.
 */
export function readsAsMention(line: string): boolean {
  return /\s@/.test(line)
}
