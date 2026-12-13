import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const gate = path.join(root, 'scripts', 'firewall-promotion-gate.mjs')
const gateSource = fs.readFileSync(gate, 'utf8')

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-promotion-gate-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}
function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}
function makeEvidence(t, options = {}) {
  const dir = tempDir(t)
  const payloadDir = path.join(dir, 'payload')
  fs.mkdirSync(payloadDir)
  const canaryDefs = [
    ['network-and-host-crash', 'network-and-host-crash.json'],
    ['multi-host-lock', 'multi-host-lock.json'],
    ['host-end-to-end', 'host-end-to-end.json'],
  ]
  const files = {
    'install.stdout.log': 'installed\n',
    'install.stderr.log': '',
  }
  for (const [name, stdout] of canaryDefs) {
    files[stdout] = `${JSON.stringify({ status: options.canaryStatus ?? 'PASS', errors: [] })}\n`
    files[`${name}.stderr.log`] = ''
    files[`${name}.supervisor.json`] = `${JSON.stringify({ timedOut: options.supervisorTimedOut ?? false, exitCode: options.supervisorExit ?? 0, spawnError: options.spawnError ?? null })}\n`
  }
  if (options.aliasCanary) files['alias.json'] = `${JSON.stringify({ status: 'PASS', errors: [] })}\n`
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(payloadDir, name), content)
  const payloadFiles = options.emptyPayload ? [] : Object.entries(files).map(([name, content]) => ({
    path: name,
    sha256: sha256(Buffer.from(content)),
    size: Buffer.byteLength(content),
    mode: '0o600',
  }))
  const rootEvidenceDir = '/var/backups/dsh-agent-browser/root-canary-fixture'
  const payload = { schemaVersion: 1, rootEvidenceDir, summaryExcludedToAvoidSelfHash: true, files: payloadFiles }
  fs.writeFileSync(path.join(payloadDir, 'root-canary-evidence.json'), `${JSON.stringify(payload, null, 2)}\n`)
  const payloadSha = sha256(fs.readFileSync(path.join(payloadDir, 'root-canary-evidence.json')))
  const tarballName = 'firewall-root-canary-test123.tar.gz'
  const canaries = canaryDefs.map(([name, stdout]) => ({
    name,
    status: 'PASS',
    exitCode: 0,
    supervisorExit: options.supervisorSummaryExit ?? 0,
    timedOut: false,
    stdout,
    stderr: `${name}.stderr.log`,
    supervisorResult: `${name}.supervisor.json`,
  }))
  if (options.aliasCanary) canaries[0].stdout = 'alias.json'
  if (options.missingCanary) canaries.pop()
  const summary = {
    schemaVersion: 1,
    status: options.status ?? 'PASS',
    createdAt: '2026-12-09T00:00:00.000Z',
    installExit: options.installExit ?? 0,
    canariesOnly: options.canariesOnly ?? false,
    targetUser: { name: 'mac', uid: 501, gid: 20 },
    rootEvidenceDir,
    tarballPath: path.join(dir, options.wrongTarballName ?? tarballName),
    payloadManifestSha256: payloadSha,
    canaries,
  }
  fs.writeFileSync(path.join(payloadDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  if (options.tamper) fs.appendFileSync(path.join(payloadDir, 'install.stdout.log'), 'tampered\n')
  if (options.symlinkMember) fs.symlinkSync('/etc/passwd', path.join(payloadDir, 'evil'))
  if (options.extraArchiveFile) fs.writeFileSync(path.join(payloadDir, 'outside-manifest.txt'), 'must be rejected\n')
  if (options.dangerousMemberName) fs.writeFileSync(path.join(payloadDir, options.dangerousMemberName), 'must be rejected\n')
  const tarball = path.join(dir, tarballName)
  const tar = spawnSync('/usr/bin/tar', ['-czf', tarball, '-C', payloadDir, '.'], {
    encoding: 'utf8',
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
  assert.equal(tar.status, 0, tar.stderr)
  return { dir, tarball, summary, payload }
}
function runGate(tarball, extra = []) {
  return spawnSync(process.execPath, [gate, '--evidence-only', '--tarball', tarball, '--json', ...extra], { encoding: 'utf8' })
}
function makeFixtureGate(t, attestationPath) {
  const dir = tempDir(t)
  const fixture = path.join(dir, 'firewall-promotion-gate.mjs')
  const source = gateSource.replace(
    "'/usr/local/libexec/dsh-agent-browser/root-canary-attestation.json'",
    JSON.stringify(attestationPath),
  )
  assert.notEqual(source, gateSource, 'fixture gate must replace the fixed attestation path')
  fs.writeFileSync(fixture, source)
  return fixture
}
function attestationFixture() {
  const createdAt = '2026-12-09T00:00:00.000Z'
  const summary = {
    rootEvidenceDir: '/var/backups/dsh-agent-browser/root-canary-test123',
    targetUser: { name: 'mac', uid: 501, gid: 20 },
    canaries: [{ name: 'network-and-host-crash', status: 'PASS', stdout: 'network-and-host-crash.json' }],
  }
  const evidence = {
    tarballName: 'firewall-root-canary-test123.tar.gz',
    tarballSha256: 'a'.repeat(64),
    summarySha256: 'b'.repeat(64),
    payloadManifestSha256: 'c'.repeat(64),
    runToken: 'test123',
    summary,
  }
  const attestation = {
    schemaVersion: 1,
    createdAt,
    runToken: evidence.runToken,
    tarballName: evidence.tarballName,
    tarballSha256: evidence.tarballSha256,
    summarySha256: evidence.summarySha256,
    payloadManifestSha256: evidence.payloadManifestSha256,
    rootEvidenceDir: summary.rootEvidenceDir,
    targetUser: summary.targetUser,
    canaries: summary.canaries,
    runnerSha256: 'd'.repeat(64),
    installerSha256: 'e'.repeat(64),
    canaryBundleSha256: '1'.repeat(64),
    candidateTarballName: 'dsh-agent-browser-0.2.8.tgz',
    candidateTarballSha256: 'f'.repeat(64),
  }
  const metadata = { uid: 0, mode: 0o644, isFile: true, isSymbolicLink: false }
  return { attestation, metadata, evidence, createdAt }
}

test('promotion gate evidence-only accepts a complete PASS bundle without production approval', t => {
  const evidence = makeEvidence(t)
  const result = runGate(evidence.tarball)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.status, 'PASS')
  assert.equal(report.promotionReady, false)
  assert.equal(report.evidenceOnly, true)
  assert.equal(report.evidenceOnlyOk, true)
  assert.equal(report.checks.summary.status, 'PASS')
  assert.equal(report.checks.payload.files, 11)
  assert.equal(report.checks.canaries.names.length, 3)
  assert.doesNotMatch(result.stdout, /PROMOTION_READY/)
})

test('evidence-only prints only EVIDENCE_ONLY_OK and never a production token', t => {
  const evidence = makeEvidence(t)
  const result = spawnSync(process.execPath, [gate, '--evidence-only', '--tarball', evidence.tarball], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /^EVIDENCE_ONLY_OK /m)
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /PROMOTION_READY/)
})

test('promotion gate rejects tampered payload bytes', t => {
  const evidence = makeEvidence(t, { tamper: true })
  const result = runGate(evidence.tarball)
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.promotionReady, false)
  assert.match(report.errors.join('\n'), /payload hash mismatch/i)
})

test('promotion gate rejects failed install or canary summaries', t => {
  for (const options of [{ status: 'FAIL' }, { installExit: 1 }, { missingCanary: true }]) {
    const evidence = makeEvidence(t, options)
    const result = runGate(evidence.tarball)
    assert.equal(result.status, 1, JSON.stringify(options))
    assert.equal(JSON.parse(result.stdout).promotionReady, false)
  }
})

test('promotion gate rejects canaries-only, empty payloads, failed stdout, and timed-out supervisors', t => {
  for (const options of [
    { canariesOnly: true },
    { emptyPayload: true },
    { canaryStatus: 'FAIL' },
    { supervisorTimedOut: true },
    { supervisorExit: 1 },
    { supervisorSummaryExit: 1 },
    { spawnError: 'spawn failed' },
    { symlinkMember: true },
  ]) {
    const evidence = makeEvidence(t, options)
    const result = runGate(evidence.tarball)
    assert.equal(result.status, 1, JSON.stringify(options))
    assert.equal(JSON.parse(result.stdout).promotionReady, false)
  }
})

test('promotion gate rejects alias canary paths even when the alias is manifested', t => {
  const evidence = makeEvidence(t, { aliasCanary: true })
  const result = runGate(evidence.tarball)
  assert.equal(result.status, 1)
  assert.match(JSON.parse(result.stdout).errors.join('\n'), /canonical|stdout.*network-and-host-crash\.json/i)
})

test('promotion gate rejects archive files outside the payload manifest', t => {
  const evidence = makeEvidence(t, { extraArchiveFile: true })
  const result = runGate(evidence.tarball)
  assert.equal(result.status, 1)
  assert.match(JSON.parse(result.stdout).errors.join('\n'), /outside.*payload|payload manifest.*outside|unlisted/i)
})

test('promotion gate rejects option-like and glob archive member names before extraction', t => {
  for (const name of ['--use-compress-program=helper', 'foo*']) {
    const evidence = makeEvidence(t, { dangerousMemberName: name })
    const result = runGate(evidence.tarball)
    assert.equal(result.status, 1)
    assert.match(JSON.parse(result.stdout).errors.join('\n'), /unsafe tarball member/i)
  }
})

test('promotion gate rejects tarball name mismatch and requires an explicit tarball', t => {
  const evidence = makeEvidence(t, { wrongTarballName: 'firewall-root-canary-other.tar.gz' })
  const mismatch = runGate(evidence.tarball)
  assert.equal(mismatch.status, 1)
  assert.match(JSON.parse(mismatch.stdout).errors.join('\n'), /tarballPath does not match/i)

  const missing = spawnSync(process.execPath, [gate, '--evidence-only', '--json'], { encoding: 'utf8' })
  assert.equal(missing.status, 1)
  assert.match(JSON.parse(missing.stdout).errors.join('\n'), /--tarball is required/i)
  assert.doesNotMatch(gateSource, /latestTarball|mtimeMs|st_mtime_ns/)
})

test('production gate rejects a forged self-consistent tarball when attestation is absent', t => {
  const evidence = makeEvidence(t)
  const attestationPath = path.join(evidence.dir, 'missing-attestation.json')
  const fixtureGate = makeFixtureGate(t, attestationPath)
  const result = spawnSync(process.execPath, [fixtureGate, '--tarball', evidence.tarball, '--json'], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  const report = JSON.parse(result.stdout)
  assert.equal(report.promotionReady, false)
  assert.match(report.errors.join('\n'), /attestation.*(missing|cannot|read)|root canary attestation/i)
})

test('attestation validator accepts a fresh root-owned exact binding', async t => {
  const { validateAttestation } = await import(pathToFileURLForTest(gate))
  const fixture = attestationFixture()
  const validated = validateAttestation({
    ...fixture,
    now: Date.parse(fixture.createdAt) + 60_000,
    expectedRunnerSha256: fixture.attestation.runnerSha256,
    expectedInstallerSha256: fixture.attestation.installerSha256,
    expectedCanaryBundleSha256: fixture.attestation.canaryBundleSha256,
    expectedTargetUser: fixture.attestation.targetUser,
  })
  assert.equal(validated.candidateTarball, fixture.attestation.candidateTarballName)
  assert.equal(validated.candidateTarballSha256, fixture.attestation.candidateTarballSha256)
})

test('attestation validator rejects wrong hashes, owner, mode, expiry, token, and missing candidate', async t => {
  const { validateAttestation } = await import(pathToFileURLForTest(gate))
  const base = attestationFixture()
  const now = Date.parse(base.createdAt) + 60_000
  const cases = [
    [{ attestation: { ...base.attestation, tarballSha256: '0'.repeat(64) } }, /tarballSha256|tarball.*hash/i],
    [{ attestation: { ...base.attestation, summarySha256: '0'.repeat(64) } }, /summarySha256|summary.*hash/i],
    [{ attestation: { ...base.attestation, payloadManifestSha256: '0'.repeat(64) } }, /payloadManifestSha256|payload.*hash/i],
    [{ attestation: { ...base.attestation, canaryBundleSha256: '0'.repeat(64) } }, /canaryBundleSha256|canary.*bundle/i],
    [{ expectedTargetUser: { name: 'other-user', uid: 502, gid: 20 } }, /targetUser|current user/i],
    [{ metadata: { ...base.metadata, uid: 501 } }, /owner|uid/i],
    [{ metadata: { ...base.metadata, mode: 0o600 } }, /mode|0644/i],
    [{ now: Date.parse(base.createdAt) + 24 * 60 * 60 * 1000 + 1_000 }, /fresh|expired|24/i],
    [{ attestation: { ...base.attestation, runToken: 'other' } }, /runToken|tarballName/i],
    [{ attestation: { ...base.attestation, candidateTarballName: null, candidateTarballSha256: null } }, /candidate/i],
  ]
  for (const [override, pattern] of cases) {
    assert.throws(
      () => validateAttestation({
        attestation: base.attestation,
        metadata: base.metadata,
        evidence: base.evidence,
        now,
        expectedRunnerSha256: base.attestation.runnerSha256,
        expectedInstallerSha256: base.attestation.installerSha256,
        expectedCanaryBundleSha256: base.attestation.canaryBundleSha256,
        expectedTargetUser: base.attestation.targetUser,
        ...override,
      }),
      pattern,
    )
  }
})

test('root script-hashes manifest and canary bundle hash are independently verified', async t => {
  const { computeCanaryBundleSha256, validateRootOwnedTree, validateScriptHashes } = await import(pathToFileURLForTest(gate))
  const dir = tempDir(t)
  const bundleRoot = path.join(dir, 'root-canary-staging')
  fs.mkdirSync(path.join(bundleRoot, 'scripts'), { recursive: true, mode: 0o755 })
  fs.writeFileSync(path.join(bundleRoot, 'scripts', 'firewall-canary.mjs'), 'export const ok = true\n', { mode: 0o644 })
  const manifest = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    sourceRoot: '/usr/local/libexec/dsh-agent-browser/root-canary-source',
    runnerPath: '/usr/local/libexec/dsh-agent-browser/root-canary-runner.sh',
    runnerSha256: 'd'.repeat(64),
    installerPath: '/usr/local/libexec/dsh-agent-browser/install-firewall.sh',
    installerSha256: 'e'.repeat(64),
    sourceBundleSha256: '2'.repeat(64),
    canaryBundleRoot: '/usr/local/libexec/dsh-agent-browser/root-canary-staging',
    canaryBundleSha256: '0'.repeat(64),
  }
  const metadata = { uid: process.getuid(), mode: 0o644, isFile: true, isSymbolicLink: false }
  assert.equal(validateScriptHashes({ manifest, metadata, expectedUid: process.getuid() }), manifest)
  assert.equal(validateRootOwnedTree(bundleRoot, { expectedUid: process.getuid() }), true)
  assert.throws(() => validateScriptHashes({ manifest, metadata: { ...metadata, uid: process.getuid() + 1 }, expectedUid: process.getuid() }), /owner|uid/i)
  const bundleHash = computeCanaryBundleSha256(bundleRoot, { expectedUid: process.getuid() })
  assert.match(bundleHash, /^[0-9a-f]{64}$/)
  manifest.canaryBundleSha256 = bundleHash
  assert.equal(validateScriptHashes({ manifest, metadata, expectedUid: process.getuid() }).canaryBundleSha256, bundleHash)
  fs.symlinkSync('/etc/passwd', path.join(bundleRoot, 'scripts', 'evil'))
  assert.throws(() => computeCanaryBundleSha256(bundleRoot, { expectedUid: process.getuid() }), /symlink/i)
})

test('production gate source requires root attestation and sudo fwctl verify-install', () => {
  assert.match(gateSource, /root-canary-attestation\.json/)
  assert.match(gateSource, /script-hashes\.json/)
  assert.match(gateSource, /canaryBundleSha256/)
  assert.doesNotMatch(gateSource, /scriptSha256\(|latestTarball|mtimeMs|st_mtime_ns/)
  assert.match(gateSource, /spawnSync\('\/usr\/bin\/sudo', \['-n', FWCTL, \.\.\.args\]/)
  assert.match(gateSource, /runFwctl\(\['verify-install'\]\)/)
  assert.match(gateSource, /ATTESTATION_MAX_AGE_MS|24 \* 60 \* 60/)
  assert.match(gateSource, /candidateTarballSha256/)
})

function pathToFileURLForTest(filePath) {
  return pathToFileURL(filePath)
}
