#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

export const ATTESTATION_PATH = '/usr/local/libexec/dsh-agent-browser/root-canary-attestation.json'
export const SCRIPT_HASHES_PATH = '/usr/local/libexec/dsh-agent-browser/script-hashes.json'
export const ATTESTATION_MAX_AGE_MS = 24 * 60 * 60 * 1000
const MAX_TARBALL_BYTES = 64 * 1024 * 1024
const MAX_ARCHIVE_MEMBERS = 4096
const MAX_MEMBER_BYTES = 64 * 1024 * 1024
const MAX_TOTAL_MEMBER_BYTES = 256 * 1024 * 1024
const CHILD_TIMEOUT_MS = 15_000
const CHILD_ENV = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' }
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000
const SHA256_PATTERN = /^[0-9a-f]{64}$/u
const EXPECTED_CANARIES = ['network-and-host-crash', 'multi-host-lock', 'host-end-to-end']
const FWCTL = '/usr/local/libexec/dsh-agent-browser/fwctl'

function usage() {
  console.error('Usage: node scripts/firewall-promotion-gate.mjs --tarball FILE [--evidence-only] [--json]')
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function normalizeArchiveName(name) {
  if (typeof name !== 'string' || !name || /[\0\n\r]/u.test(name)) {
    throw new Error(`unsafe tarball member name: ${JSON.stringify(name)}`)
  }
  let normalized = name
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  if (normalized === '') normalized = '.'
  if (normalized === '.') return normalized
  if (path.posix.isAbsolute(normalized) || normalized.split('/').includes('..')
    || normalized.startsWith('-') || /[*?\[\]]/u.test(normalized)) {
    throw new Error(`unsafe tarball member: ${name}`)
  }
  return normalized.replace(/\/+$/u, '')
}

function inspectArchive(tarballPath) {
  const python = `
import json
import sys
import tarfile

try:
    with tarfile.open(sys.argv[1], 'r:gz') as archive:
        total_size = 0
        rows = []
        for member in archive:
            if len(rows) >= 4096:
                raise ValueError('archive member count exceeds limit')
            if member.isfile():
                kind = 'file'
                if member.size > 64 * 1024 * 1024:
                    raise ValueError('archive member size exceeds limit')
                total_size += member.size
                if total_size > 256 * 1024 * 1024:
                    raise ValueError('archive total expanded size exceeds limit')
            elif member.isdir():
                kind = 'dir'
            else:
                kind = 'other'
            rows.append({
                'name': member.name,
                'kind': kind,
                'size': member.size,
                'linkname': member.linkname,
            })
        print(json.dumps(rows, ensure_ascii=False))
except Exception as error:
    print(str(error), file=sys.stderr)
    raise SystemExit(1)
`
  const result = spawnSync('/usr/bin/python3', ['-c', python, tarballPath], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: CHILD_TIMEOUT_MS,
    env: CHILD_ENV,
  })
  if (result.status !== 0) {
    throw new Error(`cannot inspect evidence tarball: ${result.stderr?.trim() || result.status}`)
  }
  let rows
  try {
    rows = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`cannot parse evidence tarball member listing: ${error.message}`)
  }
  if (!Array.isArray(rows)) throw new Error('evidence tarball member listing is invalid')

  const members = new Map()
  for (const row of rows) {
    if (!row || typeof row.name !== 'string' || !['file', 'dir', 'other'].includes(row.kind)) {
      throw new Error('evidence tarball contains an invalid member record')
    }
    if (row.kind !== 'file' && row.kind !== 'dir') {
      throw new Error(`evidence tarball contains a non-regular member: ${row.name}`)
    }
    const normalized = normalizeArchiveName(row.name)
    if (members.has(normalized)) throw new Error(`evidence tarball contains a duplicate member: ${normalized}`)
    members.set(normalized, { ...row, name: row.name, normalized })
  }
  return members
}

function snapshotTarball(tarballPath) {
  const before = fs.lstatSync(tarballPath)
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error('evidence tarball must be a regular non-symlink file')
  }
  if (before.size > MAX_TARBALL_BYTES) throw new Error('evidence tarball exceeds the 64 MiB limit')
  const inputFd = fs.openSync(tarballPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
  let snapshotDir = ''
  let outputFd
  try {
    const opened = fs.fstatSync(inputFd)
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw new Error('evidence tarball changed while it was being opened')
    }
    snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-promotion-gate-snapshot-'))
    const snapshotPath = path.join(snapshotDir, 'evidence.tar.gz')
    outputFd = fs.openSync(snapshotPath, 'wx', 0o600)
    const digest = createHash('sha256')
    const buffer = Buffer.alloc(1024 * 1024)
    let total = 0
    while (true) {
      const count = fs.readSync(inputFd, buffer, 0, buffer.length, null)
      if (count === 0) break
      total += count
      if (total > MAX_TARBALL_BYTES) throw new Error('evidence tarball exceeds the 64 MiB limit')
      digest.update(buffer.subarray(0, count))
      fs.writeFileSync(outputFd, buffer.subarray(0, count))
    }
    fs.fsyncSync(outputFd)
    fs.closeSync(outputFd)
    outputFd = undefined
    return {
      snapshotPath,
      tarballSha256: digest.digest('hex'),
      size: total,
      cleanup() {
        fs.rmSync(snapshotDir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    if (outputFd !== undefined) fs.closeSync(outputFd)
    if (snapshotDir) fs.rmSync(snapshotDir, { recursive: true, force: true })
    throw error
  } finally {
    fs.closeSync(inputFd)
  }
}

function validateEvidence(tarballPath) {
  const snapshot = snapshotTarball(tarballPath)
  try {
    const tarballSha256 = snapshot.tarballSha256
    const tarballName = path.basename(tarballPath)
  const nameMatch = /^firewall-root-canary-([A-Za-z0-9_-]+)\.tar\.gz$/u.exec(tarballName)
  if (!nameMatch) throw new Error(`evidence tarball has an invalid name: ${tarballName}`)
  const runToken = nameMatch[1]

  const members = inspectArchive(snapshot.snapshotPath)
  const memberCount = members.size
  const readMember = memberName => {
    const normalized = normalizeArchiveName(memberName)
    const member = members.get(normalized)
    if (!member || member.kind !== 'file') throw new Error(`evidence tarball is missing regular file: ${normalized}`)
    if (member.size > MAX_MEMBER_BYTES) throw new Error(`evidence member exceeds the 64 MiB limit: ${normalized}`)
    const python = `
import sys
import tarfile
with tarfile.open(sys.argv[1], 'r:gz') as archive:
    member = archive.getmember(sys.argv[2])
    if not member.isfile():
        raise SystemExit('member is not a regular file')
    extracted = archive.extractfile(member)
    if extracted is None:
        raise SystemExit('member cannot be extracted')
    data = extracted.read()
    if len(data) != member.size:
        raise SystemExit('member size mismatch')
    sys.stdout.buffer.write(data)
`
    const result = spawnSync('/usr/bin/python3', ['-c', python, snapshot.snapshotPath, member.name], {
      encoding: null,
      maxBuffer: MAX_MEMBER_BYTES,
      timeout: CHILD_TIMEOUT_MS,
      env: CHILD_ENV,
    })
    if (result.status !== 0) {
      throw new Error(`cannot read evidence member ${normalized}: ${result.stderr?.toString('utf8')?.trim() || `exit ${result.status}`}`)
    }
    return result.stdout
  }
  const readJsonMember = memberName => JSON.parse(readMember(memberName).toString('utf8'))

  const summaryBytes = readMember('summary.json')
  const summary = JSON.parse(summaryBytes.toString('utf8'))
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
    throw new Error('root canary summary is not an object')
  }
  if (summary.schemaVersion !== 1 || summary.canariesOnly !== false) {
    throw new Error('production promotion requires a full schemaVersion=1 root canary run, not canaries-only')
  }
  if (summary.status !== 'PASS' || summary.installExit !== 0) {
    throw new Error('root canary summary is not PASS with installExit=0')
  }
  if (typeof summary.rootEvidenceDir !== 'string'
    || !summary.rootEvidenceDir.startsWith('/var/backups/dsh-agent-browser/root-canary-')
    || summary.rootEvidenceDir.split('/').includes('..')) {
    throw new Error('rootEvidenceDir is outside the root-owned staging area')
  }
  if (typeof summary.tarballPath !== 'string' || path.basename(summary.tarballPath) !== tarballName) {
    throw new Error('summary tarballPath does not match the evidence tarball')
  }
  const targetUser = summary.targetUser
  if (!targetUser || typeof targetUser !== 'object' || Array.isArray(targetUser)
    || typeof targetUser.name !== 'string' || !targetUser.name
    || !Number.isInteger(targetUser.uid) || targetUser.uid === 0
    || !Number.isInteger(targetUser.gid)) {
    throw new Error('summary targetUser is invalid')
  }

  const payloadBytes = readMember('root-canary-evidence.json')
  const payloadManifestSha256 = sha256(payloadBytes)
  if (payloadManifestSha256 !== summary.payloadManifestSha256) {
    throw new Error('payload manifest SHA-256 does not match summary')
  }
  const payload = JSON.parse(payloadBytes.toString('utf8'))
  if (payload?.schemaVersion !== 1 || payload?.rootEvidenceDir !== summary.rootEvidenceDir || !Array.isArray(payload?.files)) {
    throw new Error('payload manifest schema or rootEvidenceDir is invalid')
  }

  const payloadPaths = new Set()
  for (const entry of payload.files) {
    if (!entry || typeof entry.path !== 'string') throw new Error('payload manifest contains an invalid path entry')
    const normalized = normalizeArchiveName(entry.path)
    if (normalized === '.' || normalized !== entry.path) {
      throw new Error(`payload manifest contains a non-canonical path: ${entry.path}`)
    }
    if (normalized === 'summary.json' || normalized === 'root-canary-evidence.json') {
      throw new Error(`payload manifest may not include its own summary or manifest: ${normalized}`)
    }
    if (payloadPaths.has(normalized)) throw new Error(`payload manifest contains a duplicate path: ${normalized}`)
    if (!SHA256_PATTERN.test(entry.sha256) || !Number.isInteger(entry.size) || entry.size < 0) {
      throw new Error(`payload manifest contains invalid hash or size: ${normalized}`)
    }
    payloadPaths.add(normalized)
  }

  const requiredPayload = new Set(['install.stdout.log', 'install.stderr.log'])
  for (const name of EXPECTED_CANARIES) {
    for (const suffix of ['.json', '.stderr.log', '.supervisor.json']) requiredPayload.add(`${name}${suffix}`)
  }
  for (const required of requiredPayload) {
    if (!payloadPaths.has(required)) throw new Error(`payload manifest is missing required evidence: ${required}`)
  }

  const allowedArchiveFiles = new Set(['summary.json', 'root-canary-evidence.json', ...payloadPaths])
  for (const [name, member] of members) {
    if (member.kind === 'file' && !allowedArchiveFiles.has(name)) {
      throw new Error(`archive contains a file outside the payload manifest: ${name}`)
    }
  }
  for (const payloadPath of payloadPaths) {
    const member = members.get(payloadPath)
    if (!member || member.kind !== 'file') throw new Error(`payload file is missing from the archive: ${payloadPath}`)
  }

  const canaries = Array.isArray(summary.canaries) ? summary.canaries : []
  if (canaries.length !== EXPECTED_CANARIES.length) throw new Error('summary must contain exactly three canaries')
  for (const name of EXPECTED_CANARIES) {
    const record = canaries.find(item => item?.name === name)
    if (!record || record.status !== 'PASS' || record.exitCode !== 0 || record.timedOut !== false
      || record.supervisorExit !== 0) {
      throw new Error(`canary ${name} is not a clean PASS`)
    }
    for (const errorField of ['spawnError', 'stdoutError', 'supervisorResultError', 'killError']) {
      if (record[errorField]) throw new Error(`canary ${name} summary contains ${errorField}`)
    }
    const canonical = {
      stdout: `${name}.json`,
      stderr: `${name}.stderr.log`,
      supervisorResult: `${name}.supervisor.json`,
    }
    for (const [key, expected] of Object.entries(canonical)) {
      if (record[key] !== expected) {
        throw new Error(`canary ${name} must use canonical ${key}=${expected}; found ${String(record[key])}`)
      }
      if (!payloadPaths.has(expected)) throw new Error(`canary ${name} ${key} is not in payloadPaths: ${expected}`)
    }
    const canaryOutput = readJsonMember(record.stdout)
    if (canaryOutput?.status !== 'PASS'
      || (Object.hasOwn(canaryOutput, 'errors') && (!Array.isArray(canaryOutput.errors) || canaryOutput.errors.length > 0))) {
      throw new Error(`canary ${name} stdout is not PASS`)
    }
    const supervisor = readJsonMember(record.supervisorResult)
    if (supervisor?.timedOut !== false || supervisor?.exitCode !== 0 || supervisor?.spawnError || supervisor?.killError) {
      throw new Error(`canary ${name} supervisor evidence is not clean`)
    }
    if (record.timeoutSeconds !== undefined && supervisor?.timeoutSeconds !== record.timeoutSeconds) {
      throw new Error(`canary ${name} supervisor timeoutSeconds does not match the summary`)
    }
    readMember(record.stderr)
  }

  for (const entry of payload.files) {
    const bytes = readMember(entry.path)
    if (bytes.length !== entry.size || sha256(bytes) !== entry.sha256) {
      throw new Error(`payload hash mismatch: ${entry.path}`)
    }
  }

  return {
    tarballPath,
    tarballName,
    tarballSha256,
    runToken,
    summary,
    summarySha256: sha256(summaryBytes),
    payload,
    payloadManifestSha256,
    payloadPaths,
    canaries,
    memberCount,
    tarballSize: snapshot.size,
  }
  } finally {
    snapshot.cleanup()
  }
}

function readRootAttestation(filePath = ATTESTATION_PATH) {
  let fd
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    fd = fs.openSync(filePath, flags)
    const info = fs.fstatSync(fd)
    const metadata = {
      uid: info.uid,
      gid: info.gid,
      mode: info.mode & 0o7777,
      isFile: info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
    }
    const bytes = fs.readFileSync(fd)
    let attestation
    try {
      attestation = JSON.parse(bytes.toString('utf8'))
    } catch (error) {
      throw new Error(`root canary attestation is invalid JSON: ${error.message}`)
    }
    return { attestation, metadata }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('root canary attestation')) throw error
    throw new Error(`root canary attestation is missing or unreadable: ${error.message}`)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

function readRootScriptHashes(filePath = SCRIPT_HASHES_PATH) {
  let fd
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
    fd = fs.openSync(filePath, flags)
    const info = fs.fstatSync(fd)
    const metadata = {
      uid: info.uid,
      gid: info.gid,
      mode: info.mode & 0o7777,
      isFile: info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
    }
    const bytes = fs.readFileSync(fd)
    let manifest
    try {
      manifest = JSON.parse(bytes.toString('utf8'))
    } catch (error) {
      throw new Error(`root script-hashes manifest is invalid JSON: ${error.message}`)
    }
    return { manifest, metadata }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('root script-hashes manifest')) throw error
    throw new Error(`root script-hashes manifest is missing or unreadable: ${error.message}`)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

export function validateScriptHashes({ manifest, metadata, expectedUid = 0, expectedMode = 0o644 }) {
  if (!metadata?.isFile || metadata.isSymbolicLink) {
    throw new Error('root script-hashes manifest must be a regular non-symlink file')
  }
  if (metadata.uid !== expectedUid) {
    throw new Error(`root script-hashes manifest owner is invalid: expected uid ${expectedUid}, found ${metadata.uid}`)
  }
  if (metadata.mode !== expectedMode) {
    throw new Error(`root script-hashes manifest mode is invalid: expected ${expectedMode.toString(8)}, found ${metadata.mode.toString(8)}`)
  }
  const requiredKeys = {
    schemaVersion: 1,
    createdAt: null,
    sourceRoot: null,
    runnerPath: null,
    runnerSha256: null,
    installerPath: null,
    installerSha256: null,
    sourceBundleSha256: null,
    canaryBundleRoot: null,
    canaryBundleSha256: null,
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || Object.keys(manifest).length !== Object.keys(requiredKeys).length
    || Object.keys(requiredKeys).some(key => !Object.hasOwn(manifest, key))) {
    throw new Error('root script-hashes manifest schema is invalid')
  }
  if (manifest.schemaVersion !== 1) throw new Error('root script-hashes manifest schemaVersion must be 1')
  if (typeof manifest.createdAt !== 'string' || !Number.isFinite(Date.parse(manifest.createdAt))) {
    throw new Error('root script-hashes manifest createdAt is invalid')
  }
  for (const key of ['sourceRoot', 'runnerPath', 'installerPath', 'canaryBundleRoot']) {
    if (typeof manifest[key] !== 'string' || !path.isAbsolute(manifest[key]) || /[\0\n\r\t]/u.test(manifest[key])) {
      throw new Error(`root script-hashes manifest ${key} is invalid`)
    }
  }
  if (manifest.runnerPath !== '/usr/local/libexec/dsh-agent-browser/root-canary-runner.sh'
    || manifest.installerPath !== '/usr/local/libexec/dsh-agent-browser/install-firewall.sh'
    || manifest.canaryBundleRoot !== '/usr/local/libexec/dsh-agent-browser/root-canary-staging'
    || manifest.sourceRoot !== '/usr/local/libexec/dsh-agent-browser/root-canary-source') {
    throw new Error('root script-hashes manifest contains unexpected installed paths')
  }
  for (const key of ['runnerSha256', 'installerSha256', 'sourceBundleSha256', 'canaryBundleSha256']) {
    if (!SHA256_PATTERN.test(manifest[key] ?? '')) throw new Error(`root script-hashes manifest ${key} is invalid`)
  }
  return manifest
}

export function computeCanaryBundleSha256(bundleRoot, { expectedUid = 0 } = {}) {
  const digest = createHash('sha256')
  let fileCount = 0
  let totalBytes = 0
  const visit = (directory, relativeDirectory = '') => {
    const info = fs.lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== expectedUid || (info.mode & 0o7777) !== 0o755) {
      throw new Error(`root-owned canary bundle directory is invalid: ${directory}`)
    }
    const names = fs.readdirSync(directory).sort()
    for (const name of names) {
      const absolute = path.join(directory, name)
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name
      const child = fs.lstatSync(absolute)
      if (child.isSymbolicLink()) throw new Error(`root-owned canary bundle contains a symlink: ${relative}`)
      if (child.isDirectory()) {
        visit(absolute, relative)
      } else if (child.isFile()) {
        if (child.uid !== expectedUid || (child.mode & 0o022)) {
          throw new Error(`root-owned canary bundle file is invalid: ${relative}`)
        }
        fileCount += 1
        totalBytes += child.size
        if (fileCount > MAX_ARCHIVE_MEMBERS || totalBytes > MAX_TOTAL_MEMBER_BYTES || child.size > MAX_MEMBER_BYTES) {
          throw new Error('root-owned canary bundle exceeds resource limits')
        }
        digest.update(`${relative}\0${sha256(fs.readFileSync(absolute))}\n`)
      } else {
        throw new Error(`root-owned canary bundle contains a non-regular file: ${relative}`)
      }
    }
  }
  visit(bundleRoot)
  return digest.digest('hex')
}

export function validateRootOwnedTree(root, { expectedUid = 0, expectedRootMode = 0o755 } = {}) {
  let fileCount = 0
  let totalBytes = 0
  const visit = (directory, relativeDirectory = '', isRoot = false) => {
    const info = fs.lstatSync(directory)
    const expectedMode = isRoot ? expectedRootMode : 0o755
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== expectedUid || (info.mode & 0o7777) !== expectedMode) {
      throw new Error(`root-owned source directory is invalid: ${directory}`)
    }
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name)
      const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name
      const child = fs.lstatSync(absolute)
      if (child.isSymbolicLink()) throw new Error(`root-owned source tree contains a symlink: ${relative}`)
      if (child.isDirectory()) {
        visit(absolute, relative)
      } else if (child.isFile()) {
        if (child.uid !== expectedUid || (child.mode & 0o022)) {
          throw new Error(`root-owned source file is invalid: ${relative}`)
        }
        fileCount += 1
        totalBytes += child.size
        if (fileCount > MAX_ARCHIVE_MEMBERS || totalBytes > MAX_TOTAL_MEMBER_BYTES || child.size > MAX_MEMBER_BYTES) {
          throw new Error('root-owned source tree exceeds resource limits')
        }
      } else {
        throw new Error(`root-owned source tree contains a non-regular file: ${relative}`)
      }
    }
  }
  visit(root, '', true)
  return true
}

export function computeSourceBundleSha256(sourceRoot, { expectedUid = 0 } = {}) {
  validateRootOwnedTree(sourceRoot, { expectedUid })
  const paths = new Set([
    'scripts/run-firewall-root-canary.sh',
    'scripts/firewall-fwctl.sh',
    'scripts/rollback-firewall.sh',
    'scripts/dscl-group.sh',
    'scripts/firewall-canary.mjs',
    'scripts/firewall-lock-canary.mjs',
    'scripts/firewall-host-canary.mjs',
    'packages/host/package.json',
    'packages/host/helper/build-firewall-tools.sh',
    'packages/host/helper/setgid-chromium.c',
    'packages/host/helper/gidcheck.c',
    'packages/host/helper/sandbox-launch.mjs',
  ])
  const addTree = (relativeRoot, suffix) => {
    const absoluteRoot = path.join(sourceRoot, relativeRoot)
    const visit = (directory, relativeDirectory = '') => {
      for (const name of fs.readdirSync(directory).sort()) {
        const absolute = path.join(directory, name)
        const relative = relativeDirectory ? `${relativeDirectory}/${name}` : name
        const info = fs.lstatSync(absolute)
        if (info.isSymbolicLink()) throw new Error(`root-owned source tree contains a symlink: ${relative}`)
        if (info.isDirectory()) visit(absolute, relative)
        else if (info.isFile() && (suffix === undefined || name.endsWith(suffix))) paths.add(`${relativeRoot}/${relative}`)
      }
    }
    visit(absoluteRoot)
  }
  addTree('packages/host/src', '.js')
  addTree('packages/host/helper/build/SandboxChromiumHelper.app')
  addTree('packages/host/test/firewall-canary-fixtures')
  const digest = createHash('sha256')
  for (const relative of [...paths].sort()) {
    digest.update(`${relative}\0${sha256(fs.readFileSync(path.join(sourceRoot, relative)))}\n`)
  }
  return digest.digest('hex')
}

export function validateAttestation({
  attestation,
  metadata,
  evidence,
  now = Date.now(),
  expectedUid = 0,
  expectedMode = 0o644,
  expectedRunnerSha256,
  expectedInstallerSha256,
  expectedCanaryBundleSha256,
  expectedTargetUser,
}) {
  if (!metadata?.isFile || metadata.isSymbolicLink) {
    throw new Error('root canary attestation must be a regular non-symlink file')
  }
  if (metadata.uid !== expectedUid) {
    throw new Error(`root canary attestation owner is invalid: expected uid ${expectedUid}, found ${metadata.uid}`)
  }
  if (metadata.mode !== expectedMode) {
    throw new Error(`root canary attestation mode is invalid: expected ${expectedMode.toString(8)}, found ${metadata.mode.toString(8)}`)
  }
  if (!attestation || typeof attestation !== 'object' || Array.isArray(attestation) || attestation.schemaVersion !== 1) {
    throw new Error('root canary attestation schemaVersion must be 1')
  }

  const createdMs = typeof attestation.createdAt === 'string' ? Date.parse(attestation.createdAt) : Number.NaN
  if (!Number.isFinite(createdMs)) throw new Error('root canary attestation createdAt is invalid')
  const ageMs = now - createdMs
  if (ageMs > ATTESTATION_MAX_AGE_MS) {
    throw new Error('root canary attestation is expired: maximum age is 24 hours')
  }
  if (ageMs < -MAX_CLOCK_SKEW_MS) {
    throw new Error('root canary attestation createdAt is in the future')
  }

  const nameMatch = /^firewall-root-canary-([A-Za-z0-9_-]+)\.tar\.gz$/u.exec(attestation.tarballName ?? '')
  if (!nameMatch || nameMatch[1] !== attestation.runToken) {
    throw new Error('root canary attestation runToken does not match tarballName')
  }
  if (attestation.runToken !== evidence.runToken || attestation.tarballName !== evidence.tarballName) {
    throw new Error('root canary attestation runToken/tarballName does not match the evidence tarball')
  }
  for (const [field, actual] of [
    ['tarballSha256', evidence.tarballSha256],
    ['summarySha256', evidence.summarySha256],
    ['payloadManifestSha256', evidence.payloadManifestSha256],
  ]) {
    if (attestation[field] !== actual) throw new Error(`root canary attestation ${field} does not match the evidence`)
  }
  if (attestation.rootEvidenceDir !== evidence.summary.rootEvidenceDir) {
    throw new Error('root canary attestation rootEvidenceDir does not match the summary')
  }
  if (!isDeepStrictEqual(attestation.targetUser, evidence.summary.targetUser)) {
    throw new Error('root canary attestation targetUser does not match the summary')
  }
  if (expectedTargetUser !== undefined && !isDeepStrictEqual(attestation.targetUser, expectedTargetUser)) {
    throw new Error('root canary attestation targetUser does not match the current user')
  }
  if (!isDeepStrictEqual(attestation.canaries, evidence.summary.canaries)) {
    throw new Error('root canary attestation canaries do not match the summary')
  }
  for (const [field, expected] of [
    ['runnerSha256', expectedRunnerSha256],
    ['installerSha256', expectedInstallerSha256],
    ['canaryBundleSha256', expectedCanaryBundleSha256],
  ]) {
    if (!SHA256_PATTERN.test(attestation[field] ?? '')) throw new Error(`root canary attestation ${field} is invalid`)
    if (expected !== undefined && attestation[field] !== expected) {
      throw new Error(`root canary attestation ${field} does not match the root-owned trust manifest`)
    }
  }

  if (attestation.candidateTarballName === null && attestation.candidateTarballSha256 === null) {
    throw new Error('root canary attestation candidate binding is missing; production promotion is blocked')
  }
  if (typeof attestation.candidateTarballName !== 'string'
    || !attestation.candidateTarballName
    || path.basename(attestation.candidateTarballName) !== attestation.candidateTarballName
    || /[\0\n\r]/u.test(attestation.candidateTarballName)) {
    throw new Error('root canary attestation candidateTarballName is invalid')
  }
  if (!SHA256_PATTERN.test(attestation.candidateTarballSha256 ?? '')) {
    throw new Error('root canary attestation candidateTarballSha256 is invalid')
  }

  return {
    candidateTarball: attestation.candidateTarballName,
    candidateTarballSha256: attestation.candidateTarballSha256,
    createdAt: attestation.createdAt,
    runToken: attestation.runToken,
    tarballName: attestation.tarballName,
    tarballSha256: attestation.tarballSha256,
    summarySha256: attestation.summarySha256,
    payloadManifestSha256: attestation.payloadManifestSha256,
    rootEvidenceDir: attestation.rootEvidenceDir,
    targetUser: attestation.targetUser,
    canaries: attestation.canaries,
    runnerSha256: attestation.runnerSha256,
    installerSha256: attestation.installerSha256,
    canaryBundleSha256: attestation.canaryBundleSha256,
  }
}

function runFwctl(args) {
  const result = spawnSync('/usr/bin/sudo', ['-n', FWCTL, ...args], {
    encoding: 'utf8',
    timeout: 20_000,
  })
  if (result.status !== 0) {
    throw new Error(`fwctl ${args[0]} failed: ${result.stderr?.trim() || result.status}`)
  }
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`fwctl ${args[0]} returned invalid JSON: ${error.message}`)
  }
}

function verifyProductionSystem() {
  const install = runFwctl(['verify-install'])
  if (install?.valid !== true
    || !['manifest', 'receipt', 'sudoers', 'launchers', 'scriptHashes', 'canaryBundle'].every(key => install?.checks?.[key] === true)) {
    throw new Error('fwctl verify-install does not prove manifest, receipt, sudoers, launcher, script-hash, and canary-bundle integrity')
  }

  const status = runFwctl(['status'])
  if (status?.valid !== true || status?.pfEnabled !== true || status?.anchorReferenced !== true
    || !Array.isArray(status?.rules) || status.rules.length === 0) {
    throw new Error('fwctl status does not prove an enabled, referenced, non-empty firewall')
  }

  const slot = runFwctl(['check-slot', 'ab-00'])
  const requiredChecks = ['group', 'launcher', 'hash', 'rules']
  if (slot?.valid !== true || slot?.slot?.id !== 'ab-00'
    || !requiredChecks.every(key => slot?.checks?.[key] === true)) {
    throw new Error('fwctl check-slot ab-00 is not fully valid')
  }
  return { install, status, slot }
}

function parseArgs(argv) {
  const options = { tarballPath: '', evidenceOnly: false, jsonOnly: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    switch (argv[index]) {
      case '--tarball':
        if (index + 1 >= argv.length || !argv[index + 1] || argv[index + 1].startsWith('--')) {
          usage()
          return { errorCode: 64 }
        }
        options.tarballPath = argv[++index]
        break
      case '--evidence-only':
        options.evidenceOnly = true
        break
      case '--json':
        options.jsonOnly = true
        break
      case '--help':
        options.help = true
        break
      default:
        usage()
        return { errorCode: 64 }
    }
  }
  return options
}

function emitReport(report, { evidenceOnly, jsonOnly }) {
  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  if (evidenceOnly) {
    if (report.evidenceOnlyOk) {
      console.log(`EVIDENCE_ONLY_OK tarball=${report.tarballPath} tarball_sha256=${report.tarballSha256}`)
    } else {
      console.error(`EVIDENCE_ONLY_BLOCKED tarball=${report.tarballPath ?? '(none)'}`)
      for (const error of report.errors) console.error(`- ${error}`)
    }
    return
  }
  if (report.promotionReady) {
    console.log(`PROMOTION_READY tarball=${report.tarballPath}`)
    console.log(`TARBALL_SHA256=${report.tarballSha256}`)
    console.log(`SUMMARY_SHA256=${report.summarySha256}`)
    console.log(`PAYLOAD_MANIFEST_SHA256=${report.payloadManifestSha256}`)
    console.log(`CANDIDATE_TARBALL=${report.candidateTarball}`)
    console.log(`CANDIDATE_TARBALL_SHA256=${report.candidateTarballSha256}`)
  } else {
    console.error(`PROMOTION_BLOCKED tarball=${report.tarballPath ?? '(none)'}`)
    for (const error of report.errors) console.error(`- ${error}`)
  }
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  if (options.errorCode !== undefined) return options.errorCode
  if (options.help) {
    usage()
    return 0
  }

  const report = {
    status: 'FAIL',
    promotionReady: false,
    evidenceOnly: options.evidenceOnly,
    evidenceOnlyOk: false,
    tarballPath: options.tarballPath || null,
    checks: {},
    errors: [],
  }

  try {
    if (!options.tarballPath) throw new Error('--tarball is required; production gate never selects a latest report')
    const evidence = validateEvidence(options.tarballPath)
    report.tarballPath = evidence.tarballPath
    report.tarballSha256 = evidence.tarballSha256
    report.summarySha256 = evidence.summarySha256
    report.payloadManifestSha256 = evidence.payloadManifestSha256
    report.runToken = evidence.runToken
    report.checks.tarball = { ok: true, size: evidence.tarballSize, sha256: evidence.tarballSha256 }
    report.checks.members = { ok: true, count: evidence.memberCount }
    report.checks.summary = {
      ok: true,
      status: evidence.summary.status,
      installExit: evidence.summary.installExit,
      rootEvidenceDir: evidence.summary.rootEvidenceDir,
      tarballPath: evidence.summary.tarballPath,
      payloadManifestSha256: evidence.summary.payloadManifestSha256,
    }
    report.checks.canaries = { ok: true, names: evidence.canaries.map(item => item.name) }
    report.checks.payload = { ok: true, files: evidence.payload.files.length, sha256: evidence.payloadManifestSha256 }

    if (options.evidenceOnly) {
      report.status = 'PASS'
      report.evidenceOnlyOk = true
    } else {
      const { attestation, metadata } = readRootAttestation()
      const { manifest: scriptHashes, metadata: scriptHashesMetadata } = readRootScriptHashes()
      const validatedScriptHashes = validateScriptHashes({ manifest: scriptHashes, metadata: scriptHashesMetadata })
      validateRootOwnedTree(validatedScriptHashes.sourceRoot)
      const computedSourceBundleSha256 = computeSourceBundleSha256(validatedScriptHashes.sourceRoot)
      if (computedSourceBundleSha256 !== validatedScriptHashes.sourceBundleSha256) {
        throw new Error('root-owned source bundle hash does not match script-hashes.json')
      }
      const computedCanaryBundleSha256 = computeCanaryBundleSha256(validatedScriptHashes.canaryBundleRoot)
      if (computedCanaryBundleSha256 !== validatedScriptHashes.canaryBundleSha256) {
        throw new Error('root-owned canary bundle hash does not match script-hashes.json')
      }
      const currentUser = os.userInfo()
      const validated = validateAttestation({
        attestation,
        metadata,
        evidence,
        expectedRunnerSha256: validatedScriptHashes.runnerSha256,
        expectedInstallerSha256: validatedScriptHashes.installerSha256,
        expectedCanaryBundleSha256: validatedScriptHashes.canaryBundleSha256,
        expectedTargetUser: {
          name: currentUser.username,
          uid: currentUser.uid,
          gid: currentUser.gid,
        },
      })
      report.canaryBundleSha256 = validated.canaryBundleSha256
      report.scriptHashesPath = SCRIPT_HASHES_PATH
      report.checks.scriptHashes = {
        ok: true,
        path: SCRIPT_HASHES_PATH,
        sourceRoot: validatedScriptHashes.sourceRoot,
        runnerSha256: validatedScriptHashes.runnerSha256,
        installerSha256: validatedScriptHashes.installerSha256,
        sourceBundleSha256: validatedScriptHashes.sourceBundleSha256,
        canaryBundleSha256: validatedScriptHashes.canaryBundleSha256,
      }
      report.candidateTarball = validated.candidateTarball
      report.candidateTarballSha256 = validated.candidateTarballSha256
      report.rootAttestationPath = ATTESTATION_PATH
      report.checks.attestation = {
        ok: true,
        path: ATTESTATION_PATH,
        createdAt: validated.createdAt,
        runToken: validated.runToken,
        candidateTarball: validated.candidateTarball,
        candidateTarballSha256: validated.candidateTarballSha256,
      }
      const system = verifyProductionSystem()
      report.checks.system = {
        ok: true,
        verifyInstall: true,
        pfEnabled: true,
        anchorReferenced: true,
        slot: 'ab-00',
        install: system.install,
      }
      report.status = 'PASS'
      report.promotionReady = true
    }
  } catch (error) {
    report.errors.push(error instanceof Error ? error.message : String(error))
  }

  emitReport(report, { evidenceOnly: options.evidenceOnly, jsonOnly: options.jsonOnly })
  if (options.evidenceOnly) return report.evidenceOnlyOk ? 0 : 1
  return report.promotionReady ? 0 : 1
}

function isMainModule() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  process.exitCode = main()
}
