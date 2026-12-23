/**
 * Another opencode process on the same machine, for
 * test/session-claim-stream.test.ts (h #g353). Run with `node --import tsx`,
 * with the test process's environment, so it shares its `XDG_STATE_HOME`: the
 * claim directory and the resume store are the same files the test's own
 * plugin reads. It imports no `test/isolate.ts` for exactly that reason.
 *
 * `hold`: take the session's claim, keep needing it, and wait to be killed.
 * `serve`: take the claim, write the resume record a served turn would leave,
 * let the claim go and exit, as a process that answered the session and went
 * idle does.
 */
import { abandonSessionClaim, claimSession, registerClaimBusyCheck } from "../../../src/session-claim.js"
import { recordResumePoint } from "../../../src/session-resume-store.js"

const config = JSON.parse(process.argv[2] ?? "{}")

if (config.mode === "hold") {
  registerClaimBusyCheck((sessionID) => sessionID === config.session)
  const claim = await claimSession(config.session)
  process.stdout.write(JSON.stringify({ claimed: claim.ok, pid: process.pid }) + "\n")
  setInterval(() => {}, 1_000)
} else if (config.mode === "serve") {
  const claim = await claimSession(config.session)
  recordResumePoint(config.key, config.claudeSessionId, config.prompt, config.cliPath, {
    configDir: config.configDir,
  })
  abandonSessionClaim(config.session)
  process.stdout.write(JSON.stringify({ claimed: claim.ok, pid: process.pid }) + "\n")
  process.exit(0)
} else {
  process.stderr.write(`unknown mode ${String(config.mode)}\n`)
  process.exit(2)
}
