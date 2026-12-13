import test from 'node:test'
import assert from 'node:assert/strict'
import * as client from '../index.js'
import { MemoryStorage } from './helpers.mjs'

const viewport = { width: 1200, height: 900 }

test('Client exports frozen AB-020 pure helpers', () => {
  for (const name of [
    'cascadeGeometry',
    'validateHostEnvelope',
    'inputEnvelope',
    'viewerHello',
    'createRafCoalescer',
    'boundedAxText',
    'accessibleSummary',
    'dialogResponseMessage',
  ]) assert.equal(typeof client[name], 'function', `${name} must be exported`)
})

test('new windows cascade down-left from the top-right instead of perfectly overlapping', () => {
  const base = client.defaultGeometry(viewport)
  assert.deepEqual(client.cascadeGeometry(base, 0, viewport), base)
  const second = client.cascadeGeometry(base, 1, viewport)
  const third = client.cascadeGeometry(base, 2, viewport)
  assert.ok(second.x < base.x && second.y > base.y)
  assert.ok(third.x < second.x && third.y > second.y)
  for (const geometry of [second, third]) {
    assert.ok(geometry.x >= 0 && geometry.y >= 0)
    assert.ok(geometry.x + geometry.width <= viewport.width)
    assert.ok(geometry.y + geometry.height <= viewport.height)
  }
})

test('window store keeps every open Session and assigns independent cascade geometry', () => {
  const store = client.createWindowStore({ storage: new MemoryStorage(), getViewport: () => viewport })
  store.open('session-a')
  store.open('session-b')
  store.setActive('session-a')
  const state = store.getSnapshot()
  assert.equal(state.activeSessionId, 'session-a')
  assert.equal(state.sessions['session-a'].open, true)
  assert.equal(state.sessions['session-b'].open, true)
  assert.notDeepEqual(state.sessions['session-a'].geometry, state.sessions['session-b'].geometry)
  store.dispose()
})

test('history capabilities default closed and only accept boolean values', () => {
  const store = client.createWindowStore({ storage: new MemoryStorage(), getViewport: () => viewport })
  store.open('session-a')
  assert.equal(store.getSnapshot().sessions['session-a'].historyBack, false)
  assert.equal(store.getSnapshot().sessions['session-a'].historyForward, false)
  store.setHistory('session-a', { back: true, forward: false })
  store.setHistory('session-a', { back: 'yes', forward: 1 })
  assert.equal(store.getSnapshot().sessions['session-a'].historyBack, true)
  assert.equal(store.getSnapshot().sessions['session-a'].historyForward, false)
  store.dispose()
})

test('Session title, accessible summary and dialog state are isolated per Session', () => {
  const store = client.createWindowStore({ storage: new MemoryStorage(), getViewport: () => viewport })
  store.open('session-a')
  store.open('session-b')
  store.setStatus('session-a', { kind: 'ready', url: 'https://a.example/', title: 'Page A', sessionTitle: 'Session A', axText: 'Heading A' })
  store.setStatus('session-b', { kind: 'connecting', url: 'https://b.example/', title: 'Page B', sessionTitle: 'Session B', axText: 'Heading B' })
  store.setTitle('session-a', 'DSH Session A')
  store.setTitle('session-b', 'DSH Session B')
  store.setDialog('session-a', { type: 'alert', message: 'A dialog' })
  const state = store.getSnapshot()
  assert.equal(state.sessions['session-a'].title, 'DSH Session A')
  assert.equal(state.sessions['session-b'].title, 'DSH Session B')
  assert.equal(state.sessions['session-a'].status.sessionTitle, 'Session A')
  assert.equal(state.sessions['session-b'].status.sessionTitle, 'Session B')
  assert.equal(state.sessions['session-a'].status.axText, 'Heading A')
  assert.equal(state.sessions['session-b'].status.axText, 'Heading B')
  assert.deepEqual(state.sessions['session-a'].dialog, { type: 'alert', message: 'A dialog' })
  assert.equal(state.sessions['session-b'].dialog, null)
  store.dispose()
})

test('host envelope validation fails closed for missing or stale target/generation', () => {
  const expected = { sessionId: 'session-a', targetId: 'target-a', generation: 3 }
  assert.equal(client.validateHostEnvelope({
    type: 'frame', sessionId: 'session-a', metadata: { targetId: 'target-a', generation: 3 },
  }, expected), true)
  assert.equal(client.validateHostEnvelope({
    type: 'frame', sessionId: 'session-a', metadata: { targetId: 'target-a', generation: 2 },
  }, expected), false)
  assert.equal(client.validateHostEnvelope({
    type: 'frame', sessionId: 'session-a', metadata: { targetId: 'target-b', generation: 3 },
  }, expected), false)
  assert.equal(client.validateHostEnvelope({
    type: 'frame', sessionId: 'session-a', metadata: { generation: 3 },
  }, expected), false)
  assert.equal(client.validateHostEnvelope({
    type: 'frame', sessionId: 'session-a', metadata: { targetId: 'target-a' },
  }, expected), false)
})

test('input envelopes carry the current targetId and generation and reject absent identity', () => {
  const identity = { targetId: 'target-a', generation: 4 }
  assert.deepEqual(client.inputEnvelope({ kind: 'text', text: 'hello' }, identity), {
    type: 'input', event: { kind: 'text', text: 'hello' }, targetId: 'target-a', generation: 4,
  })
  assert.throws(() => client.inputEnvelope({ kind: 'text', text: 'hello' }, { targetId: null, generation: 4 }), /identity/i)
  assert.throws(() => client.inputEnvelope({ kind: 'text', text: 'hello' }, { targetId: 'target-a', generation: undefined }), /identity/i)
})

test('viewer hello explicitly pauses hidden viewers and resumes visible windows', () => {
  assert.deepEqual(client.viewerHello('session-a', false), { type: 'hello', sessionId: 'session-a', receiveFrames: false })
  assert.deepEqual(client.viewerHello('session-a', true), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
})

test('rAF coalescer runs only the latest value once per frame and can flush/cancel', () => {
  const callbacks = new Map()
  let sequence = 0
  const coalescer = client.createRafCoalescer({
    requestFrame: callback => { sequence += 1; callbacks.set(sequence, callback); return sequence },
    cancelFrame: id => callbacks.delete(id),
  })
  const seen = []
  coalescer.schedule(1, value => seen.push(value))
  coalescer.schedule(2, value => seen.push(value))
  coalescer.schedule(3, value => seen.push(value))
  assert.equal(callbacks.size, 1)
  const [firstId, firstCallback] = [...callbacks.entries()][0]
  callbacks.delete(firstId)
  firstCallback()
  assert.deepEqual(seen, [3])
  coalescer.schedule(4, value => seen.push(value))
  coalescer.flush()
  assert.deepEqual(seen, [3, 4])
  coalescer.schedule(5, value => seen.push(value))
  coalescer.cancel()
  assert.equal(callbacks.size, 0)
})

test('accessible summary is bounded, whitespace-normalized and includes page/control/status', () => {
  const summary = client.accessibleSummary({
    url: 'https://example.com/a?b=c',
    title: 'Example title',
    control: 'user',
    status: 'ready',
    axText: ['Heading one', '  Heading   two  ', 'x'.repeat(10_000)],
  }, { maxChars: 120 })
  assert.ok(summary.length <= 120)
  assert.match(summary, /https:\/\/example\.com\/a\?b=c/)
  assert.match(summary, /Example title/)
  assert.match(summary, /user/)
  assert.match(summary, /ready/)
  assert.match(summary, /Heading one/)
  assert.ok(summary.endsWith('…'))
})

test('bounded AX text accepts strings or role/name nodes and enforces a hard cap', () => {
  assert.equal(client.boundedAxText('  hello\n world  '), 'hello world')
  assert.equal(client.boundedAxText([{ role: 'heading', name: 'Hello' }, { role: 'button', name: 'Save' }]), 'heading: Hello; button: Save')
  assert.ok(client.boundedAxText('x'.repeat(10_000), 32).length <= 32)
})

test('dialog responses are explicit, bounded and only accept controlled actions', () => {
  assert.deepEqual(client.dialogResponseMessage('session-a', { accept: true }), {
    type: 'dialog', sessionId: 'session-a', accept: true,
  })
  assert.deepEqual(client.dialogResponseMessage('session-a', { accept: false, promptText: 'yes' }), {
    type: 'dialog', sessionId: 'session-a', accept: false, promptText: 'yes',
  })
  assert.throws(() => client.dialogResponseMessage('session-a', { accept: 'yes' }), /accept/i)
  assert.equal(client.dialogResponseMessage('session-a', { accept: true, promptText: 'x'.repeat(20_000) }).promptText.length, 4096)
})
