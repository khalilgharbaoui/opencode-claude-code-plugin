import type { ClaudeStreamMessage } from "./types.js"

const READINGS_LIMIT = 256

type Reading = { readonly claudeSessionId: string; readonly prompt: number }

const readings = new Map<string, Reading>()

export function recordContextReading(
  sessionKey: string,
  claudeSessionId: string | undefined,
  usage: ClaudeStreamMessage["usage"],
): void {
  const prompt =
    (usage?.input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0)
  if (!claudeSessionId || prompt <= 0) return
  readings.delete(sessionKey)
  readings.set(sessionKey, { claudeSessionId, prompt })
  if (readings.size > READINGS_LIMIT) readings.delete(readings.keys().next().value!)
}

/**
 * The reading a Claude session starts with when no turn of it has ended yet:
 * its first step that ends on a proxied call records that call's context, and
 * every later step on the same session repeats it until a `result` records
 * the real one. A subagent has only that first turn, so without this every
 * step reported zeros, opencode 2 had nothing measured to start from, and it
 * estimated the whole context before each step and compacted on it.
 *
 * Recorded only while it is at most half of the model's window: opencode
 * compacts near 85% of it, so a value this low can never set off a compaction
 * with a call parked, the case h #g225 rules out for a replayed thread.
 * Returns whether a reading now exists for this Claude session.
 */
export function seedContextReading(
  sessionKey: string,
  claudeSessionId: string | undefined,
  usage: ClaudeStreamMessage["usage"],
  contextWindow: number,
): boolean {
  if (!claudeSessionId) return false
  if (frozenContextUsage(sessionKey, claudeSessionId)) return true
  const prompt =
    (usage?.input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0)
  if (prompt <= 0 || prompt > contextWindow / 2) return false
  recordContextReading(sessionKey, claudeSessionId, usage)
  return true
}

export function frozenContextUsage(
  sessionKey: string,
  claudeSessionId: string | undefined,
): ClaudeStreamMessage["usage"] {
  const reading = readings.get(sessionKey)
  if (!reading || !claudeSessionId || reading.claudeSessionId !== claudeSessionId) return undefined
  return {
    input_tokens: 0,
    cache_read_input_tokens: reading.prompt,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
  }
}

export function forgetContextReadings(affinity: string): void {
  const marker = `::${affinity}::context=`
  for (const key of [...readings.keys()]) {
    if (key.includes(marker)) readings.delete(key)
  }
}
