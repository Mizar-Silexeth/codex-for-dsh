import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  MIN_WINDOW,
  applyReveal,
  browserViewport,
  clampGeometry,
  connectRevealListener,
  contentRect,
  createWindowStore,
  cursorKind,
  defaultGeometry,
  frameAck,
  keyPayload,
  loadWindowState,
  modifierMask,
  mousePayload,
  normalizeHttpUrl,
  parseHostMessage,
  resizeGeometry,
  revealHello,
  sanitizeStoredWindow,
  saveWindowState,
  shouldSendText,
  textChunks,
  toPagePoint,
  viewportSize,
  wheelPayload,
} from '../index.js'
import { sourceArtifact } from './helpers.mjs'

class MemoryStorage {
  constructor() { this.values = new Map() }
  getItem(key) { return this.values.get(key) ?? null }
  setItem(key, value) { this.values.set(key, String(value)) }
}

test('normalizeHttpUrl accepts HTTP(S), adds HTTPS, and rejects credentials or other schemes', () => {
  assert.equal(normalizeHttpUrl('example.com'), 'https://example.com/')
  assert.equal(normalizeHttpUrl('http://127.0.0.1:3000/a'), 'http://127.0.0.1:3000/a')
  assert.equal(normalizeHttpUrl('localhost:3000'), 'https://localhost:3000/')
  assert.equal(normalizeHttpUrl('example.com:8080'), 'https://example.com:8080/')
  assert.throws(() => normalizeHttpUrl('file:///etc/hosts'), /invalid-address/)
  assert.throws(() => normalizeHttpUrl('https://user:pass@example.com'), /invalid-address/)
  assert.throws(() => normalizeHttpUrl('bad host'), /invalid-address/)
})

test('contentRect preserves aspect ratio and toPagePoint ignores letterbox areas', () => {
  const fitted = contentRect(1000, 500, 1280, 720)
  assert.ok(Math.abs(fitted.width - 888.8888888888889) < 1e-9)
  assert.equal(fitted.height, 500)
  assert.ok(Math.abs(fitted.x - 55.55555555555556) < 1e-9)
  assert.equal(fitted.y, 0)
  const rect = { left: 10, top: 20, width: 1000, height: 500 }
  const metadata = { viewport: { width: 1280, height: 720 } }
  assert.deepEqual(toPagePoint(510, 270, rect, metadata, { width: 1, height: 1 }), { x: 640, y: 360 })
  assert.equal(toPagePoint(5, 270, rect, metadata, { width: 1, height: 1 }), null)
})

test('viewportSize supports viewport, width/height and deviceWidth/deviceHeight metadata', () => {
  assert.deepEqual(viewportSize({ viewport: { width: 800, height: 600 } }, { width: 1, height: 1 }), { width: 800, height: 600 })
  assert.deepEqual(viewportSize({ width: 800, height: 600 }, { width: 1, height: 1 }), { width: 800, height: 600 })
  assert.deepEqual(viewportSize({ deviceWidth: 800, deviceHeight: 600 }, { width: 1, height: 1 }), { width: 800, height: 600 })
})

test('browserViewport clamps an oversized renderer to the physical screen', () => {
  const previous = globalThis.window
  globalThis.window = { innerWidth: 1470, innerHeight: 2313, screen: { availWidth: 1470, availHeight: 956 } }
  try {
    assert.deepEqual(browserViewport(), { width: 1470, height: 956 })
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
})

test('modifier mask and input payloads use CDP-compatible bits', () => {
  assert.equal(modifierMask({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }), 15)
  assert.equal(modifierMask({ ctrlKey: true }), 2)
  assert.deepEqual(keyPayload('down', { key: 'a', code: 'KeyA', metaKey: true }), {
    kind: 'key', action: 'down', key: 'a', code: 'KeyA', modifiers: 4,
  })
  assert.deepEqual(mousePayload('press', { x: 12, y: 34 }, { button: 2, buttons: 2, detail: 2 }), {
    kind: 'mouse', action: 'press', x: 12, y: 34, button: 'right', buttons: 2, clickCount: 2, modifiers: 0,
  })
  assert.deepEqual(mousePayload('move', { x: 12, y: 34 }, { button: 0, buttons: 0 }), {
    kind: 'mouse', action: 'move', x: 12, y: 34, button: 'none', buttons: 0, clickCount: 0, modifiers: 0,
  })
  assert.deepEqual(mousePayload('move', { x: 13, y: 35 }, { button: 0, buttons: 1 }), {
    kind: 'mouse', action: 'move', x: 13, y: 35, button: 'left', buttons: 1, clickCount: 0, modifiers: 0,
  })
  assert.deepEqual(wheelPayload({ x: 12, y: 34 }, { deltaX: 3, deltaY: -4, shiftKey: true }), {
    kind: 'wheel', x: 12, y: 34, deltaX: 3, deltaY: -4, modifiers: 8,
  })
})

test('printable text is separated from non-printable and shortcut key events', () => {
  assert.equal(shouldSendText({ key: 'a' }), true)
  assert.equal(shouldSendText({ key: ' ' }), true)
  assert.equal(shouldSendText({ key: 'A', shiftKey: true }), true)
  assert.equal(shouldSendText({ key: 'Enter' }), false)
  assert.equal(shouldSendText({ key: 'a', metaKey: true }), false)
  assert.equal(shouldSendText({ key: 'a', isComposing: true }), false)
  assert.equal(shouldSendText({ key: 'Process', keyCode: 229 }), false)
})

test('large text is chunked by character and UTF-8 byte limits without splitting surrogates', () => {
  const chunks = textChunks('a'.repeat(25_000), 12_000, 48 * 1024)
  assert.deepEqual(chunks.map(chunk => chunk.length), [12_000, 12_000, 1_000])
  assert.equal(chunks.join(''), 'a'.repeat(25_000))
  const unicode = textChunks('🙂'.repeat(20_000), 12_000, 48 * 1024)
  assert.ok(unicode.every(chunk => new TextEncoder().encode(chunk).length <= 48 * 1024))
  assert.equal(unicode.join(''), '🙂'.repeat(20_000))
})

test('window geometry is clamped and edge resizing keeps minimum size', () => {
  const viewport = { width: 1000, height: 800 }
  const initial = defaultGeometry(viewport)
  assert.ok(initial.width >= MIN_WINDOW.width && initial.height >= MIN_WINDOW.height)
  assert.deepEqual(clampGeometry({ x: -50, y: 900, width: 5000, height: 5000 }, viewport), {
    x: 0, y: 0, width: 1000, height: 800,
  })
  const resized = resizeGeometry({ x: 100, y: 100, width: 500, height: 400 }, 450, 350, 'nw', viewport)
  assert.equal(resized.width, MIN_WINDOW.width)
  assert.equal(resized.height, MIN_WINDOW.height)
  assert.equal(resized.x, 100 + 500 - MIN_WINDOW.width)
  assert.equal(resized.y, 100 + 400 - MIN_WINDOW.height)
})

test('stored UI state keeps geometry, minimized, open and Session title only, never page content', () => {
  const safe = sanitizeStoredWindow({
    x: 10, y: 20, width: 800, height: 600, minimized: true, open: true,
    url: 'https://secret.example', title: 'secret', data: 'base64', frame: { secret: true },
  })
  assert.deepEqual(safe, { x: 10, y: 20, width: 800, height: 600, minimized: true, open: true })
  assert.equal(sanitizeStoredWindow({ x: 1, y: 2, width: 3, height: 4, url: 'https://secret.example' }).url, undefined)
  assert.equal(sanitizeStoredWindow({ x: 1, y: 2, width: 3 }), null)
})

test('save/load window state round-trips only allowed keys', () => {
  const storage = new MemoryStorage()
  assert.equal(saveWindowState('session-a', { x: 1, y: 2, width: 800, height: 600, minimized: false, open: true, sessionTitle: 'Conversation A', url: 'https://secret.example' }, storage), true)
  assert.deepEqual(loadWindowState('session-a', storage), { x: 1, y: 2, width: 800, height: 600, minimized: false, open: true, sessionTitle: 'Conversation A' })
  assert.equal([...storage.values.keys()][0], 'dsh.agent-browser.window.v2.session-a')
})

test('window store restores the open state and Session title after client module reload', () => {
  const storage = new MemoryStorage()
  const first = createWindowStore({ storage, getViewport: () => ({ width: 1200, height: 900 }) })
  first.open('session-a')
  first.setTitle('session-a', 'Conversation A')
  const reloaded = createWindowStore({ storage, getViewport: () => ({ width: 1200, height: 900 }) })
  reloaded.setActive('session-a')
  assert.equal(reloaded.getSnapshot().sessions['session-a'].open, true)
  assert.equal(reloaded.getSnapshot().sessions['session-a'].title, 'Conversation A')
})

test('window store keeps per-session geometry and minimization independent', () => {
  const storage = new MemoryStorage()
  const store = createWindowStore({ storage, getViewport: () => ({ width: 1200, height: 900 }) })
  store.open('session-a')
  store.setGeometry('session-a', { x: 11, y: 22, width: 700, height: 500 })
  store.toggleMinimize('session-a')
  store.open('session-b')
  const state = store.getSnapshot()
  assert.equal(state.activeSessionId, 'session-b')
  assert.equal(state.sessions['session-a'].minimized, true)
  assert.deepEqual(state.sessions['session-a'].geometry, { x: 11, y: 22, width: 700, height: 500 })
  assert.equal(state.sessions['session-b'].minimized, false)
  assert.notDeepEqual(state.sessions['session-b'].geometry, state.sessions['session-a'].geometry)
  store.setControl('session-a', 'user')
  assert.equal(store.getSnapshot().sessions['session-a'].control, 'user')
  assert.equal(store.getSnapshot().sessions['session-b'].control, 'agent')
  const stored = JSON.parse(storage.getItem('dsh.agent-browser.window.v2.session-a'))
  assert.equal(stored.minimized, true)
  assert.equal(stored.url, undefined)
  assert.equal(stored.title, undefined)
  store.close('session-a')
  store.open('session-a')
  assert.equal(store.getSnapshot().sessions['session-a'].minimized, false)
  store.dispose()
})

test('host frame parsing and frameAck preserve session/frame identity', () => {
  const message = parseHostMessage(JSON.stringify({ type: 'frame', sessionId: 's1', frameId: 'f1', mime: 'image/jpeg', data: 'aGVsbG8=', metadata: { cursor: 'text' } }))
  assert.deepEqual(frameAck('s1', message), { type: 'frameAck', sessionId: 's1', frameId: 'f1' })
  assert.throws(() => parseHostMessage('{bad json'), /valid JSON/)
  assert.throws(() => parseHostMessage(JSON.stringify({ type: 'frame', data: 'x', mime: 'image/png' })), /Unsupported frame MIME/)
})

test('cursor metadata is constrained to supported basic styles', () => {
  assert.equal(cursorKind('pointer'), 'pointer')
  assert.equal(cursorKind('text'), 'text')
  assert.equal(cursorKind('url(https://secret.example)'), 'default')
  assert.equal(cursorKind(undefined), 'default')
})

class FakeSocket {
  constructor() {
    this.listeners = new Map()
    this.sent = []
    this.readyState = 1
    this.closed = false
  }
  addEventListener(name, listener) {
    const list = this.listeners.get(name) ?? []
    list.push(listener)
    this.listeners.set(name, list)
  }
  send(text) { this.sent.push(JSON.parse(text)) }
  close() { this.closed = true; this.readyState = 3 }
  fire(name, event = {}) {
    for (const listener of this.listeners.get(name) ?? []) listener(event)
  }
}

test('reveal hello is notification-only and matching reveal opens the in-app store', () => {
  assert.deepEqual(revealHello('s1'), { type: 'hello', sessionId: 's1', receiveFrames: false })
  const store = createWindowStore({ storage: new MemoryStorage(), getViewport: () => ({ width: 1200, height: 900 }) })
  applyReveal(store, 's1', { type: 'reveal', sessionId: 'other' })
  assert.equal(store.getSnapshot().sessions.s1, undefined)
  applyReveal(store, 's1', { type: 'reveal', sessionId: 's1' })
  assert.equal(store.getSnapshot().sessions.s1.open, true)
  assert.equal(store.getSnapshot().activeSessionId, 's1')
})

test('notification listener sends receiveFrames false and opens on reveal without window APIs', () => {
  const socket = new FakeSocket()
  const store = createWindowStore({ storage: new MemoryStorage(), getViewport: () => ({ width: 1200, height: 900 }) })
  const cleanup = connectRevealListener({
    connection: { openWebSocket: () => socket },
    sessionId: 's1',
    store,
  })
  socket.fire('open')
  assert.deepEqual(socket.sent, [{ type: 'hello', sessionId: 's1', receiveFrames: false }])
  socket.fire('message', { data: JSON.stringify({ type: 'reveal', sessionId: 's1' }) })
  assert.equal(store.getSnapshot().sessions.s1.open, true)
  cleanup()
  assert.equal(socket.closed, true)
})

test('client source obeys slot, theme and no-iframe/no-body constraints', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  assert.match(source, /shell\.overlay/)
  assert.match(source, /conversation\.composer\.dock/)
  assert.match(source, /id:\s*['"]agent-browser\.window['"]\s*,\s*order:\s*900/)
  assert.match(source, /id:\s*['"]agent-browser\.toggle['"]\s*,\s*order:\s*100/)
  assert.doesNotMatch(source, /agent-browser\.launcher|ab-agent-browser-launcher|AgentBrowserLauncher/)
  assert.doesNotMatch(source, /document\.body/)
  assert.doesNotMatch(source, /<iframe|createElement\(['"]iframe/i)
  assert.doesNotMatch(source, /ab-agent-browser-header|ab-agent-browser-banner/)
  assert.doesNotMatch(source, /@deepseek-ai\/dsh-client-ui-/)
  assert.match(source, /--dsw-alias-bg-layer-1/)
  assert.match(source, /--dsw-alias-label-primary/)
  assert.match(source, /--dsw-alias-state-business-primary/)
  // T008 lifted the interactive-hover / focus-ring ban after the names were
  // verified against dsh-src ui-theme (design-platform.css defines
  // --dsw-alias-interactive-bg-hover, focus.css defines --dsw-focus-ring-color);
  // the remaining names below still do not exist in the DSH token sheet.
  assert.doesNotMatch(source, /--dsw-radius-|--dsw-font-family|--dsw-alias-bg-module-platform|--dsw-alias-bg-mask-1/)
  assert.doesNotMatch(source, /var\((?:12px|8px|2px|inherit|var\()/)
  assert.doesNotMatch(source, /slots\.register\(\{\s*name:\s*['"]main['"]/)
})

test('ESM source transforms into a self-contained classic ModuleLoader artifact', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const artifact = sourceArtifact()
  assert.equal(artifact, `(function () {\n'use strict';\n${source.replace(/^export /gm, '')}\n})();\n`)
  assert.match(artifact, /window\.__ModuleLoader__\.load/)
  assert.match(artifact, /id:\s*['"]codex-for-dsh-agent-browser['"]/)
  assert.doesNotMatch(artifact, /^export /m)
})

test('client manifest declares the connection service dependency', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-connection'))
})
