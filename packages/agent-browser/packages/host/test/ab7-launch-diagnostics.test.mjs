import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CdpPipeClient } from '../src/cdp-pipe.js'
import { ERROR_CODES } from '../src/errors.js'
import { macHelperSkipReason } from './helpers/environment.mjs'

// F2P for CI run 49122252014 attempt 1 (macos-latest, Node 24):
//
//   ✖ real Chromium concurrent first opens … (297.769583ms)
//     Error [HostError]: CDP pipe closed
//         at CdpPipeClient.onClose (src/cdp-pipe.js:88:46)
//     code: 'CONNECTION_LOST', details: {}
//
// `details: {}` is the defect being fixed. The helper logs every start-up stage
// into <runtimeDir>/helper.log, and the launcher deleted that directory before
// anybody could read it, so an intermittent death stayed un-explainable from the
// log. These tests pin the snapshot and its arrival on the surfaced error. They
// add and read files only; this suite deletes nothing.

const hostRoot = new URL('../', import.meta.url)
const helperModule = new URL('helper/sandbox-launch.mjs', hostRoot)
const fixturePath = fileURLToPath(new URL('helper/test-fixtures/fake-chromium.mjs', hostRoot))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const api = () => import(helperModule.href)

async function tempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  await fs.chmod(dir, 0o700)
  return dir
}

test('F2P: the launcher exposes a synchronous start-up diagnostics reader', async () => {
  const module = await api()
  assert.equal(typeof module.readLaunchDiagnosticsSync, 'function',
    'readLaunchDiagnosticsSync must be exported: it is the only thing that can read helper.log before cleanup removes it')
})

test('F2P: diagnostics snapshot keeps the helper stage log and the recorded pids', async t => {
  const module = await api()
  assert.equal(typeof module.readLaunchDiagnosticsSync, 'function', 'see the previous test')
  const runtimeDir = await tempDir('dsh-ab-diag-')
  const logPath = path.join(runtimeDir, 'helper.log')
  const marker = `helper: execv Chromium: Resource temporarily unavailable (synthetic stage) ${process.pid}`
  await fs.writeFile(logPath, `helper starting pid=1\nChromium spawned pid=2\n${marker}\n`, { mode: 0o600 })
  const diagnostics = module.readLaunchDiagnosticsSync({ runtimeDir, logPath, readyPath: path.join(runtimeDir, 'ready.json'), spawnPath: path.join(runtimeDir, 'spawn.json') }, { ready: { helperPid: process.pid, chromiumPid: 2147483640 } })
  assert.equal(diagnostics.logSeen, true, 'the stage log must be read')
  assert.ok(diagnostics.logTail.includes('execv Chromium'), 'the stage text must survive into the snapshot')
  assert.equal(diagnostics.error, null, 'a diagnostics read must never report a failure of its own')
  // The last lines are what names the stage; assert the tail is a tail, not a head.
  assert.ok(diagnostics.logTail.trimEnd().split('\n').at(-1).includes('execv Chromium'),
    'the LAST line must be in the tail: it is the stage the helper died on')
  // helperPid was pointed at THIS process and chromiumPid above the pid ceiling:
  // alive must be reported from the kernel, not guessed.
  assert.equal(diagnostics.helperAlive, true)
  assert.equal(diagnostics.chromiumAlive, false)
  assert.equal(diagnostics.readySeen, false)
  assert.ok(diagnostics.runtimeDir.endsWith(path.basename(runtimeDir)))
  // Kept on purpose (the no-delete rule) and named out loud so a human decides.
  t.diagnostic(`scratch dir left in place, nothing deleted: ${runtimeDir}`)
})

test('P2P reverse sample: an unreadable launch reports absence, never a fake cause and never throws', () => {
  // This is the "must not over-report" side: when there is no helper.log, the
  // snapshot must say so instead of inventing a stage or throwing away the real
  // error by crashing the diagnostic path.
  return api().then(module => {
    if (typeof module.readLaunchDiagnosticsSync !== 'function') throw new Error('reader missing')
    const gone = path.join(os.tmpdir(), 'dsh-ab-diag-does-not-exist-42')
    const diagnostics = module.readLaunchDiagnosticsSync(
      { runtimeDir: gone, logPath: path.join(gone, 'helper.log'), readyPath: path.join(gone, 'ready.json'), spawnPath: path.join(gone, 'spawn.json') },
      { ready: {} },
    )
    assert.equal(diagnostics.logSeen, false, 'no log must mean no log, not an empty cause')
    assert.equal(diagnostics.logTail, null)
    assert.equal(diagnostics.logError, 'ENOENT')
    assert.equal(diagnostics.error, null, 'a missing file is absence, not a diagnostic failure')
    assert.equal(diagnostics.helperPid, null)
    assert.equal(diagnostics.helperAlive, null, 'unknown pid must not be guessed alive or dead')
    // And the snapshot must still be a plain object that survives JSON (the CI
    // reporter prints `details`, so it has to be serialisable).
    assert.ok(JSON.stringify(diagnostics).includes('"logSeen":false'))
  })
})

test('F2P: pipe death carries the launch snapshot in details.startup', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const snapshot = { runtimeDir: '/tmp/x', logSeen: true, logTail: 'helper: Chromium wrapper exited (72)\n' }
  const client = new CdpPipeClient({
    input,
    output,
    timeoutMs: 100,
    closeDetails: () => snapshot,
  })
  const pending = client.send('Page.enable')
  output.emit('close')
  await assert.rejects(pending, error => {
    assert.equal(error.code, ERROR_CODES.CONNECTION_LOST)
    assert.equal(error.message, 'CDP pipe closed')
    assert.deepEqual(error.details.startup, snapshot, 'the launcher snapshot must ride on the error that the CI log prints')
    return true
  })
})

test('F2P: a write failure (EPIPE shape) carries the launch snapshot too', async () => {
  // The repro surfaced CDP_ERROR + cause EPIPE, not CONNECTION_LOST: whichever
  // shape the kernel picks, the stage must come with it.
  const input = new PassThrough()
  const output = new PassThrough()
  const snapshot = { logSeen: true, logTail: 'helper: write to Chromium failed: Broken pipe\n' }
  assert.ok(snapshot.logTail)
  const client = new CdpPipeClient({ input, output, timeoutMs: 100, closeDetails: () => snapshot })
  input.destroy(new Error('write EPIPE'))
  await assert.rejects(client.send('Page.enable'), error => {
    // The kernel may report the death as CONNECTION_LOST (close), as a CDP_ERROR
    // wrapping EPIPE (write callback), or as the raw transport error (stream
    // 'error' first). Whichever shape wins, the launch snapshot must be on it:
    // that is the whole point, and pinning one code would be pinning an accident.
    assert.ok(error.details?.startup, `a transport death must not surface as details: {}, got code=${error.code}`)
    assert.ok(typeof error.details.startup === 'object')
    return true
  })
})

test('P2P reverse sample: a client with no launcher context keeps the original error shape', async () => {
  // Guards against the patch inventing a `startup` key (or a false cause) for
  // every CdpPipeClient user that never had a helper to diagnose.
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new CdpPipeClient({ input, output, timeoutMs: 100 })
  const pending = client.send('Page.enable')
  output.emit('close')
  await assert.rejects(pending, error => {
    assert.equal(error.code, ERROR_CODES.CONNECTION_LOST)
    assert.deepEqual(error.details, {}, 'no launcher, no launch diagnostics')
    return true
  })
})

// End-to-end shape of the CI failure, with a REAL helper and a REAL pipe death.
// Gated like the rest of the macOS suite: absence of the helper prints a skip
// reason; a helper that exists but cannot be diagnosed stays red.
test('F2P: killing the helper makes the stage log reach the caller (real pipe, no mock)', async t => {
  const skip = macHelperSkipReason()
  if (skip) {
    t.diagnostic(`SKIP real helper diagnostics: ${skip}`)
    t.skip(skip)
    return
  }
  const module = await api()
  const dir = await tempDir('dsh-ab-fixture-')
  const wrapper = path.join(dir, 'fake-chromium')
  await fs.writeFile(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fixturePath}" "$@"\n`, { mode: 0o700 })
  await fs.chmod(wrapper, 0o700)
  const profileDir = await tempDir('dsh-ab-diag-profile-')
  const launchOptions = {
    chromiumPath: wrapper,
    chromiumCommandHint: fixturePath,
    profileDir,
    chromiumArgs: ['--no-first-run', '--disable-default-apps'],
    launchTimeoutMs: 45_000,
    handshakeTimeoutMs: 15_000,
    readyMaxAgeMs: 60_000,
  }
  let launch
  try {
    launch = await module.launchSandboxChromium(launchOptions)
  } catch (error) {
    // Only an ABSENT capability may skip. A helper that exists and fails to
    // launch (or a fixture that is mis-built, as this one once was) must stay red,
    // otherwise the skip hides the very defect this file is about.
    const absent = error.code === 'UNSUPPORTED_PLATFORM' || error.code === 'HELPER_APP_MISSING'
      || /cannot read|no such file|ENOENT/iu.test(String(error.message ?? ''))
    assert.ok(absent, `real helper launch failed for a non-environment reason: ${error.code ?? error.name}: ${error.message}`)
    t.diagnostic(`real helper absent on this machine: ${error.code ?? error.name}: ${error.message}`)
    t.skip(`real helper absent: ${error.code ?? error.message}`)
    return
  }
  assert.ok(launch, 'launchSandboxChromium must return a launch')
  try {
    const cdp = new CdpPipeClient({
      input: launch.socket,
      output: launch.socket,
      timeoutMs: 15_000,
      closeDetails: () => launch.startupDiagnostics,
    })
    const marker = `helper: synthetic stage marker for diagnostics assertion pid=${launch.ready.chromiumPid}`
    await fs.appendFile(launch.context.logPath, `${marker}\n`, { mode: 0o600 })
    const pending = cdp.send('Page.enable').catch(error => error)
    // The CI condition, produced on purpose: the helper goes away mid-flight.
    assert.notEqual(launch.ready.helperPid, process.pid, 'the helper must be a separate process before we kill it')
    assert.notEqual(launch.ready.helperPid, -1)
    process.kill(launch.ready.helperPid, 'SIGKILL')
    const error = await pending
    assert.ok(error instanceof Error, 'a dead pipe must fail the command')
    const seen = JSON.stringify(error.details ?? {})
    t.diagnostic(`surfaced: code=${error.code} details=${seen.slice(0, 400)}`)
    assert.ok(seen.includes('synthetic stage marker') || error.message.includes('synthetic stage marker'),
      `the helper's last stage must arrive with the error, got code=${error.code} details=${seen.slice(0, 200)}`)
  } finally {
    await launch.dispose().catch(() => {})
    t.diagnostic(`launch runtime dir handled by the product's own cleanup path: ${launch.context.runtimeDir}`)
  }
})
