import "./isolate.js"
import assert from "node:assert/strict"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const agents = readFileSync(join(root, "AGENTS.md"), "utf8").replace(/\r\n/g, "\n")

test("AGENTS.md stays short, because every session loads all of it (h #g359)", () => {
  const bytes = Buffer.byteLength(agents)
  assert.ok(
    bytes <= 60_000,
    `AGENTS.md is ${bytes} bytes. Keep one or two sentences per rule there and move the rest to docs/agents/<area>.md.`,
  )
})

test("AGENTS.md names every area file, and only files that exist", () => {
  const named = [...new Set([...agents.matchAll(/docs\/agents\/([a-z0-9-]+\.md)/g)].map((match) => match[1]))].sort()
  assert.deepEqual(named, readdirSync(join(root, "docs", "agents")).sort())
})
