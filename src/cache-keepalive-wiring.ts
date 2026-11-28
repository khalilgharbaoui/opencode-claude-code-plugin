/**
 * What the cache keepalive (`src/cache-keepalive.ts`, h #g330) asks of the
 * rest of the plugin, in one place: the live process for a key, whether it is
 * busy, whether the conversation is a subagent's, whether the account is
 * limited, and the ping itself. Kept apart from the scheduler because these
 * reach into the session manager, which imports the scheduler to cancel an
 * entry wherever a key's process changes.
 */

import { isAccountKnownUnavailable } from "./account-failover.js"
import { accountUsageAtOrOver } from "./account-usage.js"
import {
  KEEPALIVE_PING_TIMEOUT_MS,
  KEEPALIVE_QUESTION,
  cacheTtlWritten,
  scheduleKeepalive,
  type CacheTtl,
  type KeepaliveDeps,
  type KeepalivePlan,
} from "./cache-keepalive.js"
import { detectCliVersion } from "./cli-version.js"
import { watchChildSession } from "./runtime-status.js"
import {
  claudeSessionIsWriting,
  peekActiveProcess,
  type ActiveProcess,
} from "./session-manager.js"
import { isSideQuestionPending, requestSideQuestion } from "./side-question.js"

/** Whether the plugin knows this account cannot serve right now. */
export function keepaliveAccountLimited(account: string): boolean {
  return isAccountKnownUnavailable(account) || accountUsageAtOrOver(account, 100)
}

/** The deps one conversation's keepalive runs with. */
export function keepaliveDepsFor(cliPath: string, affinity: string): KeepaliveDeps {
  // Started now and read at fire time, nearly an hour later, so a subagent's
  // conversation is known for one by then (`watchChildSession` caches it).
  const childSession = watchChildSession(affinity)
  return {
    currentProcess: (key) => peekActiveProcess(key),
    isBusy: (key, process) =>
      claudeSessionIsWriting(key) || (process as ActiveProcess).lineEmitter.listenerCount("line") > 0,
    asidePending: (process) => isSideQuestionPending(process as ActiveProcess),
    childSession,
    isAccountLimited: keepaliveAccountLimited,
    ping: async (process) => {
      await requestSideQuestion(process as ActiveProcess, KEEPALIVE_QUESTION, {
        cliVersion: await detectCliVersion(cliPath),
        timeoutMs: KEEPALIVE_PING_TIMEOUT_MS,
      })
    },
  }
}

/**
 * The TTL a process last wrote, kept across turns: a call that read
 * everything and wrote nothing says nothing about it, and the entries it read
 * keep the TTL they were written with.
 */
const lastWrittenTtl = new WeakMap<object, CacheTtl>()

/** After a served turn on `sessionKey`: plan its idle stretch. */
export function scheduleCacheKeepaliveAfterTurn(input: {
  cap: number
  sessionKey: string
  affinity: string
  cliPath: string
  account: string
  failed: boolean
  lastCallUsage: unknown
  lastCallAt: number | undefined
}): KeepalivePlan | null {
  if (input.cap <= 0) return null
  const process = peekActiveProcess(input.sessionKey)
  if (!process) return null
  const written = cacheTtlWritten(input.lastCallUsage)
  if (written) lastWrittenTtl.set(process, written)
  const deps = keepaliveDepsFor(input.cliPath, input.affinity)
  return scheduleKeepalive({
    cap: input.cap,
    key: input.sessionKey,
    process,
    account: input.account,
    interactive: !!process.interactiveControl || process.asideTransport?.interactive === true,
    affinity: input.affinity,
    failed: input.failed,
    ttl: written ?? lastWrittenTtl.get(process),
    lastCallAt: input.lastCallAt,
    accountLimited: keepaliveAccountLimited(input.account),
    // Known at once when an earlier turn already asked opencode.
    childSession: deps.childSession(),
    usage: input.lastCallUsage,
    deps,
  })
}
