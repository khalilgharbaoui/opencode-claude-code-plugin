/**
 * Steering a running background subagent (h #g355).
 *
 * opencode already delivers a follow-up `task` naming a running child's id on
 * every host, measured on 1.19.4 (queued after the child's current run, one
 * completion message carrying only the last reply) and 2.5.1 (joins the run at
 * its next step), and read out of 2.2.7 (the same, blocking unless
 * `background: true`). So there is no `task_send` tool. What is tested here is
 * what the plugin adds:
 *
 *  - What Claude is told, per host: the three tool notes, the three system
 *    hints and the `task_cancel` description.
 *  - The parent check opencode 1.x's own `task` tool lacks
 *    (`refuseForeignFollowUp`), over a real proxy MCP server: a foreign id is
 *    refused before anything is queued, the conversation's own child passes,
 *    a call with no opencode session id fails closed, and neither an opencode
 *    2 host nor a 1.x host without background subagents gets the check.
 *  - `maxBackgroundSubagents` not counting a follow-up as a new subagent.
 *
 * Usage:
 *   npx tsx --test test/background-follow-up.test.ts
 */
import "./isolate.js"
import assert from "node:assert/strict"
import { test } from "node:test"
import * as http from "node:http"

import {
  ALWAYS_BACKGROUND_TASK_TOOL_DEFS,
  applyBackgroundSubagentSupport,
  BACKGROUND_TASK_TOOL_DEFS,
  createProxyMcpServer,
  DEFAULT_PROXY_TOOLS,
  TASK_BACKGROUND_NOTE,
  TASK_BACKGROUND_NOTE_ALWAYS,
  TASK_BACKGROUND_NOTE_ALWAYS_BACKGROUND_RESULT,
  TASK_BACKGROUND_NOTE_V2,
  TASK_BATCH_TOOL_NAME,
  type ProxyMcpServer,
  type ProxyToolCall,
} from "../src/proxy-mcp.js"
import {
  BACKGROUND_SUBAGENT_HINT,
  BACKGROUND_SUBAGENT_HINT_ALWAYS,
  BACKGROUND_SUBAGENT_HINT_BACKGROUND_RESULT,
  BACKGROUND_SUBAGENT_HINT_V2,
} from "../src/prompts.js"
import {
  admitBackgroundDispatch,
  followUpTaskIds,
  noteBackgroundDispatchResult,
  refuseForeignFollowUp,
  _resetBackgroundTasks,
} from "../src/background-tasks.js"
import { ensureProxyServer } from "../src/spawn-planning.js"
import { setOpencodeClient } from "../src/runtime-status.js"

const PARENT = "ses_parent"
const OWN_CHILD = "ses_own"
const FOREIGN = "ses_foreign"

/**
 * A fake opencode client whose sessions have the parents given, and which
 * records every lookup. A session it does not know has no parent, which is
 * how a 1.x `session.get` of an unknown id reads to `fetchSessionParentId`.
 */
function parentsClient(
  parents: Record<string, string>,
  status: Record<string, { type: string }> = {},
) {
  const lookups: string[] = []
  return {
    lookups,
    client: {
      session: {
        get: async ({ path }: { path: { id: string } }) => {
          lookups.push(path.id)
          return { data: { id: path.id, parentID: parents[path.id], directory: "/tmp" } }
        },
        status: async () => ({ data: status }),
        messages: async () => ({ data: [] }),
      },
    },
  }
}

function post(srv: ProxyMcpServer, body: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = http.request(
      srv.url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload).toString(),
          Authorization: `Bearer ${srv.authToken}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c: Buffer) => chunks.push(c))
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) })
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text })
          }
        })
      },
    )
    req.on("error", reject)
    req.write(payload)
    req.end()
  })
}

function callTool(srv: ProxyMcpServer, id: number, name: string, args: Record<string, unknown>) {
  return post(srv, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
}

const TASK_ARGS = { description: "Steer it", prompt: "New instructions.", subagent_type: "general" }

/** A proxy server for one conversation, answering every queued call at once. */
async function serverFor(config: Record<string, unknown>, mode: "optional" | "unsupported" | "always") {
  const tools = applyBackgroundSubagentSupport(DEFAULT_PROXY_TOOLS, mode, config.hostApi === "v2" ? "v2" : "v1")
  const srv = await ensureProxyServer(config as never, tools, "k", false, PARENT)
  const queued: Array<{ toolName: string; input: Record<string, unknown> }> = []
  srv.calls.on("call", (call: ProxyToolCall) => {
    queued.push({ toolName: call.toolName, input: call.input })
    call.resolve({ kind: "text", text: '<task id="ses_any" state="running">' })
  })
  return { srv, queued }
}

// --- what Claude is told -------------------------------------------------

test("each host's note says how a follow-up reaches a running subagent", () => {
  // opencode 1.x: queued after the current run, one message with the last reply.
  assert.match(TASK_BACKGROUND_NOTE, /call task again with its task_id and the same subagent_type/)
  assert.match(TASK_BACKGROUND_NOTE, /only after finishing its current work/)
  assert.match(TASK_BACKGROUND_NOTE, /carries only its last reply/)
  // opencode 2.0 to 2.2: joins at the next step, but only `background: true` returns at once.
  assert.match(TASK_BACKGROUND_NOTE_V2, /redirect one that is still running rather than cancel it/)
  assert.match(TASK_BACKGROUND_NOTE_V2, /`background: true`/)
  assert.match(TASK_BACKGROUND_NOTE_V2, /next step without stopping/)
  assert.match(TASK_BACKGROUND_NOTE_V2, /waits for it to finish/)
  // opencode 2.3 and later, in both report forms.
  for (const note of [TASK_BACKGROUND_NOTE_ALWAYS, TASK_BACKGROUND_NOTE_ALWAYS_BACKGROUND_RESULT]) {
    assert.match(note, /with the same\s+subagent_type, to send the same subagent a follow-up/)
    assert.match(note, /next step without stopping/)
    assert.match(note, /rather\s+than cancelling it/)
  }
  // The 2.4 rewording still applies to the report tag and leaves the new text alone.
  assert.match(TASK_BACKGROUND_NOTE_ALWAYS_BACKGROUND_RESULT, /<background-result kind="subagent"/)
  for (const note of [TASK_BACKGROUND_NOTE, TASK_BACKGROUND_NOTE_V2, TASK_BACKGROUND_NOTE_ALWAYS]) {
    assert.equal(note.includes("\u2014"), false)
    assert.equal(/h #g\d+/.test(note), false, "a history reference is not model-facing text")
  }
})

test("each host's system hint says how to steer, in the host's own terms", () => {
  assert.match(BACKGROUND_SUBAGENT_HINT, /On this host that message is queued/)
  assert.match(BACKGROUND_SUBAGENT_HINT, /carries only its last reply/)
  assert.match(BACKGROUND_SUBAGENT_HINT, /same task_id and corrected instructions, which keeps its context/)
  assert.match(BACKGROUND_SUBAGENT_HINT_V2, /again with `background: true`, its sessionID as task_id/)
  assert.match(BACKGROUND_SUBAGENT_HINT_V2, /Without `background: true` that call waits/)
  for (const hint of [BACKGROUND_SUBAGENT_HINT_ALWAYS, BACKGROUND_SUBAGENT_HINT_BACKGROUND_RESULT]) {
    assert.match(hint, /with the same subagent_type, to send the same subagent a follow-up/)
    assert.match(hint, /rather than cancelling it and starting over/)
  }
  // The 1.x and 2.0 hints do not promise a mid-run redirect on 1.x, or a
  // queue on opencode 2.
  assert.equal(BACKGROUND_SUBAGENT_HINT.includes("without stopping"), false)
  assert.equal(BACKGROUND_SUBAGENT_HINT_V2.includes("queued"), false)
  for (const hint of [BACKGROUND_SUBAGENT_HINT, BACKGROUND_SUBAGENT_HINT_V2, BACKGROUND_SUBAGENT_HINT_ALWAYS]) {
    assert.equal(hint.includes("\u2014"), false)
  }
})

test("task_cancel points at the follow-up, in both of its descriptions", () => {
  for (const defs of [BACKGROUND_TASK_TOOL_DEFS, ALWAYS_BACKGROUND_TASK_TOOL_DEFS]) {
    const cancel = defs.find((def) => def.name === "task_cancel")!
    assert.match(cancel.description, /new instructions rather than stop it, call task again with\s+its task_id/)
  }
  const always = ALWAYS_BACKGROUND_TASK_TOOL_DEFS.find((def) => def.name === "task_cancel")!
  // The always-background rewrite still drops the foreground sentence.
  assert.equal(always.description.includes("foreground"), false)
})

test("no tool is added: the surface is the collect/cancel pair it always was", () => {
  for (const mode of ["optional", "always"] as const) {
    const names = applyBackgroundSubagentSupport(DEFAULT_PROXY_TOOLS, mode, "v2").map((t) => t.name)
    assert.equal(names.filter((name) => name.startsWith("task_")).sort().join(","), "task_batch,task_cancel,task_status")
  }
})

// --- reading the follow-up ids --------------------------------------------

test("followUpTaskIds reads every id a task or a batch names, once", () => {
  assert.deepEqual(followUpTaskIds("task", { ...TASK_ARGS }), [])
  assert.deepEqual(followUpTaskIds("task", { ...TASK_ARGS, task_id: " ses_a " }), ["ses_a"])
  assert.deepEqual(followUpTaskIds("task", { sessionID: "ses_b" }), ["ses_b"])
  assert.deepEqual(followUpTaskIds("task", { task_id: "" }), [])
  assert.deepEqual(
    followUpTaskIds(TASK_BATCH_TOOL_NAME, {
      tasks: [{ task_id: "ses_a" }, { prompt: "fresh" }, { task_id: "ses_a" }, null, { task_id: "ses_c" }],
    }),
    ["ses_a", "ses_c"],
  )
  assert.deepEqual(followUpTaskIds(TASK_BATCH_TOOL_NAME, { tasks: "nope" }), [])
  assert.deepEqual(followUpTaskIds("bash", { task_id: "ses_a" }), [])
})

// --- the parent check -------------------------------------------------------

test("a follow-up to this conversation's own child passes; a foreign one is refused", async () => {
  const { client, lookups } = parentsClient({ [OWN_CHILD]: PARENT, [FOREIGN]: "ses_other" })
  setOpencodeClient(client)
  assert.equal(await refuseForeignFollowUp("task", { task_id: OWN_CHILD }, PARENT), null)
  const refused = await refuseForeignFollowUp("task", { task_id: FOREIGN }, PARENT)
  assert.match(refused!, /task_id ses_foreign is not a subagent of this conversation, so nothing was sent/)
  // An id opencode does not know has no parent, so it is refused too: 1.x
  // would otherwise start a fresh child under it.
  assert.match((await refuseForeignFollowUp("task", { task_id: "ses_gone" }, PARENT))!, /ses_gone/)
  // A fresh dispatch looks nothing up.
  const before = lookups.length
  assert.equal(await refuseForeignFollowUp("task", { ...TASK_ARGS }, PARENT), null)
  assert.equal(lookups.length, before)
})

test("a batch with one foreign follow-up is refused whole", async () => {
  setOpencodeClient(parentsClient({ [OWN_CHILD]: PARENT, [FOREIGN]: "ses_other" }).client)
  const refused = await refuseForeignFollowUp(
    TASK_BATCH_TOOL_NAME,
    { tasks: [{ task_id: OWN_CHILD }, { prompt: "fresh" }, { task_id: FOREIGN }] },
    PARENT,
  )
  assert.match(refused!, /ses_foreign is not a subagent of this conversation, so none of this batch's tasks were started/)
})

test("with no opencode session id a follow-up fails closed and nothing is looked up", async () => {
  const { client, lookups } = parentsClient({ [OWN_CHILD]: PARENT })
  setOpencodeClient(client)
  for (const caller of [undefined, "default"]) {
    const refused = await refuseForeignFollowUp("task", { task_id: OWN_CHILD }, caller)
    assert.match(refused!, /this turn has no opencode session id\), so nothing was sent/)
  }
  assert.deepEqual(lookups, [])
  // A fresh dispatch is not a follow-up and is never refused for it.
  assert.equal(await refuseForeignFollowUp("task", { ...TASK_ARGS }, undefined), null)
})

test("over a real proxy server on opencode 1.x the check runs before anything is queued", async () => {
  _resetBackgroundTasks()
  setOpencodeClient(parentsClient({ [OWN_CHILD]: PARENT, [FOREIGN]: "ses_other" }).client)
  const { srv, queued } = await serverFor({}, "optional")
  try {
    const foreign = await callTool(srv, 1, "task", { ...TASK_ARGS, task_id: FOREIGN })
    assert.equal(foreign.json.error, undefined, "MCP results only, never JSON-RPC errors")
    assert.equal(foreign.json.result.isError, true)
    assert.match(foreign.json.result.content[0].text, /not a subagent of this conversation/)

    const batch = await callTool(srv, 2, TASK_BATCH_TOOL_NAME, {
      tasks: [{ ...TASK_ARGS }, { ...TASK_ARGS, task_id: FOREIGN }],
    })
    assert.equal(batch.json.result.isError, true)
    assert.deepEqual(queued, [], "a refused follow-up starts nothing, a batch none of its tasks")

    const own = await callTool(srv, 3, "task", { ...TASK_ARGS, task_id: OWN_CHILD })
    assert.equal(own.json.result.isError, false)
    const fresh = await callTool(srv, 4, "task", { ...TASK_ARGS, background: true })
    assert.equal(fresh.json.result.isError, false)
    assert.deepEqual(
      queued.map((call) => call.input.task_id ?? "fresh"),
      [OWN_CHILD, "fresh"],
    )
  } finally {
    await srv.close()
  }
})

test("opencode 2 and a 1.x host without background subagents are not checked", async () => {
  _resetBackgroundTasks()
  const { client, lookups } = parentsClient({ [FOREIGN]: "ses_other" })
  setOpencodeClient(client)
  for (const [config, mode] of [
    // opencode 2 refuses a foreign id itself (2.2.7, 2.5.1).
    [{ hostApi: "v2" }, "always"],
    [{ hostApi: "v2" }, "optional"],
    // No background subagents: no steering, and a default 1.x install's
    // `task` behaves exactly as before.
    [{}, "unsupported"],
  ] as const) {
    const { srv, queued } = await serverFor(config, mode)
    try {
      const res = await callTool(srv, 1, "task", { ...TASK_ARGS, task_id: FOREIGN })
      assert.equal(res.json.result.isError, false, `${mode} ${JSON.stringify(config)}`)
      assert.equal(queued.length, 1)
    } finally {
      await srv.close()
    }
  }
  assert.deepEqual(lookups, [])
})

test("a guard that throws refuses the call rather than letting it through", async () => {
  const srv = await createProxyMcpServer(DEFAULT_PROXY_TOOLS, undefined, undefined, {
    taskIdGuard: async () => {
      throw new Error("lookup exploded")
    },
  })
  const queued: string[] = []
  srv.calls.on("call", (call: ProxyToolCall) => {
    queued.push(call.toolName)
    call.resolve({ kind: "text", text: "ran" })
  })
  try {
    const res = await callTool(srv, 1, "task", { ...TASK_ARGS, task_id: OWN_CHILD })
    assert.equal(res.json.result.isError, true)
    assert.match(res.json.result.content[0].text, /could not be checked against this\s+conversation, so nothing was sent/)
    // Every other tool never asks it.
    const bash = await callTool(srv, 2, "bash", { command: "true", description: "noop" })
    assert.equal(bash.json.result.isError, false)
    assert.deepEqual(queued, ["bash"])
  } finally {
    await srv.close()
  }
})

// --- maxBackgroundSubagents ---------------------------------------------------

test("a follow-up to the running child is not counted as a new subagent", async () => {
  _resetBackgroundTasks()
  setOpencodeClient(parentsClient({}, { ses_busy: { type: "busy" } }).client)
  noteBackgroundDispatchResult("k", { kind: "text", text: '<task id="ses_busy" state="running">' })

  // Cap 1, one running: a follow-up to it starts nothing new.
  assert.equal(await admitBackgroundDispatch("task", { background: true, task_id: "ses_busy" }, 1), null)
  // On opencode 2.3 and later every call is a background one, the follow-up too.
  assert.equal(await admitBackgroundDispatch("task", { task_id: "ses_busy" }, 1, undefined, true), null)
  // A fresh dispatch is still refused, and so is a follow-up plus a fresh one.
  assert.notEqual(await admitBackgroundDispatch("task", { background: true }, 1), null)
  const batch = await admitBackgroundDispatch(
    TASK_BATCH_TOOL_NAME,
    { tasks: [{ background: true, task_id: "ses_busy" }, { background: true }] },
    1,
  )
  assert.match((batch as { message: string }).message, /0 are running now, and this batch would start 2 more/)
  // Under a cap of 2 the same batch fits: the running child is counted once.
  assert.equal(
    await admitBackgroundDispatch(
      TASK_BATCH_TOOL_NAME,
      { tasks: [{ background: true, task_id: "ses_busy" }, { background: true }] },
      2,
    ),
    null,
  )
})

test("a follow-up to a finished child still counts: it runs again", async () => {
  _resetBackgroundTasks()
  setOpencodeClient(
    parentsClient({}, { ses_busy: { type: "busy" }, ses_done: { type: "idle" } }).client,
  )
  noteBackgroundDispatchResult("k", { kind: "text", text: '<task id="ses_busy" state="running">' })
  noteBackgroundDispatchResult("k", { kind: "text", text: '<task id="ses_done" state="running">' })
  const refused = await admitBackgroundDispatch("task", { background: true, task_id: "ses_done" }, 1)
  assert.match((refused as { message: string }).message, /1 is running now, and this dispatch would start 1 more/)
  assert.equal(await admitBackgroundDispatch("task", { background: true, task_id: "ses_done" }, 2), null)
})
