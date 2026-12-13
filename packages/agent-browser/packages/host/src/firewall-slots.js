import { createHash, randomUUID } from 'node:crypto'
import { execFile as execFileCallback } from 'node:child_process'
import fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ERROR_CODES, HostError } from './errors.js'

const execFileAsync = promisify(execFileCallback)

export const FIREWALL_MANIFEST_VERSION = 1
export const FIREWALL_ANCHOR = 'com.apple/dsh-agent-browser'
export const FIREWALL_ROOT = '/usr/local/libexec/dsh-agent-browser'
export const FIREWALL_LOCK_ROOT = path.join(os.homedir(), 'Library', 'Application Support', 'dsh-agent-browser', 'firewall-locks')

const MANIFEST_KEYS = Object.freeze(['allowlist', 'anchor', 'fwctl', 'gidcheck', 'slots', 'version'])
const SLOT_KEYS = Object.freeze(['group', 'gid', 'id', 'launcher', 'launcherSha256', 'proxyPort'])
const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const GROUP_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/u
const SHA256_PATTERN = /^[0-9a-f]{64}$/iu
const MAX_GID = 0xffff_fffe
const MIN_PROXY_PORT = 1024
const MAX_PROXY_PORT = 65_535
const HELPER_MODE = 0o755
const ALLOWLIST_MODE = 0o644
const LAUNCHER_MODE = 0o2755

function firewallError(message, details = {}) {
  return new HostError(ERROR_CODES.FIREWALL_UNAVAILABLE, message, details)
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertExactKeys(value, expected, label) {
  if (!isPlainObject(value)) throw firewallError(`${label} must be an object`)
  const expectedSet = new Set(expected)
  const unknown = Object.keys(value).filter(key => !expectedSet.has(key))
  if (unknown.length > 0) {
    throw firewallError(`${label} contains unknown field(s): ${unknown.sort().join(', ')}`)
  }
  for (const key of expected) {
    if (!Object.hasOwn(value, key)) throw firewallError(`${label} is missing required field ${key}`)
  }
}

function assertSafeAbsolutePath(value, label) {
  if (typeof value !== 'string' || value.length === 0 || path.posix.isAbsolute(value) !== true) {
    throw firewallError(`${label} must be an absolute path`)
  }
  if (value.includes('\0') || value.split('/').includes('..') || value.includes('\\')) {
    throw firewallError(`${label} must be a normalized absolute path without traversal`)
  }
  if (path.posix.normalize(value) !== value) {
    throw firewallError(`${label} must be a normalized absolute path`)
  }
}

function assertFixedPath(value, expected, label) {
  assertSafeAbsolutePath(value, label)
  if (value !== expected) throw firewallError(`${label} must be ${expected}`)
}

function normalizeHostGids(hostGids, { allowEmpty = false } = {}) {
  let values
  if (hostGids instanceof Set) {
    values = [...hostGids]
  } else if (Array.isArray(hostGids)) {
    values = [...hostGids]
  } else if (isPlainObject(hostGids)) {
    values = [hostGids.real, hostGids.effective, hostGids.saved, hostGids.realGid, hostGids.effectiveGid, hostGids.savedGid]
      .filter(value => value !== undefined && value !== null)
  } else {
    throw firewallError('hostGids must be a Set, array, or real/effective/saved gid object')
  }

  const normalized = new Set()
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
      throw firewallError('hostGids entries must be unsigned 32-bit integers')
    }
    normalized.add(value)
  }
  if (!allowEmpty && normalized.size === 0) throw firewallError('hostGids must contain at least one gid')
  return normalized
}

function assertGid(value, label) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_GID) {
    throw firewallError(`${label} must be an integer in [1, ${MAX_GID}]`)
  }
}

function assertProxyPort(value, label) {
  if (!Number.isSafeInteger(value) || value < MIN_PROXY_PORT || value > MAX_PROXY_PORT) {
    throw firewallError(`${label} must be an integer in [${MIN_PROXY_PORT}, ${MAX_PROXY_PORT}]`)
  }
}

function validateManifestStructure(manifest) {
  assertExactKeys(manifest, MANIFEST_KEYS, 'firewall manifest')
  if (manifest.version !== FIREWALL_MANIFEST_VERSION) {
    throw firewallError(`firewall manifest version must be ${FIREWALL_MANIFEST_VERSION}`)
  }
  if (manifest.anchor !== FIREWALL_ANCHOR) throw firewallError(`firewall manifest anchor must be ${FIREWALL_ANCHOR}`)
  assertFixedPath(manifest.fwctl, path.join(FIREWALL_ROOT, 'fwctl'), 'firewall manifest fwctl')
  assertFixedPath(manifest.gidcheck, path.join(FIREWALL_ROOT, 'gidcheck'), 'firewall manifest gidcheck')
  assertFixedPath(manifest.allowlist, path.join(FIREWALL_ROOT, 'chromium-allowlist.txt'), 'firewall manifest allowlist')
  if (!Array.isArray(manifest.slots) || manifest.slots.length === 0) {
    throw firewallError('firewall manifest slots must be a non-empty array')
  }

  const seen = { id: new Set(), group: new Set(), gid: new Set(), proxyPort: new Set(), launcher: new Set() }
  for (const [index, slot] of manifest.slots.entries()) {
    const label = `firewall manifest slots[${index}]`
    assertExactKeys(slot, SLOT_KEYS, label)
    if (typeof slot.id !== 'string' || !ID_PATTERN.test(slot.id)) {
      throw firewallError(`${label}.id must be a lowercase safe identifier`)
    }
    if (typeof slot.group !== 'string' || !GROUP_PATTERN.test(slot.group)) {
      throw firewallError(`${label}.group must be a safe group name`)
    }
    assertGid(slot.gid, `${label}.gid`)
    assertProxyPort(slot.proxyPort, `${label}.proxyPort`)
    assertSafeAbsolutePath(slot.launcher, `${label}.launcher`)
    if (typeof slot.launcherSha256 !== 'string' || !SHA256_PATTERN.test(slot.launcherSha256)) {
      throw firewallError(`${label}.launcherSha256 must be 64 hexadecimal characters`)
    }

    for (const field of ['id', 'group', 'gid', 'proxyPort', 'launcher']) {
      if (seen[field].has(slot[field])) {
        const label = field === 'proxyPort' ? 'port' : field
        throw firewallError(`duplicate slot ${label}: ${slot[field]}`)
      }
      seen[field].add(slot[field])
    }
  }

  for (const slot of manifest.slots) {
    assertFixedPath(
      slot.launcher,
      path.join(FIREWALL_ROOT, 'slots', slot.id, 'chromium-launcher'),
      `launcher for slot ${slot.id}`,
    )
  }
  return manifest
}

function validateManifest(manifest, hostGids, { allowEmptyHostGids = false } = {}) {
  validateManifestStructure(manifest)
  const normalizedHostGids = normalizeHostGids(hostGids, { allowEmpty: allowEmptyHostGids })
  for (const slot of manifest.slots) {
    if (normalizedHostGids.has(slot.gid)) {
      throw firewallError(`slot ${slot.id} gid ${slot.gid} conflicts with a Host gid`)
    }
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

function cloneManifest(manifest) {
  return deepFreeze(structuredClone(manifest))
}

async function verifyFirewallInstallation(manifest, fs = fsPromises) {
  const verifyDirectory = async (directoryPath, label) => {
    let stat
    try {
      stat = await fs.lstat(directoryPath)
    } catch (error) {
      throw firewallError(`${label} directory is missing or cannot be inspected: ${directoryPath}`, { cause: error })
    }
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      throw firewallError(`${label} directory must not be a symlink: ${directoryPath}`)
    }
    if (typeof stat.isDirectory !== 'function' || !stat.isDirectory()) {
      throw firewallError(`${label} must be a real directory: ${directoryPath}`)
    }
    if (stat.uid !== 0) throw firewallError(`${label} directory owner must be uid 0: ${directoryPath}`)
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 0o022) !== 0) {
      throw firewallError(`${label} directory must not be group/world-writable: ${directoryPath}`)
    }
    let realPath
    try {
      realPath = await fs.realpath(directoryPath)
    } catch (error) {
      throw firewallError(`${label} directory realpath cannot be resolved: ${directoryPath}`, { cause: error })
    }
    if (path.resolve(realPath) !== path.resolve(directoryPath)) {
      throw firewallError(`${label} directory resolves outside its validated path: ${directoryPath}`)
    }
  }

  const verifyFile = async (filePath, label, mode) => {
    let stat
    try {
      stat = await fs.lstat(filePath)
    } catch (error) {
      throw firewallError(`${label} is missing or cannot be inspected: ${filePath}`, { cause: error })
    }
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      throw firewallError(`${label} must not be a symlink: ${filePath}`)
    }
    if (typeof stat.isFile !== 'function' || !stat.isFile()) {
      throw firewallError(`${label} must be a regular file: ${filePath}`)
    }
    if (stat.uid !== 0) throw firewallError(`${label} owner must be uid 0: ${filePath}`)
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 0o7777) !== mode) {
      throw firewallError(`${label} mode must be ${mode.toString(8)}: ${filePath}`)
    }
    let realPath
    try {
      realPath = await fs.realpath(filePath)
    } catch (error) {
      throw firewallError(`${label} realpath cannot be resolved: ${filePath}`, { cause: error })
    }
    if (path.resolve(realPath) !== path.resolve(filePath)) {
      throw firewallError(`${label} resolves outside its validated path: ${filePath}`)
    }
  }

  await verifyDirectory(FIREWALL_ROOT, 'firewall root')
  await verifyDirectory(path.join(FIREWALL_ROOT, 'slots'), 'firewall slots')
  await verifyFile(manifest.fwctl, 'fwctl helper', HELPER_MODE)
  await verifyFile(manifest.gidcheck, 'gidcheck helper', HELPER_MODE)
  await verifyFile(manifest.allowlist, 'Chromium allowlist', ALLOWLIST_MODE)
  return true
}

function publicSlot(slot) {
  return Object.freeze({
    id: slot.id,
    group: slot.group,
    gid: slot.gid,
    proxyPort: slot.proxyPort,
    launcher: slot.launcher,
    launcherSha256: slot.launcherSha256,
  })
}

function sameSlot(left, right) {
  return SLOT_KEYS.every(key => left?.[key] === right[key])
}

function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256 || sessionId.includes('\0')) {
    throw firewallError('sessionId must be a non-empty string of at most 256 characters')
  }
}

function isLockBusy(error) {
  return error?.details?.reason === 'locked' || error?.code === 'FIREWALL_LOCKED'
}

function lockedError(message, details = {}) {
  return firewallError(message, { ...details, reason: 'locked' })
}

function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
}

async function gidcheckAllowsReclaim(gidcheckPath, gid, execFile = execFileAsync) {
  let result
  try {
    result = await execFile(gidcheckPath, ['--gid', String(gid), '--json'], { timeout: 10_000, maxBuffer: 1024 * 1024 })
  } catch (error) {
    throw firewallError(`gidcheck --gid ${gid} failed; refusing stale reclaim`, { cause: error })
  }
  let report
  try {
    report = JSON.parse(String(result?.stdout ?? ''))
  } catch (error) {
    throw firewallError(`gidcheck --gid ${gid} returned invalid JSON; refusing stale reclaim`, { cause: error })
  }
  if (report?.ok !== true
    || report.expected_gid !== gid
    || !Array.isArray(report.processes)
    || report.processes.length !== 0
    || report.unverifiable_pids !== 0) {
    throw firewallError(`gidcheck --gid ${gid} reports live processes, unverifiable pids, or no clear verdict; refusing stale reclaim`)
  }
  return true
}

const OWNER_KEYS = Object.freeze(['path', 'pid', 'sessionId', 'slotId', 'time', 'token'])
const TOKEN_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

export function createFirewallLockBackend({
  root = FIREWALL_LOCK_ROOT,
  fs = fsPromises,
  pid = process.pid,
  uid = process.getuid(),
  now = () => Date.now(),
  isPidAlive = defaultIsPidAlive,
  canReclaim,
  execFile = execFileAsync,
  maintenanceLock,
} = {}) {
  assertSafeAbsolutePath(root, 'firewall lock root')
  if (!fs || typeof fs.mkdir !== 'function' || typeof fs.lstat !== 'function' || typeof fs.readdir !== 'function' || typeof fs.readFile !== 'function' || typeof fs.writeFile !== 'function'
    || typeof fs.unlink !== 'function' || typeof fs.rmdir !== 'function' || typeof fs.rename !== 'function') {
    throw firewallError('firewall lock fs dependency must provide mkdir, lstat, readdir, readFile, writeFile, unlink, rmdir, and rename')
  }
  if (!Number.isSafeInteger(pid) || pid <= 1) throw firewallError('firewall lock pid must be a positive integer greater than 1')
  if (!Number.isSafeInteger(uid) || uid < 0) throw firewallError('firewall lock uid must be an unsigned integer')
  if (typeof now !== 'function' || typeof isPidAlive !== 'function' || typeof canReclaim !== 'function' || typeof execFile !== 'function') {
    throw firewallError('firewall lock now/isPidAlive/canReclaim/execFile dependencies must be functions')
  }
  if (maintenanceLock !== undefined && typeof maintenanceLock.acquire !== 'function') {
    throw firewallError('firewall maintenanceLock dependency must provide acquire')
  }

  const maintenanceLockPath = path.join(root, '.maintenance.shlock')
  const effectiveMaintenanceLock = maintenanceLock ?? {
    async acquire() {
      try {
        await execFile('/usr/bin/shlock', ['-p', String(pid), '-f', maintenanceLockPath], { timeout: 10_000, maxBuffer: 1024 * 1024 })
      } catch (error) {
        throw lockedError(`firewall maintenance lock is already held or unavailable: ${maintenanceLockPath}`, { cause: error })
      }
      return async () => {
        try {
          await fs.unlink(maintenanceLockPath)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw firewallError(`unable to release firewall maintenance lock ${maintenanceLockPath}`, { cause: error })
        }
      }
    },
  }
  const withMaintenanceLock = async operation => {
    const release = await effectiveMaintenanceLock.acquire()
    try {
      return await operation()
    } finally {
      await release()
    }
  }

  const lockPathFor = slotId => {
    if (typeof slotId !== 'string' || !ID_PATTERN.test(slotId)) throw firewallError('firewall lock slotId must be a safe identifier')
    return path.join(root, `${slotId}.lock`)
  }

  const verifyDirectory = async (directoryPath, label) => {
    let stat
    try {
      stat = await fs.lstat(directoryPath)
    } catch (error) {
      throw firewallError(`${label} directory is missing or cannot be inspected: ${directoryPath}`, { cause: error })
    }
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      throw firewallError(`${label} directory must not be a symlink: ${directoryPath}`)
    }
    if (typeof stat.isDirectory !== 'function' || !stat.isDirectory()) {
      throw firewallError(`${label} must be a real directory: ${directoryPath}`)
    }
    if (stat.uid !== uid) throw firewallError(`${label} owner must be uid ${uid}: ${directoryPath}`)
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 0o7777) !== 0o700) {
      throw firewallError(`${label} mode must be 700: ${directoryPath}`)
    }
    return stat
  }

  const maintenancePath = path.join(root, '.maintenance')
  const assertNoMaintenance = async () => {
    if (await recoverStaleMaintenance()) return
    try {
      await fs.lstat(maintenancePath)
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw firewallError(`unable to inspect firewall maintenance guard ${maintenancePath}`, { cause: error })
    }
    throw lockedError(`firewall lock maintenance is in progress: ${maintenancePath}`)
  }

  const readOwner = async (lockPath, slotId, expectedPath = lockPath) => {
    const ownerPath = path.join(lockPath, 'owner.json')
    let text
    try {
      text = await fs.readFile(ownerPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw firewallError(`unable to read firewall lock owner ${ownerPath}`, { cause: error })
    }
    let owner
    try {
      owner = JSON.parse(text)
    } catch (error) {
      throw lockedError(`firewall lock owner is invalid JSON: ${ownerPath}`, { cause: error })
    }
    assertExactKeys(owner, OWNER_KEYS, 'firewall lock owner')
    if (owner.path !== expectedPath || owner.slotId !== slotId
      || !Number.isSafeInteger(owner.pid) || owner.pid <= 1
      || typeof owner.sessionId !== 'string' || owner.sessionId.length === 0 || owner.sessionId.length > 256 || owner.sessionId.includes('\0')
      || !Number.isSafeInteger(owner.time) || owner.time < 0
      || typeof owner.token !== 'string' || !TOKEN_PATTERN.test(owner.token)) {
      throw lockedError(`firewall lock owner metadata is inconsistent: ${ownerPath}`)
    }
    return owner
  }

  const recoverStaleMaintenance = async () => {
    try {
      await fs.lstat(maintenancePath)
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw firewallError(`unable to inspect firewall maintenance guard ${maintenancePath}`, { cause: error })
    }
    await verifyDirectory(maintenancePath, 'firewall maintenance guard')
    const owner = await readOwner(maintenancePath, '__maintenance__')
    if (!owner) {
      try {
        await fs.rmdir(maintenancePath)
        return true
      } catch (error) {
        if (error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST') return false
        throw firewallError(`unable to remove empty firewall maintenance guard`, { cause: error })
      }
    }
    let alive
    try {
      alive = await isPidAlive(owner.pid)
    } catch (error) {
      throw firewallError(`unable to determine firewall maintenance pid liveness for ${owner.pid}`, { cause: error })
    }
    if (alive) return false

    const tombstone = path.join(root, `.maintenance.stale.${randomUUID()}`)
    try {
      await fs.rename(maintenancePath, tombstone)
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw firewallError(`unable to atomically reclaim firewall maintenance guard`, { cause: error })
    }
    const confirmed = await readOwner(tombstone, '__maintenance__', maintenancePath)
    if (confirmed && confirmed.token !== owner.token) {
      throw lockedError(`firewall maintenance guard changed during stale recovery; tombstone retained at ${tombstone}`)
    }
    if (confirmed) await fs.unlink(path.join(tombstone, 'owner.json'))
    try {
      await fs.rmdir(tombstone)
    } catch (error) {
      throw firewallError(`unable to remove stale firewall maintenance tombstone ${tombstone}`, { cause: error })
    }
    return true
  }

  const reclaimStale = async (lockPath, slotId) => {
    await verifyDirectory(lockPath, 'stale firewall slot lock')
    const owner = await readOwner(lockPath, slotId)
    if (!owner) return false
    let alive
    try {
      alive = await isPidAlive(owner.pid)
    } catch (error) {
      throw firewallError(`unable to determine firewall lock pid liveness for ${owner.pid}`, { cause: error })
    }
    if (alive) return false

    const confirmed = await readOwner(lockPath, slotId)
    if (!confirmed || confirmed.path !== owner.path || confirmed.token !== owner.token) return false
    let allowed = false
    try {
      allowed = await canReclaim(slotId)
    } catch (error) {
      throw firewallError(`gid reclaim verification failed for slot ${slotId}; refusing stale reclaim`, { cause: error })
    }
    if (!allowed) return false
    await fs.unlink(path.join(lockPath, 'owner.json'))
    try {
      await fs.rmdir(lockPath)
    } catch (error) {
      throw lockedError(`firewall lock changed while reclaiming stale owner: ${lockPath}`, { cause: error })
    }
    return true
  }

  const acquire = async ({ slotId, sessionId, token }) => {
    assertSessionId(sessionId)
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw firewallError('firewall lock token must be a UUID')
    const lockPath = lockPathFor(slotId)
    await fs.mkdir(root, { recursive: true, mode: 0o700 })
    await verifyDirectory(root, 'firewall lock root')

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await fs.mkdir(lockPath, { mode: 0o700 })
        await verifyDirectory(lockPath, 'firewall slot lock')
        break
      } catch (error) {
        if (error?.code !== 'EEXIST') throw firewallError(`unable to create firewall lock ${lockPath}`, { cause: error })
        await verifyDirectory(lockPath, 'firewall slot lock')
        if (attempt === 0) {
          const reclaimed = await withMaintenanceLock(async () => {
            const reclaimGuard = path.join(root, `${slotId}.reclaim`)
            await assertNoMaintenance()
            try {
              await fs.mkdir(reclaimGuard, { mode: 0o700 })
            } catch (guardError) {
              if (guardError?.code === 'EEXIST') throw lockedError(`firewall slot stale reclaim is already in progress: ${slotId}`)
              throw firewallError(`unable to create firewall reclaim guard for ${slotId}`, { cause: guardError })
            }
            let reclaimed = false
            let reclaimError
            try {
              await verifyDirectory(reclaimGuard, 'firewall reclaim guard')
              const guardToken = randomUUID()
              const guardOwner = {
                path: reclaimGuard,
                pid,
                sessionId,
                slotId,
                time: now(),
                token: guardToken,
              }
              try {
                await fs.writeFile(path.join(reclaimGuard, 'owner.json'), `${JSON.stringify(guardOwner, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
              } catch (error) {
                await fs.unlink(path.join(reclaimGuard, 'owner.json')).catch(() => {})
                await fs.rmdir(reclaimGuard).catch(() => {})
                throw firewallError(`unable to write firewall reclaim guard owner for ${slotId}`, { cause: error })
              }
              reclaimed = await reclaimStale(lockPath, slotId)
            } catch (error) {
              reclaimError = error
            }
            try {
              await fs.unlink(path.join(reclaimGuard, 'owner.json')).catch(error => {
                if (error?.code !== 'ENOENT') throw error
              })
              await fs.rmdir(reclaimGuard)
            } catch (cleanupError) {
              if (!reclaimError) reclaimError = firewallError(`unable to remove firewall reclaim guard for ${slotId}`, { cause: cleanupError })
            }
            if (reclaimError) throw reclaimError
            return reclaimed
          })
          if (reclaimed) continue
        }
        throw lockedError(`firewall slot is locked by another process: ${slotId}`)
      }
    }

    const owner = { path: lockPath, pid, sessionId, slotId, time: now(), token }
    try {
      await fs.writeFile(path.join(lockPath, 'owner.json'), `${JSON.stringify(owner, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      await fs.unlink(path.join(lockPath, 'owner.json')).catch(() => {})
      await fs.rmdir(lockPath).catch(() => {})
      throw firewallError(`unable to write firewall lock owner for ${slotId}`, { cause: error })
    }
    return { lockPath, token }
  }

  const release = async ({ slotId, token }) => {
    if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw firewallError('firewall lock token must be a UUID')
    const lockPath = lockPathFor(slotId)
    try {
      await verifyDirectory(root, 'firewall lock root')
      await verifyDirectory(lockPath, 'firewall slot lock')
    } catch (error) {
      if (error?.details?.cause?.code === 'ENOENT') return false
      throw error
    }
    const owner = await readOwner(lockPath, slotId)
    if (!owner || owner.token !== token) return false
    const confirmed = await readOwner(lockPath, slotId)
    if (!confirmed || confirmed.path !== owner.path || confirmed.token !== owner.token) return false
    await fs.unlink(path.join(lockPath, 'owner.json'))
    try {
      await fs.rmdir(lockPath)
    } catch (error) {
      throw firewallError(`unable to remove firewall lock directory ${lockPath}`, { cause: error })
    }
    return true
  }

  const cleanupStaleReclaimGuards = async () => {
    try {
      await fs.lstat(root)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw firewallError(`unable to inspect firewall lock root ${root}`, { cause: error })
    }
    await verifyDirectory(root, 'firewall lock root')
    return withMaintenanceLock(async () => {
    await recoverStaleMaintenance()
    try {
      await fs.mkdir(maintenancePath, { mode: 0o700 })
    } catch (error) {
      if (error?.code === 'EEXIST') throw lockedError(`firewall lock maintenance is already in progress: ${maintenancePath}`)
      throw firewallError(`unable to create firewall maintenance guard`, { cause: error })
    }

    let cleaned = []
    let failure
    try {
      const maintenanceToken = randomUUID()
      const assertMaintenanceOwned = async () => {
        await verifyDirectory(maintenancePath, 'firewall maintenance guard')
        const current = await readOwner(maintenancePath, '__maintenance__')
        if (!current || current.token !== maintenanceToken) {
          throw lockedError(`firewall maintenance ownership changed during cleanup: ${maintenancePath}`)
        }
      }
      await verifyDirectory(maintenancePath, 'firewall maintenance guard')
      await fs.writeFile(path.join(maintenancePath, 'owner.json'), `${JSON.stringify({
        path: maintenancePath,
        pid,
        sessionId: 'cleanup',
        slotId: '__maintenance__',
        time: now(),
        token: maintenanceToken,
      }, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
      await assertMaintenanceOwned()
      let names
      try {
        names = await fs.readdir(root)
      } catch (error) {
        throw firewallError(`unable to list firewall lock root ${root}`, { cause: error })
      }
      for (const name of names.filter(value => value.endsWith('.reclaim')).sort()) {
        const slotId = name.slice(0, -'.reclaim'.length)
        const guardPath = path.join(root, name)
        await verifyDirectory(guardPath, 'firewall reclaim guard')
        const owner = await readOwner(guardPath, slotId)
        if (!owner) throw lockedError(`firewall reclaim guard has no owner: ${guardPath}`)
        let alive
        try {
          alive = await isPidAlive(owner.pid)
        } catch (error) {
          throw firewallError(`unable to determine firewall reclaim guard pid liveness for ${owner.pid}`, { cause: error })
        }
        if (alive) continue
        const confirmed = await readOwner(guardPath, slotId)
        if (!confirmed || confirmed.path !== owner.path || confirmed.token !== owner.token) {
          throw lockedError(`firewall reclaim guard changed during cleanup: ${guardPath}`)
        }
        let allowed = false
        try {
          allowed = await canReclaim(slotId)
        } catch (error) {
          throw firewallError(`gid reclaim verification failed for guard ${slotId}; refusing cleanup`, { cause: error })
        }
        if (!allowed) throw firewallError(`gidcheck --gid is not clear for guard ${slotId}; refusing cleanup`)
        await assertMaintenanceOwned()
        await fs.unlink(path.join(guardPath, 'owner.json'))
        try {
          await fs.rmdir(guardPath)
        } catch (error) {
          throw firewallError(`unable to remove firewall reclaim guard ${guardPath}`, { cause: error })
        }
        cleaned.push({ slotId, path: guardPath, token: owner.token })
      }
    } catch (error) {
      failure = error
    } finally {
      try {
        await fs.unlink(path.join(maintenancePath, 'owner.json')).catch(error => {
          if (error?.code !== 'ENOENT') throw error
        })
        await fs.rmdir(maintenancePath).catch(error => {
          if (error?.code !== 'ENOENT') throw error
        })
      } catch (error) {
        if (!failure) failure = firewallError('unable to remove firewall maintenance guard', { cause: error })
      }
    }
    if (failure) throw failure
    return cleaned
    })
  }

  return Object.freeze({ root, acquire, release, cleanupStaleReclaimGuards })
}

export async function cleanupStaleFirewallReclaimGuards({ manifest, execFile = execFileAsync, installationFs = fsPromises, ...backendOptions } = {}) {
  let candidate
  try {
    candidate = structuredClone(manifest)
  } catch (error) {
    throw firewallError('firewall manifest must be cloneable data', { cause: error })
  }
  validateManifest(candidate, [], { allowEmptyHostGids: true })
  await verifyFirewallInstallation(candidate, installationFs)
  const slotById = new Map(candidate.slots.map(slot => [slot.id, slot]))
  const backend = createFirewallLockBackend({
    ...backendOptions,
    canReclaim: slotId => {
      const slot = slotById.get(slotId)
      if (!slot) throw firewallError(`firewall manifest has no slot ${slotId}`)
      return gidcheckAllowsReclaim(candidate.gidcheck, slot.gid, execFile)
    },
  })
  return backend.cleanupStaleReclaimGuards()
}

export async function loadFirewallManifest(manifestPath, { fs = fsPromises } = {}) {
  const expectedPath = path.join(FIREWALL_ROOT, 'manifest.json')
  if (manifestPath !== expectedPath) throw firewallError(`firewall manifest path must be ${expectedPath}`)
  if (!fs || typeof fs.lstat !== 'function' || typeof fs.realpath !== 'function' || typeof fs.readFile !== 'function') {
    throw firewallError('firewall manifest fs dependency must provide lstat, realpath, and readFile')
  }

  let stat
  try {
    stat = await fs.lstat(manifestPath)
  } catch (error) {
    throw firewallError(`firewall manifest is missing or cannot be inspected: ${manifestPath}`, { cause: error })
  }
  if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
    throw firewallError(`firewall manifest must not be a symlink: ${manifestPath}`)
  }
  if (typeof stat.isFile !== 'function' || !stat.isFile()) {
    throw firewallError(`firewall manifest must be a regular file: ${manifestPath}`)
  }
  if (stat.uid !== 0) throw firewallError(`firewall manifest owner must be uid 0: ${manifestPath}`)
  if (!Number.isSafeInteger(stat.mode) || (stat.mode & 0o7777) !== 0o644) {
    throw firewallError(`firewall manifest mode must be 644: ${manifestPath}`)
  }

  let realPath
  try {
    realPath = await fs.realpath(manifestPath)
  } catch (error) {
    throw firewallError(`firewall manifest realpath cannot be resolved: ${manifestPath}`, { cause: error })
  }
  if (path.resolve(realPath) !== path.resolve(manifestPath)) {
    throw firewallError(`firewall manifest resolves outside its validated path: ${manifestPath}`)
  }

  let text
  try {
    text = await fs.readFile(manifestPath, 'utf8')
  } catch (error) {
    throw firewallError(`unable to read firewall manifest ${manifestPath}`, { cause: error })
  }

  let manifest
  try {
    manifest = JSON.parse(text)
  } catch (error) {
    throw firewallError(`firewall manifest ${manifestPath} is not valid JSON`, { cause: error })
  }
  validateManifest(manifest, [], { allowEmptyHostGids: true })
  return cloneManifest(manifest)
}

export function validateFirewallManifest(manifest, hostGids) {
  validateManifest(manifest, hostGids)
}

export class FirewallSlotAllocator {
  constructor(manifest, { hostGids, fs = fsPromises, execFile, lockBackend } = {}) {
    let candidate
    try {
      candidate = structuredClone(manifest)
    } catch (error) {
      throw firewallError('firewall manifest must be cloneable data', { cause: error })
    }
    validateFirewallManifest(candidate, hostGids)
    if (!fs || typeof fs.lstat !== 'function' || typeof fs.readFile !== 'function' || typeof fs.realpath !== 'function') {
      throw firewallError('FirewallSlotAllocator fs dependency must provide lstat, readFile, and realpath')
    }
    if (execFile !== undefined && typeof execFile !== 'function') {
      throw firewallError('FirewallSlotAllocator execFile dependency must be a function')
    }
    if (lockBackend !== undefined && (typeof lockBackend.acquire !== 'function' || typeof lockBackend.release !== 'function')) {
      throw firewallError('FirewallSlotAllocator lockBackend must provide acquire and release')
    }

    this._manifest = deepFreeze(candidate)
    this._slots = this._manifest.slots
    this._slotById = new Map(this._slots.map(slot => [slot.id, slot]))
    this._hostGids = normalizeHostGids(hostGids)
    this._fs = fs
    this._execFile = execFile
    if (lockBackend === undefined) {
      lockBackend = createFirewallLockBackend({
        canReclaim: slotId => this._canReclaimSlot(this._slotById.get(slotId)),
      })
    }
    this._lockBackend = lockBackend
    this._allocations = new Map()
    this._owners = new Map()
    this._acquiring = new Map()
    this._releasing = new Set()
    this._slotTokens = new Map()
    this._handleTokens = new WeakMap()
  }

  async _verifyFile(filePath, { label, uid = 0, gid, mode }) {
    let stat
    try {
      stat = await this._fs.lstat(filePath)
    } catch (error) {
      throw firewallError(`${label} is missing or cannot be inspected: ${filePath}`, { cause: error })
    }
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      throw firewallError(`${label} must not be a symlink: ${filePath}`)
    }
    if (typeof stat.isFile !== 'function' || !stat.isFile()) {
      throw firewallError(`${label} must be a regular file: ${filePath}`)
    }
    if (stat.uid !== uid) throw firewallError(`${label} owner must be uid ${uid}: ${filePath}`)
    if (gid !== undefined && stat.gid !== gid) throw firewallError(`${label} group must be gid ${gid}: ${filePath}`)
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 0o7777) !== mode) {
      throw firewallError(`${label} mode must be ${mode.toString(8)}: ${filePath}`)
    }

    let realPath
    try {
      realPath = await this._fs.realpath(filePath)
    } catch (error) {
      throw firewallError(`${label} realpath cannot be resolved: ${filePath}`, { cause: error })
    }
    if (path.resolve(realPath) !== path.resolve(filePath)) {
      throw firewallError(`${label} resolves outside its validated path: ${filePath}`)
    }
    return stat
  }

  async _verifyDirectory(directoryPath, label) {
    let stat
    try {
      stat = await this._fs.lstat(directoryPath)
    } catch (error) {
      throw firewallError(`${label} directory is missing or cannot be inspected: ${directoryPath}`, { cause: error })
    }
    if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) {
      throw firewallError(`${label} directory must not be a symlink: ${directoryPath}`)
    }
    if (typeof stat.isDirectory !== 'function' || !stat.isDirectory()) {
      throw firewallError(`${label} must be a directory: ${directoryPath}`)
    }
    if (stat.uid !== 0) throw firewallError(`${label} directory owner must be uid 0: ${directoryPath}`)
    if (!Number.isSafeInteger(stat.mode) || (stat.mode & 0o022) !== 0) {
      throw firewallError(`${label} directory must not be group/world-writable: ${directoryPath}`)
    }

    let realPath
    try {
      realPath = await this._fs.realpath(directoryPath)
    } catch (error) {
      throw firewallError(`${label} directory realpath cannot be resolved: ${directoryPath}`, { cause: error })
    }
    if (path.resolve(realPath) !== path.resolve(directoryPath)) {
      throw firewallError(`${label} directory resolves outside its validated path: ${directoryPath}`)
    }
    return stat
  }

  async _sha256(filePath, label) {
    if (this._execFile) {
      let result
      try {
        result = await this._execFile('/usr/bin/shasum', ['-a', '256', filePath])
      } catch (error) {
        throw firewallError(`${label} sha256 command failed: ${filePath}`, { cause: error })
      }
      const match = /^([0-9a-f]{64})\s/iu.exec(String(result?.stdout ?? ''))
      if (!match) throw firewallError(`${label} sha256 command returned invalid output: ${filePath}`)
      return match[1].toLowerCase()
    }

    let content
    try {
      content = await this._fs.readFile(filePath)
    } catch (error) {
      throw firewallError(`${label} cannot be read for sha256: ${filePath}`, { cause: error })
    }
    return createHash('sha256').update(content).digest('hex')
  }

  async _canReclaimSlot(slot) {
    const validated = this._slotById.get(slot?.id)
    if (!validated || !sameSlot(slot, validated)) throw firewallError('cannot verify gid reclaim for an unknown slot')
    await this.verifyInstallation()
    return gidcheckAllowsReclaim(this._manifest.gidcheck, validated.gid, this._execFile ?? execFileAsync)
  }

  async verifyInstallation() {
    return verifyFirewallInstallation(this._manifest, this._fs)
  }

  async verifySlot(slot) {
    const validated = this._slotById.get(slot?.id)
    if (!validated || !sameSlot(slot, validated)) {
      throw firewallError('slot is not present in the validated firewall manifest')
    }
    slot = validated

    await this.verifyInstallation()
    await this._verifyDirectory(path.dirname(slot.launcher), `slot ${slot.id}`)
    await this._verifyFile(slot.launcher, {
      label: `launcher for slot ${slot.id}`,
      gid: slot.gid,
      mode: LAUNCHER_MODE,
    })

    const actualHash = await this._sha256(slot.launcher, `launcher for slot ${slot.id}`)
    if (actualHash !== slot.launcherSha256.toLowerCase()) {
      throw firewallError(`launcher for slot ${slot.id} sha256 does not match the manifest`)
    }
    return true
  }

  _issueSlot(slot) {
    const handle = publicSlot(slot)
    const token = this._slotTokens.get(slot.id)
    if (token !== undefined) this._handleTokens.set(handle, token)
    return handle
  }

  async acquire(sessionId) {
    assertSessionId(sessionId)
    const pending = this._acquiring.get(sessionId)
    if (pending) {
      const handle = await pending
      const token = this._handleTokens.get(handle)
      if (this._allocations.get(sessionId) !== handle.id
        || this._owners.get(handle.id) !== sessionId
        || this._releasing.has(handle.id)
        || token === undefined
        || this._slotTokens.get(handle.id) !== token) {
        throw firewallError(`slot ${handle.id} allocation changed while acquire was pending`)
      }
      return this._issueSlot(this._slotById.get(handle.id))
    }

    const existingId = this._allocations.get(sessionId)
    if (existingId) {
      const slot = this._slotById.get(existingId)
      const token = this._slotTokens.get(slot.id)
      const handle = this._issueSlot(slot)
      await this.verifySlot(slot)
      if (this._allocations.get(sessionId) !== slot.id
        || this._owners.get(slot.id) !== sessionId
        || this._releasing.has(slot.id)
        || this._slotTokens.get(slot.id) !== token) {
        throw firewallError(`slot ${slot.id} allocation changed during verification`)
      }
      return handle
    }

    if (!this._slots.some(candidate => !this._owners.has(candidate.id) && !this._releasing.has(candidate.id))) {
      throw firewallError('no firewall slots available: all slots are occupied')
    }

    const token = randomUUID()
    let reservedSlot
    let lockAcquired = false
    const acquisition = (async () => {
      try {
        for (const candidate of this._slots) {
          if (this._owners.has(candidate.id) || this._releasing.has(candidate.id)) continue
          this._owners.set(candidate.id, sessionId)
          reservedSlot = candidate
          try {
            await this._lockBackend.acquire({
              slotId: candidate.id,
              sessionId,
              token,
              pid: process.pid,
              time: Date.now(),
            })
            lockAcquired = true
            break
          } catch (error) {
            if (this._owners.get(candidate.id) === sessionId) this._owners.delete(candidate.id)
            reservedSlot = undefined
            if (isLockBusy(error)) continue
            throw error
          }
        }
        if (!reservedSlot || !lockAcquired) throw firewallError('no firewall slots available: all slots are locked')
        await this.verifySlot(reservedSlot)
        await this._canReclaimSlot(reservedSlot)
        this._slotTokens.set(reservedSlot.id, token)
        this._allocations.set(sessionId, reservedSlot.id)
        return this._issueSlot(reservedSlot)
      } catch (error) {
        let failure = error
        if (reservedSlot && lockAcquired) {
          try {
            await this._lockBackend.release({ slotId: reservedSlot.id, token })
          } catch (releaseError) {
            failure = firewallError('slot acquisition failed and firewall lock cleanup failed', { cause: error, releaseError })
          }
        }
        if (reservedSlot && this._owners.get(reservedSlot.id) === sessionId) {
          this._owners.delete(reservedSlot.id)
          this._slotTokens.delete(reservedSlot.id)
        }
        throw failure
      }
    })()
    this._acquiring.set(sessionId, acquisition)
    const cleanup = () => {
      if (this._acquiring.get(sessionId) === acquisition) this._acquiring.delete(sessionId)
    }
    acquisition.then(cleanup, cleanup)
    return acquisition
  }

  async release(slotOrId) {
    const isHandle = slotOrId !== null && typeof slotOrId === 'object'
    const id = typeof slotOrId === 'string' ? slotOrId : slotOrId?.id
    if (typeof id !== 'string' || id.length === 0) throw firewallError('release requires a slot object or slot id')

    if (isHandle) {
      const token = this._handleTokens.get(slotOrId)
      if (token === undefined || this._slotTokens.get(id) !== token) return false
    }

    for (const sessionId of this._acquiring.keys()) {
      if (this._owners.get(id) === sessionId) {
        throw firewallError(`cannot release slot ${id} while session ${sessionId} is still acquiring it`)
      }
    }

    const sessionId = this._owners.get(id)
    if (!sessionId || this._releasing.has(id)) return false
    this._releasing.add(id)
    const token = this._slotTokens.get(id)
    let released
    try {
      released = await this._lockBackend.release({ slotId: id, token })
    } catch (error) {
      this._releasing.delete(id)
      throw error
    }
    if (!released) {
      this._releasing.delete(id)
      return false
    }
    this._owners.delete(id)
    this._allocations.delete(sessionId)
    this._slotTokens.delete(id)
    this._releasing.delete(id)
    return true
  }

  snapshot() {
    const slots = this._slots.map(slot => Object.freeze({
      id: slot.id,
      group: slot.group,
      gid: slot.gid,
      proxyPort: slot.proxyPort,
      sessionId: this._owners.get(slot.id) ?? null,
      state: this._owners.has(slot.id) ? 'allocated' : 'free',
    }))
    const allocations = Object.freeze(Object.fromEntries(this._allocations.entries()))
    return Object.freeze({ slots: Object.freeze(slots), allocations })
  }
}

export function renderPfRules(slot) {
  assertExactKeys(slot, SLOT_KEYS, 'firewall slot')
  const { id, group, gid, proxyPort, launcher, launcherSha256 } = slot
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw firewallError('firewall slot id must be a safe identifier')
  if (typeof group !== 'string' || !GROUP_PATTERN.test(group)) throw firewallError('firewall slot group must be a safe group name')
  assertGid(gid, 'firewall slot gid')
  assertProxyPort(proxyPort, 'firewall slot proxyPort')
  assertSafeAbsolutePath(launcher, 'firewall slot launcher')
  if (typeof launcherSha256 !== 'string' || !SHA256_PATTERN.test(launcherSha256)) {
    throw firewallError('firewall slot launcherSha256 must be 64 hexadecimal characters')
  }

  return [
    `pass out quick on lo0 inet proto tcp from any to 127.0.0.1 port ${proxyPort} group ${gid} keep state`,
    `block out quick inet proto { tcp, udp } from any to any group ${gid}`,
    `block out quick inet6 proto { tcp, udp } from any to any group ${gid}`,
    `block in quick inet proto { tcp, udp } from any to any group ${gid}`,
    `block in quick inet6 proto { tcp, udp } from any to any group ${gid}`,
    '',
  ].join('\n')
}
