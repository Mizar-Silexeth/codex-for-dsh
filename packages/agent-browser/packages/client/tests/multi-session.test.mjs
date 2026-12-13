import test from 'node:test'
import assert from 'node:assert/strict'
import { toPagePoint } from '../index.js'
import { createClientHarness, findElement, flattenText } from './helpers.mjs'

function openSocket(socket) {
  return socket.fire('open')
}

function statusMessage(sessionId, patch = {}) {
  return {
    type: 'status',
    sessionId,
    url: 'about:blank',
    title: '',
    ready: false,
    control: 'agent',
    targetId: `target-${sessionId}`,
    generation: 1,
    ...patch,
  }
}

function frameMessage(sessionId, patch = {}) {
  return {
    type: 'frame',
    sessionId,
    frameId: `frame-${sessionId}`,
    mime: 'image/jpeg',
    data: 'aGVsbG8=',
    metadata: {
      viewport: { width: 1280, height: 800 },
      targetId: `target-${sessionId}`,
      generation: 1,
      cursor: 'default',
    },
    ...patch,
  }
}

function renderAll(harness) {
  const elements = harness.renderOverlay()
  return elements.map(element => ({ element, tree: harness.renderWindow(element) }))
}

function findByClass(tree, className) {
  return findElement(tree, element => element.props?.className === className)
}

test('overlay renders every open Session with independent sockets and visible viewer subscriptions', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    store.open('session-b')
    let rendered = renderAll(harness)
    assert.deepEqual(rendered.map(item => item.element.props.sessionId).sort(), ['session-a', 'session-b'])
    assert.equal(sockets.length, 2)
    await Promise.all(sockets.map(openSocket))
    assert.deepEqual(sockets.map(socket => socket.sent.find(message => message.type === 'hello')), [
      { type: 'hello', sessionId: 'session-a', receiveFrames: true },
      { type: 'hello', sessionId: 'session-b', receiveFrames: true },
    ])
    const active = rendered.find(item => item.element.props.sessionId === 'session-b')
    assert.ok(Number(active.tree.props.style.zIndex) > Number(rendered.find(item => item.element.props.sessionId === 'session-a').tree.props.style.zIndex))
  } finally {
    harness.restore()
  }
})

test('dock Session displayTitle is stored and preferred by the floating window', () => {
  const harness = createClientHarness()
  try {
    const { store } = harness
    store.open('session-a')
    harness.renderDock('session-a', 'Real Session Title')
    assert.equal(store.getSnapshot().sessions['session-a'].title, 'Real Session Title')
    const [{ tree }] = renderAll(harness)
    assert.equal(flattenText(findByClass(tree, 'ab-agent-browser-title')), 'Real Session Title')
  } finally {
    harness.restore()
  }
})

test('Session title, status overlay, aria-live, accessible summary and history capabilities render from Host status', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    renderAll(harness)
    await openSocket(sockets[0])
    await sockets[0].fire('message', { data: JSON.stringify(statusMessage('session-a', {
      url: 'https://example.com/path',
      title: 'Example page',
      sessionTitle: 'My Session',
      ready: true,
      control: 'user',
      capabilities: { back: true, forward: false },
      axText: ['heading: Welcome', 'button: Continue'],
    })) })
    const [{ tree }] = renderAll(harness)
    const title = findByClass(tree, 'ab-agent-browser-title')
    assert.equal(flattenText(title), 'My Session')
    const status = findByClass(tree, 'ab-agent-browser-status')
    assert.ok(status)
    assert.equal(status.props['aria-live'], 'polite')
    assert.match(flattenText(status), /ready/)
    const summary = findByClass(tree, 'ab-agent-browser-summary')
    assert.ok(summary)
    assert.match(flattenText(summary), /https:\/\/example\.com\/path/)
    assert.match(flattenText(summary), /Example page/)
    assert.match(flattenText(summary), /user/)
    assert.match(flattenText(summary), /heading: Welcome/)
    const canvas = findElement(tree, element => element.type === 'canvas')
    assert.equal(canvas.props['aria-describedby'], summary.props.id)
    const back = findElement(tree, element => element.type === 'button' && element.props['aria-label'] === 'back')
    const forward = findElement(tree, element => element.type === 'button' && element.props['aria-label'] === 'forward')
    assert.equal(back.props.disabled, false)
    assert.equal(forward.props.disabled, true)
    await sockets[0].fire('message', { data: JSON.stringify(statusMessage('session-a', {
      url: 'https://example.com/next', title: 'Next page', ready: true, control: 'agent',
      capabilities: { back: true, forward: true },
    })) })
    const [{ tree: nextTree }] = renderAll(harness)
    assert.doesNotMatch(flattenText(findByClass(nextTree, 'ab-agent-browser-summary')), /heading: Welcome/)
    assert.match(flattenText(findByClass(nextTree, 'ab-agent-browser-status')), /ready/)
  } finally {
    harness.restore()
  }
})

test('document visibility pauses every visible viewer and resumes all open windows', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    store.open('session-b')
    renderAll(harness)
    await Promise.all(sockets.map(openSocket))
    for (const socket of sockets) socket.sent.length = 0
    harness.setVisibility('hidden')
    renderAll(harness)
    assert.deepEqual(sockets.map(socket => socket.sent.at(-1)), [
      { type: 'hello', sessionId: 'session-a', receiveFrames: false },
      { type: 'hello', sessionId: 'session-b', receiveFrames: false },
    ])
    for (const socket of sockets) socket.sent.length = 0
    harness.setVisibility('visible')
    renderAll(harness)
    assert.deepEqual(sockets.map(socket => socket.sent.at(-1)), [
      { type: 'hello', sessionId: 'session-a', receiveFrames: true },
      { type: 'hello', sessionId: 'session-b', receiveFrames: true },
    ])
  } finally {
    harness.restore()
  }
})

test('input messages carry current target/generation and advance after Host status changes', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    renderAll(harness)
    const socket = sockets[0]
    await openSocket(socket)
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { generation: 1, targetId: 'target-1' })) })
    let [{ tree }] = renderAll(harness)
    let keyboard = findElement(tree, element => element.type === 'textarea')
    keyboard.props.onKeyDown({ key: 'Enter', code: 'Enter', preventDefault() {} })
    let input = socket.sent.filter(message => message.type === 'input').at(-1)
    assert.equal(input.targetId, 'target-1')
    assert.equal(input.generation, 1)
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { generation: 2, targetId: 'target-2' })) })
    ;[{ tree }] = renderAll(harness)
    keyboard = findElement(tree, element => element.type === 'textarea')
    keyboard.props.onKeyDown({ key: 'Enter', code: 'Enter', preventDefault() {} })
    input = socket.sent.filter(message => message.type === 'input').at(-1)
    assert.equal(input.targetId, 'target-2')
    assert.equal(input.generation, 2)
  } finally {
    harness.restore()
  }
})

test('stale-generation frames are acknowledged but never promoted to ready', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    renderAll(harness)
    const socket = sockets[0]
    await openSocket(socket)
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', {
      ready: false, generation: 2, targetId: 'target-2',
    })) })
    renderAll(harness)
    await socket.fire('message', { data: JSON.stringify(frameMessage('session-a', {
      frameId: 'stale-frame',
      metadata: { viewport: { width: 1280, height: 800 }, targetId: 'target-1', generation: 1 },
    })) })
    assert.equal(store.getSnapshot().sessions['session-a'].status.kind, 'connecting')
    assert.ok(socket.sent.some(message => message.type === 'frameAck' && message.frameId === 'stale-frame'))
    await socket.fire('message', { data: JSON.stringify(frameMessage('session-a', {
      frameId: 'fresh-frame',
      metadata: { viewport: { width: 1280, height: 800 }, targetId: 'target-2', generation: 2 },
    })) })
    assert.equal(store.getSnapshot().sessions['session-a'].status.kind, 'ready')
  } finally {
    harness.restore()
  }
})

test('pointermove payloads are coalesced to one rAF commit with the latest coordinates', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    renderAll(harness)
    const socket = sockets[0]
    await openSocket(socket)
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { targetId: 'target-1', generation: 1 })) })
    await socket.fire('message', { data: JSON.stringify(frameMessage('session-a', {
      metadata: { viewport: { width: 1280, height: 800 }, targetId: 'target-1', generation: 1, cursor: 'default' },
    })) })
    assert.equal(store.getSnapshot().sessions['session-a'].status.kind, 'ready')
    assert.doesNotThrow(() => harness.flushRaf())
    const [{ tree }] = renderAll(harness)
    const frame = harness.getWindowHooks('session-a').map(value => value?.current).find(value => value?.bitmap)
    assert.deepEqual(frame.metadata.viewport, { width: 1280, height: 800 })
    assert.ok(toPagePoint(30, 140, { left: 0, top: 0, width: 800, height: 600 }, frame.metadata, frame))
    const canvas = findElement(tree, element => element.type === 'canvas')
    const target = canvas.props.ref.current
    const event = (x, y) => ({
      clientX: x, clientY: y, button: 0, buttons: 0, detail: 1,
      altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
      currentTarget: target, preventDefault() {},
    })
    canvas.props.onPointerMove(event(10, 100))
    canvas.props.onPointerMove(event(20, 120))
    canvas.props.onPointerMove(event(30, 140))
    assert.ok(harness.getWindowHooks('session-a').some(value => value?.current?.pending === true), 'pointer move must be queued for rAF')
    assert.equal(socket.sent.filter(message => message.type === 'input' && message.event.action === 'move').length, 0)
    assert.doesNotThrow(() => harness.flushRaf())
    const moves = socket.sent.filter(message => message.type === 'input' && message.event.action === 'move')
    assert.equal(moves.length, 1)
    assert.ok(moves[0].event.x > 0 && moves[0].event.y > 0)
  } finally {
    harness.restore()
  }
})

test('drag and resize geometry changes commit once per rAF and persist on release', async () => {
  const harness = createClientHarness()
  try {
    const { store } = harness
    store.open('session-a')
    const initial = { ...store.getSnapshot().sessions['session-a'].geometry }
    const [{ tree }] = renderAll(harness)
    const toolbar = findByClass(tree, 'ab-agent-browser-toolbar')
    const dragEvent = (x, y) => ({
      clientX: x, clientY: y, button: 0, pointerId: 1,
      target: { closest() { return null } },
      currentTarget: toolbar.props.ref?.current ?? { setPointerCapture() {}, hasPointerCapture() { return false }, releasePointerCapture() {} },
      preventDefault() {}, stopPropagation() {},
    })
    toolbar.props.onPointerDown(dragEvent(initial.x + 20, initial.y + 20))
    toolbar.props.onPointerMove(dragEvent(initial.x + 50, initial.y + 60))
    toolbar.props.onPointerMove(dragEvent(initial.x + 80, initial.y + 90))
    assert.deepEqual(store.getSnapshot().sessions['session-a'].geometry, initial)
    harness.flushRaf()
    const dragged = store.getSnapshot().sessions['session-a'].geometry
    assert.ok(dragged.x > initial.x && dragged.y > initial.y)
    toolbar.props.onPointerUp(dragEvent(initial.x + 80, initial.y + 90))

    const resize = findElement(tree, element => element.props?.['data-dir'] === 'se')
    const resizeEvent = (x, y) => ({
      clientX: x, clientY: y, button: 0, pointerId: 2,
      currentTarget: { setPointerCapture() {}, hasPointerCapture() { return false }, releasePointerCapture() {} },
      preventDefault() {}, stopPropagation() {},
    })
    const beforeResize = { ...store.getSnapshot().sessions['session-a'].geometry }
    resize.props.onPointerDown(resizeEvent(100, 100))
    resize.props.onPointerMove(resizeEvent(140, 120))
    resize.props.onPointerMove(resizeEvent(180, 150))
    assert.deepEqual(store.getSnapshot().sessions['session-a'].geometry, beforeResize)
    harness.flushRaf()
    const resized = store.getSnapshot().sessions['session-a'].geometry
    assert.ok(resized.width > beforeResize.width && resized.height > beforeResize.height)
    resize.props.onPointerUp(resizeEvent(180, 150))
  } finally {
    harness.restore()
  }
})

test('JavaScript dialogs render per Session and dismiss through an explicit Host message', async () => {
  const harness = createClientHarness()
  try {
    const { store, sockets } = harness
    store.open('session-a')
    store.open('session-b')
    renderAll(harness)
    await Promise.all(sockets.map(openSocket))
    await sockets[0].fire('message', { data: JSON.stringify({
      type: 'dialog', sessionId: 'session-a', dialog: { type: 'confirm', message: 'Proceed?' },
    }) })
    const rendered = renderAll(harness)
    const dialog = findElement(rendered[0].tree, element => element.props?.role === 'alertdialog')
    assert.ok(dialog)
    assert.match(flattenText(dialog), /Proceed\?/)
    const dismiss = findElement(rendered[0].tree, element => element.type === 'button' && element.props['aria-label'] === 'dismiss')
    assert.ok(dismiss)
    dismiss.props.onClick()
    assert.deepEqual(sockets[0].sent.at(-1), { type: 'dialog', sessionId: 'session-a', accept: false })
    assert.equal(store.getSnapshot().sessions['session-b'].dialog, null)
  } finally {
    harness.restore()
  }
})
