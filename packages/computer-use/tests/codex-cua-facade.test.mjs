import test from 'node:test'
import assert from 'node:assert/strict'
import { diffAxText } from '../ax-diff.js'
import { connectCodexCua } from '../codex-cua-facade.js'

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWNgZGIGAAAOAAeCcsnOAAAAAElFTkSuQmCC'
const bounds = { x: 0, y: 0, width: 320, height: 200 }
const windows = [{ windowId: 7, appName: 'Fixture', title: 'Document', bounds, isOnScreen: true, onCurrentSpace: true }]

function scriptedBinding({ failScreenshot = false, failWindow = false } = {}) {
  const calls = []
  let generation = 0
  let value = ''
  const binding = async operation => {
    calls.push(operation)
    switch (operation.method) {
      case 'getCapabilities':
        return { platform: 'macos', methods: ['getApp', 'getState', 'screenshot', 'listApps', 'findApps'] }
      case 'getApp':
        if (operation.params.selector !== 'Fixture') throw Object.assign(new Error('Select the running Fixture application'), { code: 'APP_NOT_FOUND' })
        return { appHandle: 'fixture-app', name: 'Fixture', bundleId: 'test.fixture', pid: 9, running: true }
      case 'getState':
        if (failWindow || operation.params.windowId !== 7) throw Object.assign(new Error('Window is closed or belongs to another application'), { code: 'WINDOW_UNAVAILABLE' })
        generation++
        return {
          appHandle: 'fixture-app', windowId: 7, focusedWindowId: 7, snapshotId: `snapshot-${generation}`,
          tree: `AX scope=window\n- [0] AXButton "Increment"\n- [1] AXTextField value=${JSON.stringify(value)}`,
          windows, truncated: false,
        }
      case 'screenshot':
        if (failScreenshot) throw Object.assign(new Error('Capture failed'), { code: 'SCREENSHOT_IMAGE_FAILED' })
        return { mimeType: 'image/png', data: PNG, pixelWidth: 1, pixelHeight: 1, windowId: 7, bounds, coordinateSpace: 'screenshot-pixels' }
      case 'listApps':
        return [{ pid: 9, name: 'Fixture', bundleId: 'test.fixture' }]
      case 'findApps':
        return [{ id: 'test.fixture', displayName: 'Fixture', path: '/Applications/Fixture.app', isRunning: true, pid: 9 }]
      default:
        throw new Error(`Unexpected method ${operation.method}`)
    }
  }
  return { binding, calls, setValue(next) { value = next }, get generation() { return generation } }
}

const fixedNow = (() => {
  let tick = 0
  return () => new Date(Date.UTC(2026, 11, 1, 0, 0, tick++))
})()

test('getAppState returns AX state and screenshot through the supplied DSH binding', async () => {
  const fixture = scriptedBinding()
  const cua = connectCodexCua(() => fixture.binding, { now: fixedNow })
  const result = await cua.getAppState('Fixture', { windowId: 7, includeScreenshotBytes: true })

  assert.deepEqual(fixture.calls.map(call => call.method), ['getCapabilities', 'getApp', 'getState', 'screenshot'])
  assert.deepEqual(fixture.calls[2], { method: 'getState', params: { appHandle: 'fixture-app', windowId: 7 } })
  assert.deepEqual(fixture.calls[3], { method: 'screenshot', params: { appHandle: 'fixture-app', windowId: 7 } })
  assert.match(result.state.tree, /AXTextField/)
  assert.equal(result.screenshot.mimeType, 'image/png')
  assert.equal(result.screenshot.encodedBytes, Buffer.byteLength(PNG, 'base64'))
  assert.ok(result.screenshot.bytes instanceof Uint8Array)
  assert.equal(result.revision.revision, 1)
  assert.equal(result.revision.changed, true)
  assert.equal(result.revision.diff.kind, 'baseline')
  assert.equal(result.usage.local.frequency, 1)
  assert.equal(result.usage.system.status, 'UNVER')
})

test('unchanged AX content keeps the semantic revision while native snapshotId advances', async () => {
  const fixture = scriptedBinding()
  const cua = connectCodexCua(() => fixture.binding, { now: fixedNow })
  const first = await cua.getAppState('Fixture', { windowId: 7, screenshot: false })
  const second = await cua.getAppState('Fixture', { windowId: 7, screenshot: false })

  assert.equal(first.revision.revision, 1)
  assert.equal(second.revision.revision, 1)
  assert.equal(second.revision.changed, false)
  assert.notEqual(first.state.snapshotId, second.state.snapshotId)
  assert.equal(second.revision.nativeSnapshotId, second.state.snapshotId)
  assert.deepEqual(second.revision.diff.added, [])
  assert.deepEqual(second.revision.diff.removed, [])
  assert.deepEqual(second.revision.diff.changed, [])
  assert.ok(second.revision.diff.unchanged >= 3)
})

test('changed AX content increments revision and reports a bounded line diff', async () => {
  const fixture = scriptedBinding()
  const cua = connectCodexCua(() => fixture.binding, { now: fixedNow })
  await cua.getAppState('Fixture', { windowId: 7, screenshot: false })
  fixture.setValue('hello')
  const changed = await cua.getAppState('Fixture', { windowId: 7, screenshot: false })

  assert.equal(changed.revision.revision, 2)
  assert.equal(changed.revision.changed, true)
  assert.equal(changed.revision.diff.kind, 'delta')
  assert.ok(changed.revision.diff.changed.some(change => change.before.includes('value=""') && change.after.includes('value="hello"')))
  assert.equal(changed.usage.local.frequency, 2)
})

test('screenshot failure propagates and does not publish a partial snapshot or usage record', async () => {
  const fixture = scriptedBinding({ failScreenshot: true })
  const cua = connectCodexCua(() => fixture.binding, { now: fixedNow })
  await assert.rejects(cua.getAppState('Fixture', { windowId: 7 }), /Capture failed/)
  assert.deepEqual(cua.getAppUsage('Fixture').local, null)

  fixture.calls.length = 0
  await assert.rejects(cua.getAppState('Fixture', { windowId: 7, screenshot: false, maxElements: 0 }), /positive integer/)
  assert.deepEqual(fixture.calls, [], 'invalid options must fail before native dispatch')
})

test('invalid window is a negative sample and never falls through to screenshot', async () => {
  const fixture = scriptedBinding({ failWindow: true })
  const cua = connectCodexCua(() => fixture.binding, { now: fixedNow })
  await assert.rejects(cua.getAppState('Fixture', { windowId: 999 }), /Window is closed/)
  assert.equal(fixture.calls.some(call => call.method === 'screenshot'), false)
  assert.deepEqual(cua.getAppUsage('Fixture').local, null)
})

test('each operation resolves the current tool binding instead of capturing a stale execution', async () => {
  const first = scriptedBinding()
  const second = scriptedBinding()
  let current = first.binding
  const cua = connectCodexCua(() => current, { now: fixedNow })
  await cua.getAppState('Fixture', { windowId: 7, screenshot: false })
  current = second.binding
  await cua.listApps()
  assert.equal(first.calls.filter(call => call.method === 'listApps').length, 0)
  assert.equal(second.calls.filter(call => call.method === 'listApps').length, 1)
})

test('listApps and findApps attach facade-local frequency while system recency stays UNVER', async () => {
  const fixture = scriptedBinding()
  const cua = connectCodexCua(() => fixture.binding, { now: fixedNow })
  const observed = await cua.getAppState('Fixture', { windowId: 7, screenshot: false })
  const [running] = await cua.listApps()
  const [installed] = await cua.findApps('Fixture')

  assert.equal(running.usage.local.frequency, 1)
  assert.equal(running.usage.local.lastUsedAt, observed.usage.local.lastUsedAt)
  assert.equal(running.usage.system.status, 'UNVER')
  assert.equal(installed.usage.local.frequency, 1)
  assert.equal(installed.usage.system.status, 'UNVER')
})

test('AX diff has no false positives and explicitly reports truncation', () => {
  assert.deepEqual(diffAxText('same\nlines', 'same\nlines'), {
    added: [], removed: [], changed: [], unchanged: 2, truncated: false,
  })
  const large = Array.from({ length: 500 }, (_, index) => `line-${index}`).join('\n')
  const diff = diffAxText(large, large)
  assert.equal(diff.truncated, true)
  assert.equal(diff.unchanged, 400)
  assert.deepEqual(diff.added, [])
  assert.deepEqual(diff.removed, [])
  assert.deepEqual(diff.changed, [])
})
