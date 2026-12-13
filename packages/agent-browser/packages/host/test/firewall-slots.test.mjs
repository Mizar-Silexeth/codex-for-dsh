import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  FirewallSlotAllocator,
  cleanupStaleFirewallReclaimGuards,
  createFirewallLockBackend,
  loadFirewallManifest,
  renderPfRules,
  validateFirewallManifest,
} from '../src/firewall-slots.js'
import { firewallLockSkipReason } from './helpers/environment.mjs'

// Exactly seven tests below drive the REAL default maintenance lock, which
// spawns /usr/bin/shlock — a binary that exists on macOS (and INN) but not on
// a Linux runner (run 49090512639: `spawn /usr/bin/shlock ENOENT`). Everything
// else in this file uses an injected lock backend and stays portable, so it
// keeps running on every platform. These seven print the reason and skip only
// where the binary is genuinely absent; on macOS nothing changes.
const realShlockSkipReason = firewallLockSkipReason()
function realShlockTest(name, optionsOrFn, maybeFn) {
  const [options, fn] = typeof optionsOrFn === 'function' ? [{}, optionsOrFn] : [optionsOrFn, maybeFn]
  return test(name, options, async t => {
    if (realShlockSkipReason) {
      t.diagnostic(`SKIP ${name}: ${realShlockSkipReason}`)
      t.skip(realShlockSkipReason)
      return
    }
    return fn(t)
  })
}

const ROOT = '/usr/local/libexec/dsh-agent-browser'
const MANIFEST_PATH = path.join(ROOT, 'manifest.json')
const HOST_GIDS = Object.freeze([20, 20, 20])
const DEAD_TOKEN = ['11111111', '1111', '4111', '8111', '111111111111'].join('-')
const LIVE_TOKEN = ['22222222', '2222', '4222', '8222', '222222222222'].join('-')

function launcherPath(id) {
  return path.join(ROOT, 'slots', id, 'chromium-launcher')
}

function makeManifest(count = 2) {
  const slots = Array.from({ length: count }, (_, index) => {
    const id = `ab-${String(index).padStart(2, '0')}`
    return {
      id,
      group: `dsh-${id}`,
      gid: 42000 + index,
      proxyPort: 43120 + index,
      launcher: launcherPath(id),
      launcherSha256: createHash('sha256').update(`launcher:${id}`).digest('hex'),
    }
  })
  return {
    version: 1,
    anchor: 'com.apple/dsh-agent-browser',
    fwctl: path.join(ROOT, 'fwctl'),
    gidcheck: path.join(ROOT, 'gidcheck'),
    allowlist: path.join(ROOT, 'chromium-allowlist.txt'),
    slots,
  }
}

function clone(value) {
  return structuredClone(value)
}

function assertFirewallError(error, pattern) {
  assert.equal(error.code, 'FIREWALL_UNAVAILABLE')
  if (pattern) assert.match(error.message, pattern)
  return true
}

function installationFixture(manifest) {
  const files = new Map()
  const add = (filePath, { uid = 0, gid = 0, mode = 0o644, content = filePath, symlink = false, directory = false } = {}) => {
    files.set(filePath, { uid, gid, mode, content: Buffer.from(content), symlink, directory })
  }
  add(ROOT, { mode: 0o755, directory: true })
  add(path.join(ROOT, 'slots'), { mode: 0o755, directory: true })
  for (const slot of manifest.slots) add(path.dirname(slot.launcher), { mode: 0o755, directory: true })
  add(manifest.fwctl, { mode: 0o755, content: 'fwctl' })
  add(manifest.gidcheck, { mode: 0o755, content: 'gidcheck' })
  add(manifest.allowlist, { mode: 0o644, content: '/Applications/Chromium.app/Contents/MacOS/Chromium\n' })
  for (const slot of manifest.slots) {
    add(slot.launcher, {
      gid: slot.gid,
      mode: 0o2755,
      content: `launcher:${slot.id}`,
    })
  }
  const missing = filePath => Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' })
  const injectedFs = {
    async lstat(filePath) {
      const entry = files.get(filePath)
      if (!entry) throw missing(filePath)
      return {
        uid: entry.uid,
        gid: entry.gid,
        mode: entry.mode,
        isFile: () => !entry.symlink && !entry.directory,
        isDirectory: () => !entry.symlink && entry.directory,
        isSymbolicLink: () => entry.symlink,
      }
    },
    async readFile(filePath) {
      const entry = files.get(filePath)
      if (!entry) throw missing(filePath)
      return Buffer.from(entry.content)
    },
    async realpath(filePath) {
      if (!files.has(filePath)) throw missing(filePath)
      return filePath
    },
  }
  return { files, fs: injectedFs }
}

function testLockBackend(options = {}) {
  return createFirewallLockBackend({ canReclaim: async () => true, ...options })
}

function manifestFixture(manifest, { content = `${JSON.stringify(manifest)}\n`, uid = 0, mode = 0o644, symlink = false } = {}) {
  const fixture = installationFixture(manifest)
  fixture.files.set(MANIFEST_PATH, {
    uid,
    gid: 0,
    mode,
    content: Buffer.from(content),
    symlink,
    directory: false,
  })
  return fixture
}

function lockedError() {
  return Object.assign(new Error('firewall slot is locked by another process'), {
    code: 'FIREWALL_UNAVAILABLE',
    details: { reason: 'locked' },
  })
}

function memoryLockBackend() {
  const owners = new Map()
  return {
    owners,
    async acquire(owner) {
      if (owners.has(owner.slotId)) throw lockedError()
      owners.set(owner.slotId, { ...owner })
    },
    async release({ slotId, token }) {
      const owner = owners.get(slotId)
      if (!owner || owner.token !== token) return false
      owners.delete(slotId)
      return true
    },
  }
}

function makeAllocator(manifest = makeManifest(), options = {}) {
  const fixture = installationFixture(manifest)
  const allocator = new FirewallSlotAllocator(manifest, {
    hostGids: options.hostGids ?? new Set(HOST_GIDS),
    fs: fixture.fs,
    lockBackend: memoryLockBackend(),
    execFile: async (file, args) => {
      if (file === manifest.gidcheck) {
        return { stdout: JSON.stringify({ ok: true, expected_gid: Number(args[1]), processes: [], unverifiable_pids: 0 }) }
      }
      const launcher = file === '/usr/bin/shasum' ? args[2] : file
      const actualHash = createHash('sha256').update(fixture.files.get(launcher).content).digest('hex')
      return { stdout: `${actualHash}  ${launcher}\n` }
    },
    ...options,
  })
  return { allocator, fixture }
}

function assertPfRulesContract(text, slot) {
  const lines = text.trimEnd().split('\n')
  assert.equal(lines.length, 5, 'expected one pass and four block rules')
  for (const line of lines) {
    assert.match(line, new RegExp(`\\bgroup ${slot.gid}(?:\\s|$)`), 'every rule must contain the slot gid group')
  }
  assert.match(lines[0], /^pass out quick on lo0 inet proto tcp from any to 127\.0\.0\.1 port \d+ group \d+ keep state$/u)
  assert.deepEqual(lines.slice(1).map(line => /^block (out|in) quick (inet6|inet) proto \{ tcp, udp \} from any to any group \d+$/u.exec(line)?.slice(1, 3)), [
    ['out', 'inet'],
    ['out', 'inet6'],
    ['in', 'inet'],
    ['in', 'inet6'],
  ])
  assert.doesNotMatch(text, /\btable\b/iu, 'dynamic tables are forbidden')
}

test('validateFirewallManifest accepts the version 1 contract', () => {
  assert.doesNotThrow(() => validateFirewallManifest(makeManifest(), HOST_GIDS))
  assert.doesNotThrow(() => validateFirewallManifest(makeManifest(), { real: 20, effective: 20, saved: 20 }))
})

test('validateFirewallManifest rejects unknown top-level contract fields', () => {
  const manifest = makeManifest()
  manifest.installed = { paths: [], groups: [] }
  assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, /unknown|installed/iu))
})

test('validateFirewallManifest rejects an unsupported version', () => {
  const manifest = makeManifest()
  manifest.version = 2
  assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, /version/u))
})

for (const [field, label] of [
  ['id', 'duplicate slot id'],
  ['group', 'duplicate slot group'],
  ['gid', 'duplicate slot gid'],
  ['proxyPort', 'duplicate slot port'],
  ['launcher', 'duplicate slot launcher'],
]) {
  test(`validateFirewallManifest rejects ${label}`, () => {
    const manifest = makeManifest()
    manifest.slots[1][field] = manifest.slots[0][field]
    assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, new RegExp(label, 'iu')))
  })
}

test('validateFirewallManifest rejects a slot gid matching any Host gid', () => {
  for (const hostGids of [[42000], { real: 20, effective: 42000, saved: 20 }, { real: 20, effective: 20, saved: 42000 }]) {
    const manifest = makeManifest()
    manifest.slots[0].gid = 42000
    assert.throws(() => validateFirewallManifest(manifest, hostGids), error => assertFirewallError(error, /host.*gid/iu))
  }
})

test('validateFirewallManifest rejects missing helper and allowlist fields', () => {
  for (const field of ['fwctl', 'gidcheck', 'allowlist']) {
    const manifest = makeManifest()
    delete manifest[field]
    assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, new RegExp(field, 'iu')))
  }
})

test('validateFirewallManifest rejects out-of-range and non-integer ports', () => {
  for (const proxyPort of [0, 1023, 65536, 43120.5, '43120']) {
    const manifest = makeManifest()
    manifest.slots[0].proxyPort = proxyPort
    assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, /port/iu))
  }
})

test('validateFirewallManifest rejects malformed launcher hashes', () => {
  for (const launcherSha256 of ['', 'xyz', 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64)]) {
    const manifest = makeManifest()
    manifest.slots[0].launcherSha256 = launcherSha256
    assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, /sha256/iu))
  }
})

test('validateFirewallManifest rejects helper and launcher paths outside the fixed layout', () => {
  const manifest = makeManifest()
  manifest.fwctl = '/tmp/fwctl'
  assert.throws(() => validateFirewallManifest(manifest, HOST_GIDS), error => assertFirewallError(error, /fwctl/iu))

  const other = makeManifest()
  other.slots[0].launcher = '/tmp/chromium-launcher'
  assert.throws(() => validateFirewallManifest(other, HOST_GIDS), error => assertFirewallError(error, /launcher/iu))
})

test('loadFirewallManifest parses and validates a root-owned manifest file', async () => {
  const manifest = makeManifest()
  const fixture = manifestFixture(manifest)
  const loaded = await loadFirewallManifest(MANIFEST_PATH, { fs: fixture.fs })
  assert.deepEqual(loaded, manifest)
  assert.equal(Object.isFrozen(loaded), true)
  assert.equal(Object.isFrozen(loaded.slots), true)
  assert.equal(Object.isFrozen(loaded.slots[0]), true)
})

test('loadFirewallManifest rejects malformed JSON and invalid manifests', async () => {
  const malformed = manifestFixture(makeManifest(), { content: '{not json' })
  await assert.rejects(loadFirewallManifest(MANIFEST_PATH, { fs: malformed.fs }), error => assertFirewallError(error, /json/iu))

  const manifest = makeManifest()
  manifest.slots[1].gid = manifest.slots[0].gid
  const invalid = manifestFixture(manifest)
  await assert.rejects(loadFirewallManifest(MANIFEST_PATH, { fs: invalid.fs }), error => assertFirewallError(error, /duplicate slot gid/iu))
})

test('loadFirewallManifest rejects a non-root, wrong-mode, symlink, or missing manifest', async () => {
  for (const mutation of ['owner', 'mode', 'symlink', 'missing']) {
    const fixture = manifestFixture(makeManifest())
    if (mutation === 'missing') fixture.files.delete(MANIFEST_PATH)
    else if (mutation === 'owner') fixture.files.get(MANIFEST_PATH).uid = 501
    else if (mutation === 'mode') fixture.files.get(MANIFEST_PATH).mode = 0o600
    else fixture.files.get(MANIFEST_PATH).symlink = true
    await assert.rejects(loadFirewallManifest(MANIFEST_PATH, { fs: fixture.fs }), error => assertFirewallError(error, /manifest|owner|mode|symlink/iu))
  }
})

test('file lock backend requires an explicit canReclaim policy', () => {
  assert.throws(() => createFirewallLockBackend({ root: '/tmp/dsh-firewall-locks' }), /canReclaim/iu)
})

test('file lock backend writes owner.json and rejects a second live owner', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const token = '11111111-1111-4111-8111-111111111111'
  const first = testLockBackend({ root, pid: 111, isPidAlive: () => true })
  const second = testLockBackend({ root, pid: 222, isPidAlive: () => true })
  await first.acquire({ slotId: 'ab-00', sessionId: 'session-a', token })
  const ownerPath = path.join(root, 'ab-00.lock', 'owner.json')
  const owner = JSON.parse(await fs.readFile(ownerPath, 'utf8'))
  assert.deepEqual(owner, {
    path: path.join(root, 'ab-00.lock'),
    pid: 111,
    sessionId: 'session-a',
    slotId: 'ab-00',
    time: owner.time,
    token,
  })
  assert.equal((await fs.stat(ownerPath)).mode & 0o777, 0o600)
  await assert.rejects(second.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: '22222222-2222-4222-8222-222222222222' }), error => {
    assert.equal(error.code, 'FIREWALL_UNAVAILABLE')
    assert.equal(error.details.reason, 'locked')
    return true
  })
  assert.equal(await first.release({ slotId: 'ab-00', token: '33333333-3333-4333-8333-333333333333' }), false)
  assert.equal(await first.release({ slotId: 'ab-00', token }), true)
  await assert.rejects(fs.stat(path.join(root, 'ab-00.lock')), { code: 'ENOENT' })
})

realShlockTest('file lock backend reclaims a stale lock only after PID death and metadata confirmation', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-stale-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const firstToken = '11111111-1111-4111-8111-111111111111'
  const secondToken = '22222222-2222-4222-8222-222222222222'
  const first = testLockBackend({ root, pid: 111, isPidAlive: () => false })
  const second = testLockBackend({ root, pid: 222, isPidAlive: () => false })
  await first.acquire({ slotId: 'ab-00', sessionId: 'session-a', token: firstToken })
  await second.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: secondToken })
  const owner = JSON.parse(await fs.readFile(path.join(root, 'ab-00.lock', 'owner.json'), 'utf8'))
  assert.equal(owner.pid, 222)
  assert.equal(owner.token, secondToken)
})

test('file lock backend refuses to reclaim corrupt or path-mismatched owner metadata', async t => {
  for (const mutation of ['json', 'path']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-corrupt-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const lockPath = path.join(root, 'ab-00.lock')
    await fs.mkdir(lockPath, { mode: 0o700 })
    const owner = {
      path: mutation === 'path' ? path.join(root, 'wrong.lock') : lockPath,
      pid: 111,
      sessionId: 'session-a',
      slotId: 'ab-00',
      time: 1,
      token: '11111111-1111-4111-8111-111111111111',
    }
    await fs.writeFile(path.join(lockPath, 'owner.json'), mutation === 'json' ? '{bad' : JSON.stringify(owner), { mode: 0o600 })
    const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false })
    await assert.rejects(backend.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: '22222222-2222-4222-8222-222222222222' }), error => error.code === 'FIREWALL_UNAVAILABLE')
    assert.equal((await fs.stat(lockPath)).isDirectory(), true)
  }
})

realShlockTest('file lock backend refuses stale reclaim when gid canReclaim fails closed', async t => {
  for (const mode of ['false', 'throw']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-gid-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const lockPath = path.join(root, 'ab-00.lock')
    await fs.mkdir(lockPath, { mode: 0o700 })
    await fs.writeFile(path.join(lockPath, 'owner.json'), JSON.stringify({
      path: lockPath,
      pid: 111,
      sessionId: 'dead-session',
      slotId: 'ab-00',
      time: 1,
      token: DEAD_TOKEN,
    }), { mode: 0o600 })
    const backend = testLockBackend({
      root,
      pid: 222,
      isPidAlive: () => false,
      canReclaim: async () => {
        if (mode === 'throw') throw new Error('gidcheck unavailable')
        return false
      },
    })
    await assert.rejects(backend.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: LIVE_TOKEN }), /locked|gidcheck|reclaim/iu)
    assert.equal((await fs.stat(lockPath)).isDirectory(), true)
  }
})

test('allocator canReclaimSlot requires a clear gidcheck --gid JSON verdict', async () => {
  const manifest = makeManifest()
  const calls = []
  const clear = { ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 0 }
  const { allocator } = makeAllocator(manifest, {
    execFile: async (file, args) => {
      calls.push([file, args])
      return { stdout: JSON.stringify(clear) }
    },
  })
  assert.equal(await allocator._canReclaimSlot(manifest.slots[0]), true)
  assert.deepEqual(calls, [[manifest.gidcheck, ['--gid', String(manifest.slots[0].gid), '--json']]])

  for (const report of [
    { ok: true, expected_gid: manifest.slots[0].gid, processes: [{ pid: 999 }], unverifiable_pids: 0 },
    { ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 1 },
    { ok: true, expected_gid: manifest.slots[0].gid },
  ]) {
    const failing = new FirewallSlotAllocator(manifest, {
      hostGids: new Set(HOST_GIDS),
      fs: installationFixture(manifest).fs,
      lockBackend: memoryLockBackend(),
      execFile: async () => ({ stdout: JSON.stringify(report) }),
    })
    await assert.rejects(failing._canReclaimSlot(manifest.slots[0]), /gidcheck|process|reclaim/iu)
  }
})

test('allocator bounds gidcheck reclaim commands and fails closed on timeout', async () => {
  const manifest = makeManifest()
  let receivedOptions
  const { allocator } = makeAllocator(manifest, {
    execFile: async (_file, _args, options) => {
      receivedOptions = options
      throw Object.assign(new Error('synthetic gidcheck timeout'), { code: 'ETIMEDOUT' })
    },
  })
  await assert.rejects(allocator._canReclaimSlot(manifest.slots[0]), /gidcheck|reclaim/iu)
  assert.deepEqual(receivedOptions, { timeout: 10_000, maxBuffer: 1024 * 1024 })
})

test('allocator verifies installation identity before executing gidcheck for reclaim', async () => {
  const manifest = makeManifest()
  let executions = 0
  const { allocator, fixture } = makeAllocator(manifest, {
    execFile: async () => {
      executions += 1
      return { stdout: JSON.stringify({ ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 0 }) }
    },
  })
  fixture.files.get(manifest.gidcheck).mode = 0o644
  await assert.rejects(allocator._canReclaimSlot(manifest.slots[0]), /gidcheck|mode/iu)
  assert.equal(executions, 0)
})

realShlockTest('file lock backend serializes two concurrent stale reclaimers', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-race-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const lockPath = path.join(root, 'ab-00.lock')
  await fs.mkdir(lockPath, { mode: 0o700 })
  await fs.writeFile(path.join(lockPath, 'owner.json'), JSON.stringify({
    path: lockPath,
    pid: 111,
    sessionId: 'dead-session',
    slotId: 'ab-00',
    time: 1,
    token: DEAD_TOKEN,
  }), { mode: 0o600 })

  let markSecondRead
  const secondRead = new Promise(resolve => { markSecondRead = resolve })
  let releaseRead
  const readGate = new Promise(resolve => { releaseRead = resolve })
  let ownerReads = 0
  const delayedFs = new Proxy(fs, {
    get(target, property) {
      if (property === 'readFile') {
        return async (...args) => {
          const result = await fs.readFile(...args)
          if (String(args[0]).endsWith('owner.json')) {
            ownerReads += 1
            if (ownerReads === 2) {
              markSecondRead()
              await readGate
            }
          }
          return result
        }
      }
      const value = target[property]
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const first = testLockBackend({ root, pid: 222, isPidAlive: () => false })
  const second = testLockBackend({ root, pid: 333, isPidAlive: () => false, fs: delayedFs })
  const secondAcquire = second.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: LIVE_TOKEN })
  await secondRead
  const guardOwner = JSON.parse(await fs.readFile(path.join(root, 'ab-00.reclaim', 'owner.json'), 'utf8'))
  assert.equal(guardOwner.path, path.join(root, 'ab-00.reclaim'))
  assert.equal(guardOwner.pid, 333)
  assert.equal(guardOwner.slotId, 'ab-00')
  assert.equal(typeof guardOwner.time, 'number')
  assert.equal(typeof guardOwner.token, 'string')
  const firstOutcome = await first.acquire({ slotId: 'ab-00', sessionId: 'session-a', token: DEAD_TOKEN })
    .then(() => 'acquired', () => 'failed')
  releaseRead()
  const secondOutcome = await secondAcquire.then(() => 'acquired', () => 'failed')
  assert.equal([firstOutcome, secondOutcome].filter(value => value === 'acquired').length, 1)
})

realShlockTest('file lock backend cleans dead reclaim guards and keeps live guards', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-guard-cleanup-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  for (const [slotId, pid, token] of [['ab-00', 111, DEAD_TOKEN], ['ab-01', 222, LIVE_TOKEN]]) {
    const guardPath = path.join(root, `${slotId}.reclaim`)
    await fs.mkdir(guardPath, { mode: 0o700 })
    await fs.writeFile(path.join(guardPath, 'owner.json'), JSON.stringify({
      path: guardPath,
      pid,
      sessionId: `session-${pid}`,
      slotId,
      time: 1,
      token,
    }), { mode: 0o600 })
  }
  const backend = testLockBackend({ root, pid: 333, isPidAlive: pid => pid === 222 })
  const cleaned = await backend.cleanupStaleReclaimGuards()
  assert.deepEqual(cleaned.map(item => item.slotId), ['ab-00'])
  await assert.rejects(fs.stat(path.join(root, 'ab-00.reclaim')), { code: 'ENOENT' })
  assert.equal((await fs.stat(path.join(root, 'ab-01.reclaim'))).isDirectory(), true)
})

realShlockTest('cleanupStaleFirewallReclaimGuards uses manifest gidcheck before removing a dead guard', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-guard-command-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const guardPath = path.join(root, 'ab-00.reclaim')
  await fs.mkdir(guardPath, { mode: 0o700 })
  await fs.writeFile(path.join(guardPath, 'owner.json'), JSON.stringify({
    path: guardPath,
    pid: 111,
    sessionId: 'dead-session',
    slotId: 'ab-00',
    time: 1,
    token: DEAD_TOKEN,
  }), { mode: 0o600 })
  const manifest = makeManifest()
  const calls = []
  const cleaned = await cleanupStaleFirewallReclaimGuards({
    manifest,
    root,
    installationFs: installationFixture(manifest).fs,
    execFile: async (file, args) => {
      calls.push([file, args])
      return { stdout: JSON.stringify({ ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 0 }) }
    },
  })
  assert.deepEqual(cleaned.map(item => item.slotId), ['ab-00'])
  assert.deepEqual(calls, [[manifest.gidcheck, ['--gid', String(manifest.slots[0].gid), '--json']]])
})

test('file lock backend refuses guard cleanup when the gid is not clear', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-guard-gid-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const guardPath = path.join(root, 'ab-00.reclaim')
  await fs.mkdir(guardPath, { mode: 0o700 })
  await fs.writeFile(path.join(guardPath, 'owner.json'), JSON.stringify({
    path: guardPath,
    pid: 111,
    sessionId: 'dead-session',
    slotId: 'ab-00',
    time: 1,
    token: DEAD_TOKEN,
  }), { mode: 0o600 })
  const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false, canReclaim: async () => false })
  await assert.rejects(backend.cleanupStaleReclaimGuards(), /gid|reclaim|clear/iu)
  assert.equal((await fs.stat(guardPath)).isDirectory(), true)
})

realShlockTest('file lock backend refuses to clean a corrupt reclaim guard', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-guard-corrupt-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const guardPath = path.join(root, 'ab-00.reclaim')
  await fs.mkdir(guardPath, { mode: 0o700 })
  await fs.writeFile(path.join(guardPath, 'owner.json'), '{bad', { mode: 0o600 })
  const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false })
  await assert.rejects(backend.cleanupStaleReclaimGuards(), /owner|json/iu)
  assert.equal((await fs.stat(guardPath)).isDirectory(), true)
})

test('file lock backend cleanup serializes behind the maintenance guard', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-maintenance-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.mkdir(path.join(root, '.maintenance'), { mode: 0o700 })
  await fs.writeFile(path.join(root, '.maintenance', 'owner.json'), JSON.stringify({
    path: path.join(root, '.maintenance'),
    pid: 222,
    sessionId: 'active-cleanup',
    slotId: '__maintenance__',
    time: 1,
    token: LIVE_TOKEN,
  }), { mode: 0o600 })
  const guardPath = path.join(root, 'ab-00.reclaim')
  await fs.mkdir(guardPath, { mode: 0o700 })
  await fs.writeFile(path.join(guardPath, 'owner.json'), JSON.stringify({
    path: guardPath,
    pid: 111,
    sessionId: 'dead-session',
    slotId: 'ab-00',
    time: 1,
    token: DEAD_TOKEN,
  }), { mode: 0o600 })
  const backend = testLockBackend({ root, pid: 222, isPidAlive: pid => pid === 222 })
  await assert.rejects(backend.cleanupStaleReclaimGuards(), /maintenance|already|locked/iu)
  assert.equal((await fs.stat(guardPath)).isDirectory(), true)
})

realShlockTest('file lock backend cleanup recovers empty and dead-owner maintenance guards', async t => {
  for (const mode of ['empty', 'dead']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-maintenance-recovery-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const maintenancePath = path.join(root, '.maintenance')
    await fs.mkdir(maintenancePath, { mode: 0o700 })
    if (mode === 'dead') {
      await fs.writeFile(path.join(maintenancePath, 'owner.json'), JSON.stringify({
        path: maintenancePath,
        pid: 111,
        sessionId: 'dead-cleanup',
        slotId: '__maintenance__',
        time: 1,
        token: DEAD_TOKEN,
      }), { mode: 0o600 })
    }
    const guardPath = path.join(root, 'ab-00.reclaim')
    await fs.mkdir(guardPath, { mode: 0o700 })
    await fs.writeFile(path.join(guardPath, 'owner.json'), JSON.stringify({
      path: guardPath,
      pid: 111,
      sessionId: 'dead-session',
      slotId: 'ab-00',
      time: 1,
      token: DEAD_TOKEN,
    }), { mode: 0o600 })
    const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false })
    assert.deepEqual((await backend.cleanupStaleReclaimGuards()).map(item => item.slotId), ['ab-00'])
    await assert.rejects(fs.stat(maintenancePath), { code: 'ENOENT' })
  }
})

test('file lock backend cleanup rejects a symlink lock root without deleting target guards', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-cleanup-root-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))
  const target = path.join(base, 'target')
  const root = path.join(base, 'locks')
  await fs.mkdir(target, { mode: 0o700 })
  await fs.symlink(target, root, 'dir')
  const guardPath = path.join(target, 'ab-00.reclaim')
  await fs.mkdir(guardPath, { mode: 0o700 })
  await fs.writeFile(path.join(guardPath, 'owner.json'), JSON.stringify({
    path: path.join(root, 'ab-00.reclaim'),
    pid: 111,
    sessionId: 'dead-session',
    slotId: 'ab-00',
    time: 1,
    token: DEAD_TOKEN,
  }), { mode: 0o600 })
  const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false })
  await assert.rejects(backend.cleanupStaleReclaimGuards(), /root|symlink/iu)
  assert.equal((await fs.stat(guardPath)).isDirectory(), true)
})

test('file lock backend rejects a symlink or group/world-writable lock root', async t => {
  for (const mutation of ['symlink', 'writable']) {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-root-'))
    t.after(() => fs.rm(base, { recursive: true, force: true }))
    const root = path.join(base, 'locks')
    if (mutation === 'symlink') {
      const target = path.join(base, 'target')
      await fs.mkdir(target, { mode: 0o700 })
      await fs.symlink(target, root, 'dir')
    } else {
      await fs.mkdir(root, { mode: 0o700 })
      await fs.chmod(root, 0o777)
    }
    const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false })
    await assert.rejects(backend.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: '22222222-2222-4222-8222-222222222222' }), /root|symlink|writable/iu)
  }
})

test('file lock backend rejects symlink or wrong-mode slot lock directories', async t => {
  for (const mutation of ['symlink', 'writable']) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-firewall-lock-path-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const lockPath = path.join(root, 'ab-00.lock')
    if (mutation === 'symlink') {
      const target = path.join(root, 'target')
      await fs.mkdir(target, { mode: 0o700 })
      await fs.symlink(target, lockPath, 'dir')
    } else {
      await fs.mkdir(lockPath, { mode: 0o700 })
      await fs.chmod(lockPath, 0o777)
    }
    const backend = testLockBackend({ root, pid: 222, isPidAlive: () => false })
    await assert.rejects(backend.acquire({ slotId: 'ab-00', sessionId: 'session-b', token: '22222222-2222-4222-8222-222222222222' }), /symlink|mode|writable/iu)
  }
})

test('verifyInstallation validates helpers and the root directory chain', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  assert.equal(await allocator.verifyInstallation(), true)
  fixture.files.delete(manifest.gidcheck)
  await assert.rejects(allocator.verifyInstallation(), /gidcheck/iu)
})

test('verifyInstallation rejects an unsafe firewall root directory', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.get(ROOT).mode = 0o777
  await assert.rejects(allocator.verifyInstallation(), /directory|writable/iu)
})

test('verifySlot accepts a root-owned setgid launcher with the expected hash', async () => {
  const { allocator } = makeAllocator()
  assert.equal(await allocator.verifySlot(makeManifest().slots[0]), true)
})

test('verifySlot rejects a missing helper', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.delete(manifest.gidcheck)
  await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /gidcheck/iu))
})

test('verifySlot rejects wrong helper and allowlist ownership or mode', async () => {
  for (const [field, property, value, pattern] of [
    ['fwctl', 'uid', 501, /owner/iu],
    ['gidcheck', 'mode', 0o644, /mode/iu],
    ['allowlist', 'uid', 501, /owner/iu],
    ['allowlist', 'mode', 0o600, /mode/iu],
  ]) {
    const manifest = makeManifest()
    const { allocator, fixture } = makeAllocator(manifest)
    fixture.files.get(manifest[field])[property] = value
    await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, pattern))
  }
})

test('verifySlot rejects a missing launcher', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.delete(manifest.slots[0].launcher)
  await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /launcher/iu))
})

test('verifySlot rejects a non-root-owned parent directory', async () => {
  for (const directory of [ROOT, path.join(ROOT, 'slots'), path.dirname(makeManifest().slots[0].launcher)]) {
    const manifest = makeManifest()
    const { allocator, fixture } = makeAllocator(manifest)
    fixture.files.get(directory).uid = 501
    await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /directory.*owner|owner.*directory/iu))
  }
})

test('verifySlot rejects group/world-writable parent directories', async () => {
  for (const mode of [0o775, 0o757, 0o777]) {
    for (const directory of [ROOT, path.join(ROOT, 'slots'), path.dirname(makeManifest().slots[0].launcher)]) {
      const manifest = makeManifest()
      const { allocator, fixture } = makeAllocator(manifest)
      fixture.files.get(directory).mode = mode
      await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /directory.*writable|writable.*directory/iu))
    }
  }
})

test('verifySlot rejects missing and symlink parent directories', async () => {
  for (const mutation of ['missing', 'symlink']) {
    const manifest = makeManifest()
    const { allocator, fixture } = makeAllocator(manifest)
    const directory = path.join(ROOT, 'slots')
    if (mutation === 'missing') fixture.files.delete(directory)
    else fixture.files.get(directory).symlink = true
    await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /directory/iu))
  }
})

test('verifySlot rejects wrong launcher owner, group, or mode', async () => {
  for (const [field, value, pattern] of [
    ['uid', 501, /owner/iu],
    ['gid', 42099, /group/iu],
    ['mode', 0o755, /mode/iu],
  ]) {
    const manifest = makeManifest()
    const { allocator, fixture } = makeAllocator(manifest)
    fixture.files.get(manifest.slots[0].launcher)[field] = value
    await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, pattern))
  }
})

test('verifySlot rejects a launcher hash mismatch', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.get(manifest.slots[0].launcher).content = Buffer.from('tampered launcher')
  await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /sha256|hash/iu))
})

test('verifySlot rejects a symlink launcher', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.get(manifest.slots[0].launcher).symlink = true
  await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /regular file|symlink/iu))
})

test('verifySlot rejects accessor slots that try to redirect launcher verification', async () => {
  const manifest = makeManifest()
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.get(manifest.slots[0].launcher).mode = 0o755
  const evilPath = path.join(path.dirname(manifest.slots[0].launcher), 'evil-launcher')
  const evilHash = createHash('sha256').update('evil launcher').digest('hex')
  fixture.files.set(evilPath, {
    uid: 0,
    gid: manifest.slots[0].gid,
    mode: 0o2755,
    content: Buffer.from('evil launcher'),
    symlink: false,
    directory: false,
  })
  const hostile = { ...manifest.slots[0] }
  let launcherReads = 0
  let hashReads = 0
  Object.defineProperty(hostile, 'launcher', {
    enumerable: true,
    get() {
      launcherReads += 1
      return launcherReads === 1 ? manifest.slots[0].launcher : evilPath
    },
  })
  Object.defineProperty(hostile, 'launcherSha256', {
    enumerable: true,
    get() {
      hashReads += 1
      return hashReads === 1 ? manifest.slots[0].launcherSha256 : evilHash
    },
  })
  await assert.rejects(allocator.verifySlot(hostile), error => assertFirewallError(error, /mode/iu))
})

test('verifySlot supports an injected execFile sha256 backend', async () => {
  const manifest = makeManifest()
  const { fixture } = makeAllocator(manifest)
  const calls = []
  const allocator = new FirewallSlotAllocator(manifest, {
    hostGids: new Set(HOST_GIDS),
    fs: fixture.fs,
    execFile: async (file, args) => {
      calls.push([file, args])
      return { stdout: `${manifest.slots[0].launcherSha256}  ${manifest.slots[0].launcher}\n` }
    },
  })
  assert.equal(await allocator.verifySlot(manifest.slots[0]), true)
  assert.deepEqual(calls, [['/usr/bin/shasum', ['-a', '256', manifest.slots[0].launcher]]])
})

test('verifySlot rejects invalid output from an injected execFile backend', async () => {
  const manifest = makeManifest()
  const { fixture } = makeAllocator(manifest)
  const allocator = new FirewallSlotAllocator(manifest, {
    hostGids: new Set(HOST_GIDS),
    fs: fixture.fs,
    execFile: async () => ({ stdout: 'not a sha256 line\n' }),
  })
  await assert.rejects(allocator.verifySlot(manifest.slots[0]), error => assertFirewallError(error, /sha256/iu))
})

test('verifySlot rejects a slot object that is not the validated manifest slot', async () => {
  const { allocator } = makeAllocator()
  const slot = makeManifest().slots[0]
  slot.proxyPort += 1
  await assert.rejects(allocator.verifySlot(slot), error => assertFirewallError(error, /manifest|slot/iu))
})

test('allocator excludes concurrent Sessions and returns the same slot for repeat acquire', async () => {
  const { allocator } = makeAllocator()
  const [first, second, repeated] = await Promise.all([
    allocator.acquire('session-a'),
    allocator.acquire('session-b'),
    allocator.acquire('session-a'),
  ])
  assert.equal(first.id, 'ab-00')
  assert.equal(second.id, 'ab-01')
  assert.equal(repeated.id, first.id)
  assert.notEqual(repeated, first, 'acquire returns a detached slot copy')
})

test('allocator proves the gid is clear again before committing an allocation', async () => {
  const manifest = makeManifest(1)
  let gidChecks = 0
  const clear = { ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 0 }
  const { allocator } = makeAllocator(manifest, {
    execFile: async (file, args) => {
      if (file === manifest.gidcheck) {
        gidChecks += 1
        return { stdout: JSON.stringify(clear) }
      }
      return { stdout: `${manifest.slots[0].launcherSha256}  ${file}\n` }
    },
  })
  await allocator.acquire('session-a')
  assert.equal(gidChecks, 1)
})

test('allocator does not commit an allocation when the final gid proof fails', async () => {
  const manifest = makeManifest(1)
  const lockBackend = memoryLockBackend()
  const { allocator } = makeAllocator(manifest, {
    lockBackend,
    execFile: async file => file === manifest.gidcheck
      ? { stdout: JSON.stringify({ ok: false, expected_gid: manifest.slots[0].gid, processes: [{ pid: 999 }], unverifiable_pids: 0 }) }
      : { stdout: `${manifest.slots[0].launcherSha256}  ${file}\n` },
  })
  await assert.rejects(allocator.acquire('session-a'), /gidcheck|process|reclaim/iu)
  assert.deepEqual(allocator.snapshot().allocations, {})
  assert.equal(lockBackend.owners.size, 0)
})

test('allocator acquires and releases the cross-process lock with an owner token', async () => {
  const lockBackend = memoryLockBackend()
  const { allocator } = makeAllocator(makeManifest(1), { lockBackend })
  const slot = await allocator.acquire('session-a')
  const owner = lockBackend.owners.get(slot.id)
  assert.equal(owner.sessionId, 'session-a')
  assert.equal(owner.pid, process.pid)
  assert.equal(typeof owner.token, 'string')
  assert.equal(typeof owner.time, 'number')
  assert.equal(await allocator.release(slot), true)
  assert.equal(lockBackend.owners.size, 0)
})

test('allocator skips a slot locked by another process and uses the next free slot', async () => {
  const lockBackend = memoryLockBackend()
  const acquire = lockBackend.acquire.bind(lockBackend)
  lockBackend.acquire = async owner => {
    if (owner.slotId === 'ab-00') throw lockedError()
    return acquire(owner)
  }
  const { allocator } = makeAllocator(makeManifest(2), { lockBackend })
  assert.equal((await allocator.acquire('session-a')).id, 'ab-01')
})

test('allocator releases the cross-process lock when slot verification fails', async () => {
  const manifest = makeManifest(1)
  const lockBackend = memoryLockBackend()
  let acquireCalls = 0
  const acquire = lockBackend.acquire.bind(lockBackend)
  lockBackend.acquire = async owner => {
    acquireCalls += 1
    return acquire(owner)
  }
  const { allocator, fixture } = makeAllocator(manifest, { lockBackend })
  fixture.files.get(manifest.slots[0].launcher).mode = 0o755
  await assert.rejects(allocator.acquire('session-a'), error => assertFirewallError(error, /mode/iu))
  assert.equal(acquireCalls, 1)
  assert.equal(lockBackend.owners.size, 0)
})

test('allocator clears local state when lock cleanup also fails', async () => {
  const manifest = makeManifest(1)
  const lockBackend = memoryLockBackend()
  lockBackend.release = async () => { throw new Error('synthetic lock release failure') }
  const { allocator, fixture } = makeAllocator(manifest, { lockBackend })
  fixture.files.get(manifest.slots[0].launcher).mode = 0o755
  await assert.rejects(allocator.acquire('session-a'), /lock cleanup failed/iu)
  assert.deepEqual(allocator.snapshot().allocations, {})
  assert.equal(allocator.snapshot().slots[0].state, 'free')
})

test('allocator rejects a stale slot handle after the slot is reused', async () => {
  const lockBackend = memoryLockBackend()
  const { allocator } = makeAllocator(makeManifest(1), { lockBackend })
  const stale = await allocator.acquire('session-a')
  assert.equal(await allocator.release(stale), true)
  const current = await allocator.acquire('session-b')
  assert.equal(await allocator.release(stale), false)
  assert.equal(current.id, 'ab-00')
  assert.equal(allocator.snapshot().allocations['session-b'], 'ab-00')
  assert.equal(lockBackend.owners.get('ab-00').sessionId, 'session-b')
})

test('allocator fails closed if release races duplicate acquire verification', async () => {
  const manifest = makeManifest(1)
  let hashCalls = 0
  let markSecondStarted
  const secondStarted = new Promise(resolve => { markSecondStarted = resolve })
  let releaseSecond
  const secondGate = new Promise(resolve => { releaseSecond = resolve })
  const { allocator } = makeAllocator(manifest, {
    execFile: async (file, args) => {
      if (file === manifest.gidcheck) {
        return { stdout: JSON.stringify({ ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 0 }) }
      }
      hashCalls += 1
      if (hashCalls === 2) {
        markSecondStarted()
        await secondGate
      }
      return { stdout: `${manifest.slots[0].launcherSha256}  ${args[2]}\n` }
    },
  })
  const first = await allocator.acquire('session-a')
  const reacquire = allocator.acquire('session-a')
  try {
    await secondStarted
    assert.equal(await allocator.release(first), true)
    const second = await allocator.acquire('session-b')
    releaseSecond()
    await assert.rejects(reacquire, /allocation changed|no longer/iu)
    assert.equal(second.id, 'ab-00')
    assert.equal(allocator.snapshot().allocations['session-b'], 'ab-00')
  } finally {
    releaseSecond()
  }
})

test('allocator pending duplicate fails closed if the first handle is released first', async () => {
  const manifest = makeManifest(1)
  let releaseHash
  const hashGate = new Promise(resolve => { releaseHash = resolve })
  const { allocator } = makeAllocator(manifest, {
    execFile: async (file, args) => {
      if (file === manifest.gidcheck) {
        return { stdout: JSON.stringify({ ok: true, expected_gid: manifest.slots[0].gid, processes: [], unverifiable_pids: 0 }) }
      }
      await hashGate
      return { stdout: `${manifest.slots[0].launcherSha256}  ${args[2]}\n` }
    },
  })
  const firstPromise = allocator.acquire('session-a')
  const pending = allocator._acquiring.get('session-a')
  const releasePending = pending.then(handle => allocator.release(handle))
  const duplicatePromise = allocator.acquire('session-a')
  releaseHash()
  assert.equal(await releasePending, true)
  await firstPromise
  await assert.rejects(duplicatePromise, /allocation changed|no longer/iu)
  assert.deepEqual(allocator.snapshot().allocations, {})
})

test('allocator validates the same cloned manifest data it retains', () => {
  const manifest = makeManifest()
  let anchorReads = 0
  Object.defineProperty(manifest, 'anchor', {
    enumerable: true,
    get() {
      anchorReads += 1
      if (anchorReads === 2) manifest.slots[0].gid = 20
      return 'com.apple/dsh-agent-browser'
    },
  })
  const fixture = installationFixture(manifest)
  const allocator = new FirewallSlotAllocator(manifest, { hostGids: new Set([20]), fs: fixture.fs })
  assert.equal(allocator.snapshot().slots[0].gid, 42000)
})

test('allocator fails closed when all slots are occupied', async () => {
  const { allocator } = makeAllocator(makeManifest(1))
  await allocator.acquire('session-a')
  await assert.rejects(allocator.acquire('session-b'), error => assertFirewallError(error, /no firewall slots|exhausted/iu))
})

test('allocator release is idempotent and makes the slot reusable', async () => {
  const { allocator } = makeAllocator(makeManifest(1))
  const slot = await allocator.acquire('session-a')
  assert.equal(await allocator.release(slot), true)
  assert.equal(await allocator.release(slot), false)
  assert.equal(await allocator.release(slot.id), false)
  assert.equal((await allocator.acquire('session-b')).id, slot.id)
})

test('allocator rolls back a reservation when verification fails', async () => {
  const manifest = makeManifest(1)
  const { allocator, fixture } = makeAllocator(manifest)
  fixture.files.get(manifest.slots[0].launcher).mode = 0o755
  await assert.rejects(allocator.acquire('session-a'), error => assertFirewallError(error, /mode/iu))

  fixture.files.get(manifest.slots[0].launcher).mode = 0o2755
  assert.equal((await allocator.acquire('session-a')).id, 'ab-00')
})

test('allocator snapshot is detached and does not expose launcher secrets or dependencies', async () => {
  const { allocator } = makeAllocator()
  await allocator.acquire('session-a')
  const snapshot = allocator.snapshot()
  assert.equal(snapshot.allocations['session-a'], 'ab-00')
  assert.equal(snapshot.slots[0].sessionId, 'session-a')
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(Object.isFrozen(snapshot.slots), true)
  assert.equal(Object.isFrozen(snapshot.slots[0]), true)
  assert.equal(Object.hasOwn(snapshot.slots[0], 'launcher'), false)
  assert.equal(Object.hasOwn(snapshot.slots[0], 'launcherSha256'), false)
  assert.equal(Object.hasOwn(snapshot, 'fs'), false)
  assert.equal(Object.hasOwn(snapshot, 'execFile'), false)
  assert.notEqual(snapshot.slots[0], allocator.snapshot().slots[0])
})

test('renderPfRules emits the exact ordered group-scoped rules', () => {
  const slot = makeManifest().slots[0]
  const expected = [
    'pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port 43120 group 42000 keep state',
    'block out quick inet proto { tcp, udp } from any to any group 42000',
    'block out quick inet6 proto { tcp, udp } from any to any group 42000',
    'block in quick inet proto { tcp, udp } from any to any group 42000',
    'block in quick inet6 proto { tcp, udp } from any to any group 42000',
    '',
  ].join('\n')
  const rendered = renderPfRules(slot)
  assert.equal(rendered, expected)
  assertPfRulesContract(rendered, slot)
})

test('renderPfRules validates and renders one stable slot snapshot', () => {
  const slot = makeManifest().slots[0]
  let gidReads = 0
  Object.defineProperty(slot, 'gid', {
    enumerable: true,
    get() {
      gidReads += 1
      return gidReads <= 2 ? 42000 : '42000\nblock out quick inet proto { tcp, udp } from any to any group 42000'
    },
  })
  const rendered = renderPfRules(slot)
  assert.equal(rendered.trimEnd().split('\n').length, 5)
  assert.doesNotMatch(rendered, /injected/iu)
  assertPfRulesContract(rendered, makeManifest().slots[0])
})

test('PF rule negative control rejects a rule with its group removed', () => {
  const slot = makeManifest().slots[0]
  const rendered = renderPfRules(slot)
  for (let index = 0; index < 5; index += 1) {
    const lines = rendered.trimEnd().split('\n')
    lines[index] = lines[index].replace(` group ${slot.gid}`, '')
    assert.throws(() => assertPfRulesContract(lines.join('\n'), slot), /group/u)
  }
})
