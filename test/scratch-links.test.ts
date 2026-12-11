// Removing a scratch tree must never follow a link out of it. The skill
// bridge stages each skill as a directory link under the scratch directory
// (a junction on Windows), and a recursive fs.rmSync on Node 24 on Windows
// goes through a junction and deletes the linked skill's files. Kept out of
// tmp-dir.test.ts on purpose: that file is POSIX-only, and this one has to
// run on the Windows CI job, where the bug lives.

import "./isolate.js"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { removeScratchTree, sweepStalePluginTmpDirs } from "../src/tmp.js"

const LINK_TYPE = process.platform === "win32" ? "junction" : "dir"

/** A skill folder outside the scratch tree, as the bridge links it. */
function makeSkill(root: string): string {
  const skill = join(root, "skills-source", "my-skill")
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, "SKILL.md"), "---\nname: my-skill\n---\nbody\n", "utf8")
  return skill
}

/** The tree buildSkillPluginDir stages: skills-<hash>/skills/<name> -> skill. */
function stageSkill(scratch: string, skill: string): string {
  const link = join(scratch, "skills-abc123", "skills", "my-skill")
  mkdirSync(join(scratch, "skills-abc123", "skills"), { recursive: true })
  symlinkSync(skill, link, LINK_TYPE)
  return link
}

function withRoot(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "occp-links-"))
  try {
    fn(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test("removing a scratch tree keeps the files a staged skill links to", () => {
  withRoot((root) => {
    const skill = makeSkill(root)
    const scratch = join(root, "scratch")
    const link = stageSkill(scratch, skill)
    writeFileSync(join(scratch, "mcp-abc.json"), "{}", "utf8")
    assert.equal(readFileSync(join(link, "SKILL.md"), "utf8").includes("my-skill"), true)

    removeScratchTree(scratch)

    assert.equal(existsSync(scratch), false, "the scratch tree is gone")
    assert.equal(
      readFileSync(join(skill, "SKILL.md"), "utf8"),
      "---\nname: my-skill\n---\nbody\n",
      "the linked skill keeps its SKILL.md",
    )
  })
})

test("the stale sweep keeps the files a dead process's staged skill links to", () => {
  withRoot((root) => {
    const skill = makeSkill(root)
    // A pid that is not running: a short-lived child that has exited.
    const child = spawnSync(process.execPath, ["-e", "0"])
    const dead = child.pid
    assert.ok(dead && dead > 0)
    const saved = process.env.TMPDIR
    const savedTemp = process.env.TEMP
    const savedTmp = process.env.TMP
    process.env.TMPDIR = root
    process.env.TEMP = root
    process.env.TMP = root
    try {
      assert.equal(tmpdir(), root)
      const deadDir = join(root, `opencode-claude-code-${dead}`)
      mkdirSync(deadDir, { recursive: true, mode: 0o700 })
      stageSkill(deadDir, skill)

      assert.deepEqual(sweepStalePluginTmpDirs(), [deadDir])

      assert.equal(existsSync(deadDir), false)
      assert.equal(existsSync(join(skill, "SKILL.md")), true, "the linked skill keeps its SKILL.md")
    } finally {
      for (const [key, value] of [
        ["TMPDIR", saved],
        ["TEMP", savedTemp],
        ["TMP", savedTmp],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
