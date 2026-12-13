import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { STORAGE_PREFIX, applyReveal, createWindowStore, defaultGeometry, openAgentBrowser } from '../index.js'
import { createClientHarness, findElement, MemoryStorage } from './helpers.mjs'

const viewport = { width: 1200, height: 900 }

function renderAll(harness) {
  return harness.renderOverlay().map(element => ({ element, tree: harness.renderWindow(element) }))
}

function findByClass(tree, className) {
  return findElement(tree, element => element.props?.className === className)
}

function pointerEvent(currentTarget, clientX, clientY, pointerId = 1) {
  return {
    clientX,
    clientY,
    button: 0,
    pointerId,
    target: { closest() { return null } },
    currentTarget,
    preventDefault() {},
    stopPropagation() {},
  }
}

test('new window geometry anchors at the top-right with a stable margin', () => {
  const geometry = defaultGeometry(viewport)
  assert.equal(geometry.x + geometry.width, viewport.width - 24)
  assert.equal(geometry.y, 24)
})

test('window UI state uses the v2 storage namespace for the new defaults', () => {
  assert.equal(STORAGE_PREFIX, 'dsh.agent-browser.window.v2.')
})

test('manual open starts minimized and the dock button restores it', () => {
  const harness = createClientHarness({ viewport })
  try {
    const { store } = harness
    let dock = harness.renderDock('session-a')
    dock.props.onClick()
    assert.equal(store.getSnapshot().sessions['session-a'].open, true)
    assert.equal(store.getSnapshot().sessions['session-a'].minimized, true)

    dock = harness.renderDock('session-a')
    assert.equal(dock.props['aria-label'], 'restore')
    dock.props.onClick()
    assert.equal(store.getSnapshot().sessions['session-a'].minimized, false)
  } finally {
    harness.restore()
  }
})

test('minimized open resets stale geometry to the top-right default', () => {
  const storage = new MemoryStorage()
  storage.setItem('dsh.agent-browser.window.v2.session-a', JSON.stringify({
    x: 100, y: 200, width: 800, height: 600, minimized: false, open: false,
  }))
  const store = createWindowStore({ storage, getViewport: () => viewport })
  store.open('session-a', true)
  assert.deepEqual(store.getSnapshot().sessions['session-a'].geometry, defaultGeometry(viewport))
  store.dispose()
})

test('agent reveal fallback opens the floating window minimized', () => {
  const store = createWindowStore({ storage: new MemoryStorage(), getViewport: () => viewport })
  openAgentBrowser({ store, sessionId: 'session-a' })
  assert.equal(store.getSnapshot().sessions['session-a'].open, true)
  assert.equal(store.getSnapshot().sessions['session-a'].minimized, true)
  store.dispose()
})

test('direct reveal messages open the floating window minimized', () => {
  const store = createWindowStore({ storage: new MemoryStorage(), getViewport: () => viewport })
  applyReveal(store, 'session-a', { type: 'reveal', sessionId: 'session-a' })
  assert.equal(store.getSnapshot().sessions['session-a'].open, true)
  assert.equal(store.getSnapshot().sessions['session-a'].minimized, true)
  store.dispose()
})

test('the minimized bar is compact, draggable, and does not restore after a drag', () => {
  const harness = createClientHarness({ viewport })
  try {
    const { store } = harness
    store.open('session-a')
    store.toggleMinimize('session-a')
    const initial = { ...store.getSnapshot().sessions['session-a'].geometry }
    const [{ tree }] = renderAll(harness)
    const bar = findByClass(tree, 'ab-agent-browser-minimized')
    assert.ok(bar)
    assert.equal(tree.props.style.width, Math.min(initial.width, 280))
    assert.equal(tree.props.style.left, initial.x + initial.width - Math.min(initial.width, 280))
    assert.equal(typeof bar.props.onPointerDown, 'function')
    assert.equal(typeof bar.props.onPointerMove, 'function')
    assert.equal(typeof bar.props.onPointerUp, 'function')

    const target = { setPointerCapture() {}, hasPointerCapture() { return false }, releasePointerCapture() {} }
    bar.props.onPointerDown(pointerEvent(target, initial.x + 40, initial.y + 20))
    bar.props.onPointerMove(pointerEvent(target, initial.x, initial.y + 50))
    harness.flushRaf()
    bar.props.onPointerUp(pointerEvent(target, initial.x, initial.y + 50))
    const moved = store.getSnapshot().sessions['session-a'].geometry
    assert.ok(moved.x < initial.x && moved.y > initial.y)

    bar.props.onClick()
    assert.equal(store.getSnapshot().sessions['session-a'].minimized, true)
    bar.props.onClick()
    assert.equal(store.getSnapshot().sessions['session-a'].minimized, false)
  } finally {
    harness.restore()
  }
})

test('the floating toolbar hides on hover-capable devices until window hover or keyboard focus', () => {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const css = /^const CSS = `([\s\S]*?)^`$/m.exec(source)?.[1]
  assert.ok(css)
  assert.match(css, /@media \(hover: hover\) \{[\s\S]*?\.ab-agent-browser-window:not\(:hover\):not\(:focus-within\) \.ab-agent-browser-toolbar \{[^}]*opacity: 0;[^}]*pointer-events: none;/u)
  assert.match(css, /\.ab-agent-browser-toolbar \{[^}]*transition:[^;]*opacity var\(--ab-motion-in\)/u)
})
