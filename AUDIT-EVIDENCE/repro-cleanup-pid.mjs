// Deterministic minimal repro for the CI CLEANUP_INCOMPLETE family.
// Hypothesis: cleanupLaunch's FINAL liveness gate is identity-blind. When the
// recorded helperPid has been recycled to a process we cannot verify/kill
// (different uid => EPERM, or simply a foreign command), the terminate phase
// correctly declines to act (returns false) but the final gate still reports
// "Helper or Chromium process is still alive" and retains runtime data, even
// though NOTHING of ours is running. On CI macOS runners, pid churn makes
// this a race; locally we force it with pid 1 (root launchd).
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const m = await import('./helper/sandbox-launch.mjs')
const fixturePath = fileURLToPath(new URL('./helper/test-fixtures/fake-chromium.mjs', import.meta.url))
const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-repro-profile-'))
await fs.chmod(profileDir, 0o700)
const wrapper = path.join(profileDir, 'fake-chromium')
await fs.writeFile(wrapper, `#!/bin/sh\nexec ${process.execPath} ${fixturePath} "$@"\n`, { mode: 0o700 })
await fs.chmod(wrapper, 0o700)

const context = await m.createLaunch({ chromiumPath: wrapper, chromiumCommandHint: fixturePath, profileDir, chromiumArgs: ['--no-first-run'] })
const nowMs = Date.now()
// pid 1: always alive, always EPERM to signal for an unprivileged process,
// and its command (/sbin/launchd) never matches our helper or chromium paths.
const readyRecord = {
  protocolVersion: m.PROTOCOL_VERSION,
  launchId: context.launchId,
  token: context.token,
  hostPid: process.pid,
  socketPath: context.socketPath,
  chromiumPath: context.chromiumPath,
  helperPid: ,
  chromiumPid: ,
  processGroupId: ,
  readyAtMs: nowMs,
}
await fs.writeFile(context.readyPath, JSON.stringify(readyRecord) + '\n', { mode: 0o600 })
try {
  await m.cleanupLaunch(context, readyRecord)
  console.log('OUTCOME: no-throw (cleaned)')
} catch (error) {
  console.log('OUTCOME:', error.code ?? 'ERR', error.message, JSON.stringify(error.details ?? {}))
}
// Now the REAL recycling case: a LIVE FOREIGN process (not ours) holds the
// recorded pids. pid 1 doubles as "alive + unverifiable-by-kill".
// Expected after fix: the final gate must ask WHO is at that pid, not only
// whether the pid exists; a foreign resident must NOT count as our helper.
await fs.rm(context.readyPath, { force: true })
