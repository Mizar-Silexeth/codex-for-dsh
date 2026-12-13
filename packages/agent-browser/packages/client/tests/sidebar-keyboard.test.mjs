import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SIDEBAR_FRAME_MARKER,
  hostShortcutConflict,
  sidebarFrameName,
} from '../index.js'
import { createSidebarHarness, findByClass, findType } from './sidebar-harness.mjs'

/**
 * The T004-R keyboard-ownership surface: the declarative frame marker the desktop
 * shell routes on, the source-derived chord table, and the page-side fallback that
 * keeps a conflicting chord out of the shell's dispatcher while the page has focus.
 */

test('the sidebar body publishes the frame marker and name on root, canvas and keyboard sink', () => {
  const harness = createSidebarHarness()
  try {
    const { tree } = harness.renderSidebar('session-a')
    assert.equal(SIDEBAR_FRAME_MARKER, 'agent-browser')
    // The root container.
    const root = findByClass(tree, 'ab-sidebar-root')
    assert.equal(root.props['data-sidebar-browser-frame'], SIDEBAR_FRAME_MARKER)
    assert.equal(root.props.name, sidebarFrameName('session-a', 'tab-session-a'))
    // The canvas and the hidden keyboard sink carry the same identity, because the
    // shell's gate reads `document.activeElement`, which is one of these two.
    for (const className of ['ab-sidebar-canvas', 'ab-sidebar-keyboard']) {
      const node = findByClass(tree, className)
      assert.equal(node.props['data-sidebar-browser-frame'], SIDEBAR_FRAME_MARKER, `${className} marker`)
      assert.equal(node.props.name, sidebarFrameName('session-a', 'tab-session-a'), `${className} name`)
    }
    // The name is stable and unique per Session/tab so a future native guest matches it.
    assert.equal(sidebarFrameName('session-a', 'tab-1'), 'agent-browser:session-a:tab-1')
    assert.notEqual(sidebarFrameName('session-a', 'tab-1'), sidebarFrameName('session-b', 'tab-1'))
  } finally {
    harness.restore()
  }
})

test('the floating window publishes no frame marker (its keys are unchanged)', () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    const [{ tree }] = harness.renderOverlay()
    for (const className of ['ab-agent-browser-canvas', 'ab-agent-browser-keyboard', 'ab-agent-browser-window']) {
      const node = findByClass(tree, className)
      assert.ok(node, `${className} renders`)
      assert.equal(node.props['data-sidebar-browser-frame'], undefined, `${className} must not claim the marker`)
      assert.equal(node.props.name, undefined, `${className} must not claim a frame name`)
    }
  } finally {
    harness.restore()
  }
})

test('the chord table matches DSH default bindings, platform by platform', () => {
  // macOS: `primary` is Meta (`shortcuts/src/binding.ts:13`); Control+` is the odd one out.
  assert.equal(hostShortcutConflict({ code: 'KeyR', metaKey: true }, 'macos').id, 'page.refresh')
  assert.equal(hostShortcutConflict({ code: 'KeyR', metaKey: true, shiftKey: true }, 'macos').id, 'forceReload')
  assert.equal(hostShortcutConflict({ code: 'KeyW', metaKey: true }, 'macos').id, 'page.close')
  assert.equal(hostShortcutConflict({ code: 'Backquote', ctrlKey: true }, 'macos').id, 'terminal.new')
  assert.equal(hostShortcutConflict({ code: 'KeyT', metaKey: true }, 'macos').id, 'browser.new')
  assert.equal(hostShortcutConflict({ code: 'Slash', metaKey: true }, 'macos').id, 'shortcuts.open')
  assert.equal(hostShortcutConflict({ code: 'Comma', metaKey: true }, 'macos').id, 'settings.open')
  // Windows/Linux: `primary` is Control.
  assert.equal(hostShortcutConflict({ code: 'KeyR', ctrlKey: true }, 'windows').id, 'page.refresh')
  assert.equal(hostShortcutConflict({ code: 'KeyW', ctrlKey: true }, 'windows').id, 'page.close')
  assert.equal(hostShortcutConflict({ code: 'KeyT', ctrlKey: true }, 'linux').id, 'browser.new')
})

test('the chord table lets page typing and page-owned chords through', () => {
  // Plain characters and the keys an embedded page legitimately owns.
  assert.equal(hostShortcutConflict({ code: 'KeyA', key: 'a' }, 'macos'), undefined)
  assert.equal(hostShortcutConflict({ code: 'Enter', key: 'Enter' }, 'macos'), undefined)
  // Alt chords are DSH's web-branch bindings, and Option composes page text on macOS.
  assert.equal(hostShortcutConflict({ code: 'KeyR', metaKey: true, altKey: true }, 'macos'), undefined)
  assert.equal(hostShortcutConflict({ code: 'KeyT', metaKey: true, altKey: true }, 'macos'), undefined)
  // A lone modifier is not a chord.
  assert.equal(hostShortcutConflict({ code: 'MetaLeft', metaKey: true }, 'macos'), undefined)
  assert.equal(hostShortcutConflict({ code: 'ControlLeft', ctrlKey: true }, 'macos'), undefined)
  // Shift is only meaningful for force-reload; the rest must not over-match.
  assert.equal(hostShortcutConflict({ code: 'KeyW', metaKey: true, shiftKey: true }, 'macos'), undefined)
  assert.equal(hostShortcutConflict({ code: 'KeyK', metaKey: true, shiftKey: true }, 'macos'), undefined)
  // Control+R on macOS is not a binding (primary is Meta there).
  assert.equal(hostShortcutConflict({ code: 'KeyR', ctrlKey: true }, 'macos'), undefined)
})

// The guarded chords are platform-dependent by design: `primary` is Meta on
// macOS and Control elsewhere (see macHost() in client.js). These two tests
// therefore run the SAME assertions once per host instead of assuming the
// runner is macOS — that assumption is what turned the ubuntu legs red
// (run 49089103460) while macOS stayed green. Both branches are asserted, so
// neither host's rule can rot silently.
const HOST_CASES = [
  { host: 'macos', primary: { metaKey: true }, label: 'macOS (primary = Meta)' },
  { host: 'linux', primary: { ctrlKey: true }, label: 'Linux/Windows (primary = Control)' },
]

for (const { host, primary, label } of HOST_CASES) {
test(`the sidebar stops a conflicting chord before the shell dispatcher, and reloads instead [${label}]`, async () => {
  const harness = createSidebarHarness({ platform: host })
  try {
    harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    await socket.fire('message', { data: JSON.stringify({
      type: 'status', sessionId: 'session-a', ready: true, targetId: 'target-session-a', generation: 1,
    }) })
    const tree = harness.renderSidebar('session-a').tree
    const keyboard = findType(tree, 'textarea')
    let propagated = false
    let defaulted = false
    keyboard.props.onKeyDown({
      code: 'KeyR', key: 'r', ...primary, preventDefault() { defaulted = true }, stopPropagation() { propagated = true },
    })
    assert.equal(propagated, true, 'the chord must not reach the window-level shortcut dispatcher')
    assert.equal(defaulted, true, 'the browser default (reloading DSH) must be cancelled too')
    // And the page got a reload instead, over the shared socket.
    assert.deepEqual(socket.last('reload'), { type: 'reload' })
    assert.equal(socket.types('input').length, 0, 'a guarded chord is not also forwarded as page input')
    // The OTHER platform's modifier is not this host's primary binding, so the
    // guard must not claim it — it stays out of the guarded branch. (It is also
    // not forwarded as *text*: shouldSendText() rejects any event carrying
    // ctrlKey/metaKey, so the assertion here is about the guard, not delivery.)
    propagated = false
    const foreign = host === 'macos' ? { ctrlKey: true } : { metaKey: true }
    keyboard.props.onKeyDown({ code: 'KeyR', key: 'r', ...foreign, preventDefault() {}, stopPropagation() { propagated = true } })
    assert.equal(propagated, false, 'the other platform\'s modifier is not a host chord on this host')
    assert.equal(socket.types('reload').length, 1, 'the foreign chord did not reload the page')
    // Ordinary typing still reaches the page and nobody stops it.
    propagated = false
    keyboard.props.onKeyDown({ code: 'KeyA', key: 'a', preventDefault() {}, stopPropagation() { propagated = true } })
    assert.equal(propagated, false, 'plain typing must not be intercepted')
    assert.equal(socket.last('input').event.text, 'a')
  } finally {
    harness.restore()
  }
})

test(`primary+W closes the sidebar tab through the seat action instead of the window [${label}]`, async () => {
  const harness = createSidebarHarness({ platform: host })
  try {
    let closed = 0
    harness.renderSidebar('session-a', { actions: { close() { closed += 1 } } })
    const socket = harness.sockets[0]
    await socket.fire('open')
    const keyboard = findType(harness.renderSidebar('session-a', { actions: { close() { closed += 1 } } }).tree, 'textarea')
    let propagated = false
    keyboard.props.onKeyDown({
      code: 'KeyW', key: 'w', ...primary, preventDefault() {}, stopPropagation() { propagated = true },
    })
    assert.equal(propagated, true)
    assert.equal(closed, 1, 'the chord closed the browser tab, not the DSH window')
    assert.equal(socket.types('reload').length, 0)
  } finally {
    harness.restore()
  }
})
}

test('the floating window never intercepts a chord (behaviour is byte-for-byte the old one)', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    // The socket exists only after the overlay renders; the effect attaches the viewer.
    const [{ tree }] = harness.renderOverlay()
    const socket = harness.sockets[0]
    await socket.fire('open')
    // Identity first: without a Host `status` the input envelope would be rejected,
    // which is a different assertion than the one this test makes.
    await socket.fire('message', { data: JSON.stringify({
      type: 'status', sessionId: 'session-a', ready: true, targetId: 'target-session-a', generation: 1,
    }) })
    const keyboard = findType(harness.renderOverlay()[0].tree, 'textarea')
    let propagated = false
    let defaulted = false
    keyboard.props.onKeyDown({
      code: 'KeyR', key: 'r', metaKey: true,
      preventDefault() { defaulted = true }, stopPropagation() { propagated = true },
    })
    assert.equal(propagated, false, 'the window must keep letting chords reach the shell')
    // The chord is still forwarded to the page as a key event, exactly as before.
    assert.equal(defaulted, true, 'printable-with-meta keys were already prevented in the old behaviour')
    const input = harness.sockets[0].last('input')
    assert.equal(input.event.kind, 'key')
    assert.equal(input.event.key, 'r')
  } finally {
    harness.restore()
  }
})

test('the body binds its reload to the seat so page.refresh is not blocked on the desktop branch', () => {
  const harness = createSidebarHarness()
  try {
    const bound = []
    const actions = {
      bindCommands(commands) {
        bound.push(commands)
        return () => bound.splice(bound.indexOf(commands), 1)
      },
      close() {},
    }
    harness.renderSidebar('session-a', { actions })
    assert.equal(bound.length, 1, 'the body registered its page commands')
    assert.equal(typeof bound[0].refresh, 'function', 'page.refresh needs a bound refresh to run')
    bound[0].refresh()
    assert.deepEqual(harness.sockets[0].last('reload'), { type: 'reload' })
    // Without a binding the shell answers `blocked: noRefresh`; a foreign tab must not
    // steal ours by omitting it.
    const bare = createSidebarHarness()
    try {
      const seen = []
      bare.renderSidebar('session-b', { actions: { bindCommands: commands => { seen.push(commands); return () => {} }, close() {} } })
      assert.equal(seen[0].refresh !== undefined, true)
    } finally {
      bare.restore()
    }
  } finally {
    harness.restore()
  }
})
