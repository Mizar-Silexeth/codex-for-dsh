import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import {
  INTERNAL_CDP_ALLOWLIST,
  RAW_CDP_ENABLED,
  assertInternalCdpMethod,
  assertRawCdpDenied,
  isSensitiveCdpMethod,
} from '../src/cdp-policy.js'
import { HeartbeatTracker, nextBackoff } from '../src/heartbeat.js'
import { base64ToBytes, base64UrlEncode, bytesToBase64, randomToken, stableStringify } from '../src/util.js'
import { DEFAULT_DENIED_METHODS } from '../src/constants.js'

test('raw CDP is disabled and always denied', () => {
  assert.equal(RAW_CDP_ENABLED, false)
  assert.throws(() => assertRawCdpDenied('Runtime.evaluate'), error => error.code === 'CDP_DENIED')
  assert.throws(() => assertRawCdpDenied('Page.captureScreenshot'), error => error.code === 'CDP_DENIED')
})

test('internal CDP allowlist excludes arbitrary JavaScript and data exfiltration', () => {
  assert.equal(INTERNAL_CDP_ALLOWLIST.has('Input.insertText'), true)
  assert.equal(INTERNAL_CDP_ALLOWLIST.has('Page.captureScreenshot'), true)
  assert.equal(INTERNAL_CDP_ALLOWLIST.has('Runtime.evaluate'), false)
  assert.equal(INTERNAL_CDP_ALLOWLIST.has('Network.getResponseBody'), false)
  assert.equal(INTERNAL_CDP_ALLOWLIST.has('DOM.setFileInputFiles'), false)
  assert.throws(() => assertInternalCdpMethod('Runtime.evaluate'), error => error.code === 'CDP_METHOD_DENIED')
  assert.equal(isSensitiveCdpMethod('Network.getResponseBody'), true)
})

test('P1 default deny list covers full enumeration, raw CDP, upload, download, and arbitrary JS', () => {
  for (const method of ['cdp.send', 'tabs.listAll', 'tabs.upload', 'tabs.download', 'content.evaluate']) {
    assert.equal(DEFAULT_DENIED_METHODS.includes(method), true)
  }
})

test('heartbeat tracker times out only after a pending ping exceeds timeout', () => {
  let now = 1_000
  const tracker = new HeartbeatTracker({ intervalMs: 2_000, timeoutMs: 6_000, now: () => now })
  tracker.reset(now)
  now += 2_000
  assert.equal(tracker.shouldPing(now), true)
  tracker.markPing(now)
  now += 5_999
  assert.equal(tracker.hasTimedOut(now), false)
  now += 1
  assert.equal(tracker.hasTimedOut(now), true)
  tracker.markPong(now)
  assert.equal(tracker.hasTimedOut(now), false)
})

test('reconnect backoff is bounded and jittered', () => {
  assert.equal(nextBackoff(0, () => 0.5), 500)
  assert.equal(nextBackoff(1, () => 0.5), 1_000)
  assert.equal(nextBackoff(20, () => 0.5), 30_000)
  assert.ok(nextBackoff(3, () => 0) >= 3_200)
  assert.ok(nextBackoff(3, () => 1) <= 4_800)
})

test('stable stringify sorts object keys by code unit and preserves arrays', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}')
  assert.equal(stableStringify([{ b: 1, a: 2 }, 3]), '[{"a":2,"b":1},3]')
})

test('base64 helpers round-trip binary data', () => {
  const bytes = new Uint8Array([0, 1, 2, 127, 128, 255])
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes)
  assert.equal(base64UrlEncode(bytes), 'AAECf4D_')
  assert.equal(randomToken(32).length, 43)
})

test('manifest has no static content scripts or broad default permissions', async () => {
  const manifest = JSON.parse(await readFile(new URL('../manifest.json', import.meta.url), 'utf8'))
  assert.equal(manifest.manifest_version, 3)
  assert.deepEqual(manifest.content_scripts, [])
  assert.deepEqual(manifest.web_accessible_resources, [])
  for (const permission of ['tabs', 'cookies', 'history', 'bookmarks', 'downloads', 'tabGroups', 'management', 'webNavigation']) {
    assert.equal(manifest.permissions.includes(permission), false)
  }
  assert.equal(manifest.permissions.includes('debugger'), true)
  assert.equal(manifest.permissions.includes('nativeMessaging'), true)
  assert.equal(manifest.permissions.includes('scripting'), true)
})

test('vendored browser contracts are byte-identical to the contracts build', async () => {
  const source = new URL('../../contracts/dist/', import.meta.url)
  const vendor = new URL('../src/vendor/contracts/', import.meta.url)
  const files = (await readdir(source)).filter(file => file.endsWith('.js')).sort()
  for (const file of files) {
    const [expected, actual] = await Promise.all([
      readFile(new URL(file, source), 'utf8'),
      readFile(new URL(file, vendor), 'utf8'),
    ])
    assert.equal(actual, expected, `stale vendored contract: ${file}`)
  }
})

test('source does not reuse sample extension ids or native host names', async () => {
  const paths = [
    new URL('../manifest.json', import.meta.url),
    new URL('../src/background/service-worker.js', import.meta.url),
    new URL('../src/native-client.js', import.meta.url),
    new URL('../src/constants.js', import.meta.url),
  ]
  const forbidden = ['com.openai.codexextension', 'hehggadaopoacecdllhhajmbjkdcmajg', 'ChatGPT for Chrome', 'codex-browser-use']
  for (const path of paths) {
    const text = await readFile(path, 'utf8')
    for (const value of forbidden) assert.equal(text.includes(value), false)
  }
})
