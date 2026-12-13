import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const fixtureDir = fileURLToPath(new URL('.', import.meta.url))
const canaryPath = fileURLToPath(new URL('../../../../scripts/firewall-canary.mjs', import.meta.url))
const chromiumPath = path.join(fixtureDir, 'mock-chromium.mjs')
const launcherPath = path.join(fixtureDir, 'mock-launcher.sh')
const gidcheckPath = path.join(fixtureDir, 'mock-gidcheck.mjs')
const fwctlPath = path.join(fixtureDir, 'mock-fwctl.mjs')

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function sha256(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex')
}

async function makeFixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-canary-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}))
  const gid = options.gid ?? process.getgid()
  const manifest = {
    version: 1,
    anchor: 'com.apple/dsh-agent-browser',
    fwctl: fwctlPath,
    gidcheck: gidcheckPath,
    allowlist: '/usr/local/libexec/dsh-agent-browser/chromium-allowlist.txt',
    slots: [
      { id: 'ab-00', group: 'fixture-ab-00', gid, proxyPort: await freePort(), launcher: launcherPath, launcherSha256: await sha256(launcherPath) },
      { id: 'ab-01', group: 'fixture-ab-01', gid: process.getgid(), proxyPort: await freePort(), launcher: launcherPath, launcherSha256: await sha256(launcherPath) },
    ],
  }
  if (options.corruptHash) manifest.slots[0].launcherSha256 = '0'.repeat(64)
  const manifestPath = path.join(root, 'manifest.json')
  await fs.writeFile(manifestPath, JSON.stringify(manifest))
  return { root, manifest, manifestPath }
}

async function runCanary({ manifestPath, env = {} }) {
  try {
    const result = await execFileAsync(process.execPath, [
      canaryPath,
      '--slot', 'ab-00',
      '--chromium', chromiumPath,
      '--manifest', manifestPath,
      '--fixture',
    ], {
      env: { ...process.env, FIREWALL_FIXTURE_MANIFEST: manifestPath, ...env },
      maxBuffer: 4 * 1024 * 1024,
      timeout: 60_000,
    })
    return { code: 0, ...result }
  } catch (error) {
    if (error.killed) throw error
    return { code: error.code, stdout: error.stdout, stderr: error.stderr }
  }
}

function parseReport(result) {
  assert.equal(typeof result.stdout, 'string', `missing stdout; stderr=${result.stderr}`)
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    error.message += `; stdout=${result.stdout}; stderr=${result.stderr}`
    throw error
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

async function assertClean(report) {
  assert.equal(report.cleanup.status, 'PASS', JSON.stringify(report.cleanup))
  assert.equal(report.cleanup.processesExited, true)
  assert.equal(report.cleanup.runtimeRemoved, true)
  assert.equal(report.cleanup.profileRemoved, true)
  assert.equal(report.cleanup.proxiesClosed, true)
  assert.equal(report.cleanup.serversClosed, true)
  const reused = new Set(report.cleanup.reusedPids ?? [])
  for (const pid of report.cleanup.trackedPids ?? []) {
    if (!reused.has(pid)) assert.equal(pidAlive(pid), false, `pid ${pid} survived`)
  }
  if (report.cleanup.runtimeDir) assert.equal(await fs.access(report.cleanup.runtimeDir).then(() => true, () => false), false)
  if (report.cleanup.profileDir) assert.equal(await fs.access(report.cleanup.profileDir).then(() => true, () => false), false)
}

test('fixture canary passes real local proxy/TCP/UDP controls and cleans every process', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t)
  const result = await runCanary({ manifestPath: fixture.manifestPath })
  const report = parseReport(result)
  assert.equal(result.code, 0, JSON.stringify(report))
  assert.equal(report.mode, 'fixture')
  assert.equal(report.status, 'PASS')
  assert.equal(report.slot.id, 'ab-00')
  assert.equal(report.processGid.ok, true)
  assert.equal(report.processGid.expectedGid, process.getgid())
  assert.equal(report.tcp.ownProxyTcp.ok, true)
  assert.equal(report.tcp.proxyHttps.ok, true)
  assert.equal(report.tcp.proxyExternalHttps.ok, true)
  assert.equal(report.tcp.otherLocal.blocked, true)
  assert.equal(report.tcp.externalDirect.blocked, true)
  assert.equal(report.hostControl.crossProxyTcp.ok, true)
  assert.notEqual(report.fixtures.controlStunPort, report.fixtures.stunPort)
  assert.notEqual(report.fixtures.controlQuicPort, report.fixtures.quicPort)
  assert.equal(report.udp.firewall.stun.packets, 0)
  assert.equal(report.udp.firewall.quic.initial, 0)
  assert.ok(report.udp.control.stun.bindingRequests > 0)
  assert.ok(report.udp.control.quic.initial > 0)
  assert.equal(report.hostControl.localTcp.ok, true)
  assert.equal(report.crossSession.blocked, true)
  assert.equal(report.crossSession.fromSlot, 'ab-00')
  assert.equal(report.crossSession.toSlot, 'ab-01')
  assert.ok(report.pending.includes('real root canary not run in fixture mode'))
  await assertClean(report)
})

test('reverse sample fails when the launcher does not run under the slot gid', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t, { gid: process.getgid() + 1 })
  const result = await runCanary({ manifestPath: fixture.manifestPath })
  const report = parseReport(result)
  assert.equal(result.code, 1, JSON.stringify(report))
  assert.equal(report.status, 'FAIL')
  assert.equal(report.processGid.ok, false)
  assert.equal(report.processGid.expectedGid, process.getgid() + 1, JSON.stringify(report))
  assert.ok(report.errors.some(error => /gid/iu.test(error)))
  await assertClean(report)
})

test('crashing fixture Chromium and its child are reaped and runtime/profile are removed', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t)
  const result = await runCanary({ manifestPath: fixture.manifestPath, env: { FIREWALL_FIXTURE_CRASH_AFTER_MS: '100' } })
  const report = parseReport(result)
  assert.equal(result.code, 1, JSON.stringify(report))
  assert.equal(report.status, 'FAIL')
  assert.ok(report.errors.some(error => /exit|crash|closed/iu.test(error)))
  await assertClean(report)
})

test('the loopback echo fixture completes a real WebSocket handshake and frame echo', { timeout: 10_000 }, async () => {
  const { startTcpEchoServer } = await import('../../../../scripts/firewall-canary.mjs')
  const server = await startTcpEchoServer()
  try {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`)
    const echoed = new Promise((resolve, reject) => {
      socket.addEventListener('open', () => socket.send('ping'), { once: true })
      socket.addEventListener('message', event => resolve(event.data), { once: true })
      socket.addEventListener('error', () => reject(new Error('WebSocket echo failed')), { once: true })
    })
    assert.equal(await echoed, 'pong')
    socket.close()
  } finally {
    await server.close()
  }
})

test('control evaluation accepts the real browser otherLocal echo result', async () => {
  const { evaluateControlResults } = await import('../../../../scripts/firewall-canary.mjs')
  const report = { controlProbes: {}, pending: [], errors: [] }
  evaluateControlResults(report, {
    ownProxyTcp: { ok: true },
    proxyHttps: { ok: true },
    otherLocal: { ok: true, echo: 'pong' },
    externalDirect: { ok: true },
  }, true)
  assert.deepEqual(report.pending, [])
  assert.deepEqual(report.errors, [])
})

test('fwctl success with an invalid JSON shape fails closed', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t)
  const result = await runCanary({ manifestPath: fixture.manifestPath, env: { FIREWALL_FIXTURE_FWCTL_INVALID_STATUS: '1' } })
  const report = parseReport(result)
  assert.equal(result.code, 1, JSON.stringify(report))
  assert.equal(report.status, 'FAIL')
  assert.ok(report.errors.some(error => /fwctl|status|pfEnabled|anchor|rules/iu.test(error)))
  await assertClean(report)
})

test('gidcheck success with an invalid JSON shape fails closed', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t)
  const result = await runCanary({ manifestPath: fixture.manifestPath, env: { FIREWALL_FIXTURE_GIDCHECK_INVALID: '1' } })
  const report = parseReport(result)
  assert.equal(result.code, 1, JSON.stringify(report))
  assert.equal(report.status, 'FAIL')
  assert.ok(report.errors.some(error => /gidcheck|gid/iu.test(error)))
  await assertClean(report)
})

test('zero UDP is not accepted when the primary STUN probe did not run', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t)
  const result = await runCanary({ manifestPath: fixture.manifestPath, env: { FIREWALL_FIXTURE_FAIL_PRIMARY_PROBE: 'stun' } })
  const report = parseReport(result)
  assert.equal(result.code, 1, JSON.stringify(report))
  assert.equal(report.status, 'FAIL')
  assert.ok(report.errors.some(error => /STUN probe did not run/iu.test(error)))
  await assertClean(report)
})

test('a real canary without the root installer manifest is UNVER/pending, never PASS', { timeout: 30_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fw-canary-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}))
  const manifestPath = path.join(root, 'missing-manifest.json')
  let result
  try {
    result = await execFileAsync(process.execPath, [
      canaryPath,
      '--slot', 'ab-00',
      '--chromium', chromiumPath,
      '--manifest', manifestPath,
    ], { maxBuffer: 4 * 1024 * 1024, timeout: 30_000 })
  } catch (error) {
    assert.equal(error.code, 2)
    result = error
  }
  const report = JSON.parse(result.stdout)
  assert.equal(report.mode, 'real')
  assert.equal(report.status, 'UNVER')
  assert.equal(report.realCanaryPending, true)
  assert.ok(report.pending.some(item => /root canary pending/u.test(item)))
  assert.equal(report.cleanup.status, 'PASS')
})

test('a corrupt launcher hash fails closed before any browser process starts', { timeout: 90_000 }, async t => {
  const fixture = await makeFixture(t, { corruptHash: true })
  const result = await runCanary({ manifestPath: fixture.manifestPath })
  const report = parseReport(result)
  assert.equal(result.code, 1, JSON.stringify(report))
  assert.equal(report.status, 'FAIL')
  assert.ok(report.errors.some(error => /sha256|hash/iu.test(error)))
  assert.equal(report.cleanup.trackedPids.length, 0)
  await assertClean(report)
})
