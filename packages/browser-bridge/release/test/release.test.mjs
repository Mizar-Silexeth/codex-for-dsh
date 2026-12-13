import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import {
  PRODUCTION_CLIENT_PATH,
  RELEASE_DIR,
  WORK_DIR,
  ReleaseError,
  buildReleasePlan,
  extensionIdFromDer,
  extensionIdFromSha256Digest,
  inspectNotaryCredentials,
  installerPathReport,
  parseFindIdentityOutput,
  publicKeyPemToDer,
  selectDeveloperIdIdentity,
  sha256Buffer,
  sourceVersionReport,
  validateIdentityConfig,
} from '../lib.mjs'
import { verifyReleaseDir } from '../pipeline.mjs'
import { renderManifest } from '../../installer/lib.mjs'

test('Chromium extension ID maps SHA-256 nibbles to a-p', () => {
  const digest = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex')
  assert.equal(extensionIdFromSha256Digest(digest), 'aaabacadaeafagahaiajakalamanaoap')
  assert.throws(() => extensionIdFromDer(Buffer.alloc(0)), { code: 'INVALID_PUBLIC_KEY' })
})

test('extension identity validation derives ID and hashes from the public key', () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const der = publicKeyPemToDer(pem)
  const identity = validateIdentityConfig({
    schemaVersion: 1,
    algorithm: 'RSA-2048',
    publicKeyPem: pem,
    publicKeyDerBase64: der.toString('base64'),
    publicKeySha256: sha256Buffer(der),
    extensionId: extensionIdFromDer(der),
    keychain: { service: 'dev.dsh.browserbridge.extension-key', account: 'release-identity' },
    createdAt: new Date().toISOString(),
  })
  assert.equal(identity.extensionId, extensionIdFromDer(der))
  assert.equal(identity.publicKeyDerBase64, der.toString('base64'))
})

test('extension identity validation rejects a mismatched extension ID', () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const der = publicKeyPemToDer(pem)
  assert.throws(() => validateIdentityConfig({
    schemaVersion: 1,
    algorithm: 'RSA-2048',
    publicKeyPem: pem,
    publicKeyDerBase64: der.toString('base64'),
    publicKeySha256: sha256Buffer(der),
    extensionId: 'a'.repeat(32),
    keychain: { service: 'dev.dsh.browserbridge.extension-key', account: 'release-identity' },
    createdAt: new Date().toISOString(),
  }), { code: 'INVALID_EXTENSION_IDENTITY' })
})

test('Developer ID parser separates local and Developer ID identities', () => {
  const parsed = parseFindIdentityOutput([
    '  1) 38269F5D3BA3FDFC976A66C3EF6050772E1E3D1E "Adobe Local Code Signing"',
    '  2) A8E804535E10A9D93C84677D6F943BFCAB1E079C "MuMu Local Signer"',
    '  3) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example (TEAM123456)"',
  ].join('\n'))
  assert.equal(parsed.length, 3)
  assert.equal(parsed[2].developerId, true)
  assert.equal(parsed[2].teamId, 'TEAM123456')
  assert.deepEqual(selectDeveloperIdIdentity(parsed).identity, parsed[2])
  assert.equal(selectDeveloperIdIdentity(parsed, { teamId: 'OTHER12345' }).code, 'DEVELOPER_ID_IDENTITY_NOT_FOUND')
})

test('release plan signs the native messaging client path, not the daemon path', () => {
  const plan = buildReleasePlan({
    version: '0.1.0',
    extensionId: 'a'.repeat(32),
    toolchain: { cargo: '/usr/local/bin/cargo' },
  })
  assert.equal(plan.length, 12)
  assert.match(plan[9].detail, /dsh-browser-native-client/)
  assert.match(plan[9].detail, /chrome-extension:\/\/a{32}\//)
})

test('installer default path points to the Chromium-launched native client', async () => {
  const report = await installerPathReport()
  assert.equal(report.nativeClient, true)
  assert.equal(report.defaultHostPath, PRODUCTION_CLIENT_PATH)
  const template = await fs.readFile(new URL('../../installer/manifest.template.json', import.meta.url), 'utf8')
  const rendered = renderManifest(template, 'a'.repeat(32))
  assert.equal(rendered.manifest.path, PRODUCTION_CLIENT_PATH)
})

test('source versions are aligned before release', async () => {
  const report = await sourceVersionReport()
  assert.equal(report.aligned, true)
})

test('missing notarization credentials are an explicit blocker', async () => {
  const report = await inspectNotaryCredentials({}, {}, { probe: false })
  assert.equal(report.available, false)
  assert.equal(report.code, 'NOTARY_CREDENTIALS_MISSING')
})

test('release verification fails closed when the audit manifest is missing', async t => {
  await fs.mkdir(WORK_DIR, { recursive: true, mode: 0o700 })
  const temporary = await fs.mkdtemp(path.join(WORK_DIR, `test-verify-${process.pid}-`))
  t.after(async () => {
    await fs.rm(temporary, { recursive: true, force: true })
  })
  await assert.rejects(() => verifyReleaseDir(temporary), { code: 'RELEASE_AUDIT_MISSING' })
  assert.ok(path.resolve(temporary).startsWith(`${path.resolve(RELEASE_DIR)}${path.sep}`))
})

test('release errors carry stable machine-readable codes', () => {
  const error = new ReleaseError('EXAMPLE', 'example')
  assert.equal(error.code, 'EXAMPLE')
  assert.equal(error.name, 'ReleaseError')
})
