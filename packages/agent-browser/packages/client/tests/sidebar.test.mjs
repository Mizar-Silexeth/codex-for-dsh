import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SIDEBAR_TAB_ID,
  SIDEBAR_TAB_KIND,
  composeViewerActive,
  createRuntimeRegistry,
  createWindowStore,
  installSidebarSeats,
  mergeViewerStates,
  openAgentBrowser,
  pickOpenTarget,
  sidebarTabDefinition,
} from '../index.js'
import {
  FakeSocket,
  createSidebarHarness,
  findByClass,
  findByRole,
  findByText,
  findType,
  frameMessage,
  statusMessage,
  textOf,
} from './sidebar-harness.mjs'

test('sidebar tab type registers its own kind and never claims the builtin browser kind', () => {
  assert.equal(SIDEBAR_TAB_ID, 'codex-for-dsh-agent-browser')
  assert.equal(SIDEBAR_TAB_KIND, 'agent-browser')
  assert.notEqual(SIDEBAR_TAB_KIND, 'browser')
  const harness = createSidebarHarness()
  try {
    const [definition] = harness.sidebarRightTabs.registered
    assert.equal(definition.id, SIDEBAR_TAB_ID)
    assert.equal(definition.kind, SIDEBAR_TAB_KIND)
    assert.equal(definition.multiple, true)
    assert.equal(definition.keepMounted, true)
    assert.equal(definition.priority, 'extension')
    assert.equal(definition.title('sidebar://agent-browser'), 'tabType')
  } finally {
    harness.restore()
  }
})

test('sidebar body and title register under the definition id in the keyed seats', () => {
  const harness = createSidebarHarness()
  try {
    const seats = harness.seatRegistrations.map(entry => `${entry.name}#${entry.key}`)
    assert.deepEqual(seats, [
      `sidebar.right.pane.tab#${SIDEBAR_TAB_ID}`,
      `sidebar.right.pane.tab.title#${SIDEBAR_TAB_ID}`,
    ])
    assert.equal(harness.body.locale, 'agentBrowser')
    const injected = harness.body.inject('session-a', {})
    assert.equal(injected.store, harness.store)
    assert.equal(typeof injected.registry.acquire, 'function')
    assert.equal(typeof injected.openFloat, 'function')
  } finally {
    harness.restore()
  }
})

test('a sidebar seat that throws cannot take the floating window down with it', () => {
  const harness = createSidebarHarness({ failSeat: 'register' })
  try {
    assert.equal(harness.body, undefined, 'the failing seat contributed no body')
    // The overlay is still mounted, opens, and owns exactly one socket.
    harness.store.open('session-a')
    const rendered = harness.renderOverlay()
    assert.equal(rendered.length, 1)
    assert.equal(harness.sockets.length, 1)
    assert.equal(rendered[0].tree.type, 'section')
  } finally {
    harness.restore()
  }
})

test('a Context without the sidebar services still mounts the floating window', async () => {
  const harness = createSidebarHarness({ services: false })
  try {
    assert.equal(harness.body, undefined, 'no seat was contributed without the services')
    assert.equal(harness.title, undefined)
    harness.store.open('session-a')
    const rendered = harness.renderOverlay()
    assert.equal(rendered.length, 1)
    await harness.sockets[0].fire('open')
    assert.deepEqual(harness.sockets[0].last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
    // And a reveal with no sidebar service lands on the window, as it always did.
    harness.renderReveal('session-a')
    assert.equal(harness.openFloatTab().length, 0)
  } finally {
    harness.restore()
  }
})

test('open destination: pinned band wins, then an open window, then the sidebar', () => {
  assert.equal(pickOpenTarget({ pinned: 'float', sidebarAvailable: true, sidebarMounted: true }), 'float')
  assert.equal(pickOpenTarget({ pinned: 'sidebar', floatVisible: true, sidebarAvailable: true }), 'sidebar')
  assert.equal(pickOpenTarget({ floatVisible: true, sidebarAvailable: true }), 'float')
  assert.equal(pickOpenTarget({ sidebarMounted: true, sidebarAvailable: true }), 'sidebar')
  assert.equal(pickOpenTarget({ sidebarAvailable: true }), 'sidebar')
  // No sidebar at all: the historical behaviour, an in-app window.
  assert.equal(pickOpenTarget({ sidebarAvailable: false }), 'float')
  assert.equal(pickOpenTarget({ sidebarAvailable: false, sidebarMounted: true }), 'float')
  assert.equal(pickOpenTarget({}), 'float')
})

test('open destination is executed, and a refusing sidebar degrades to the window', () => {
  const harness = createSidebarHarness()
  try {
    // Nothing open yet: the agent reveal opens the Sidebar tab.
    assert.equal(openAgentBrowser({
      store: harness.store,
      sidebarRight: harness.sidebarRight,
      sessionId: 'session-a',
      url: 'https://example.com/start',
    }), 'sidebar')
    assert.deepEqual(harness.openFloatTab(), [{ sessionId: 'session-a', kind: 'agent-browser', params: { url: 'https://example.com/start' } }])
    assert.equal(harness.store.getSnapshot().sessions['session-a'], undefined, 'a Sidebar-only reveal must not open the window')

    // A window already on screen is revealed instead of opening a second surface.
    harness.store.open('session-b')
    assert.equal(openAgentBrowser({ store: harness.store, sidebarRight: harness.sidebarRight, sessionId: 'session-b' }), 'float')

    // A Sidebar that refuses the open falls back to the window.
    const refusing = { openTabIn() { throw new Error('no room') } }
    assert.equal(openAgentBrowser({ store: harness.store, sidebarRight: refusing, sessionId: 'session-c' }), 'float')
    assert.equal(harness.store.getSnapshot().sessions['session-c'].open, true)

    // Without the service at all the behaviour is exactly the historical one.
    assert.equal(openAgentBrowser({ store: harness.store, sessionId: 'session-d' }), 'float')
    assert.equal(harness.store.getSnapshot().sessions['session-d'].open, true)
  } finally {
    harness.restore()
  }
})

test('viewer gate combines minimize, document visibility and tab visibility', () => {
  assert.equal(composeViewerActive({}), true)
  assert.equal(composeViewerActive({ minimized: true }), false)
  assert.equal(composeViewerActive({ documentVisible: false }), false)
  assert.equal(composeViewerActive({ tabVisible: false }), false)
  assert.equal(composeViewerActive({ minimized: true, tabVisible: false }), false)
  // An absent source never hides a viewer on its own.
  assert.equal(composeViewerActive({ minimized: false, documentVisible: true, tabVisible: true }), true)
})

test('frame stream follows the union of viewers and the socket follows their presence', () => {
  assert.deepEqual(mergeViewerStates([]), { attached: false, visible: false })
  assert.deepEqual(mergeViewerStates([{ visible: false }]), { attached: true, visible: false })
  assert.deepEqual(mergeViewerStates([{ visible: false }, { visible: true }]), { attached: true, visible: true })
  assert.deepEqual(mergeViewerStates([null, { visible: false }]), { attached: true, visible: false })
})

test('one Session keeps one socket while both presentations attach', () => {
  let opened = 0
  const sockets = []
  const registry = createRuntimeRegistry({
    store: createWindowStore({ storage: null, getViewport: () => ({ width: 1200, height: 900 }) }),
    openWebSocket: () => { opened += 1; const socket = new FakeSocket(); sockets.push(socket); return socket },
  })
  const first = registry.acquire('session-a')
  const second = registry.acquire('session-a')
  assert.equal(first, second, 'the registry hands one runtime to both callers')
  assert.equal(opened, 0, 'acquiring alone opens nothing')
  const floatViewer = first.attachViewer('float', true)
  assert.equal(opened, 1)
  first.attachViewer('sidebar', false)
  assert.equal(opened, 1, 'a second viewer reuses the socket')
  assert.equal(first.viewerCount, 2)
  assert.equal(first.wantsFrames(), true, 'one visible viewer keeps frames flowing')
  first.setViewerVisible(floatViewer, false)
  assert.equal(first.wantsFrames(), false)
  const hello = sockets[0].last('hello')
  assert.deepEqual(hello, { type: 'hello', sessionId: 'session-a', receiveFrames: false })
  first.detachViewer(floatViewer)
  assert.equal(sockets[0].closed, false, 'the remaining viewer still holds the socket')
  first.detachViewer('sidebar:2')
  assert.equal(sockets[0].closed, true, 'the last detach closes the socket')
  assert.equal(registry.peek('session-a'), undefined, 'an empty runtime leaves the table')
  registry.disposeAll()
})

test('the sidebar tab streams, paints and inputs over the window socket', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    const [floating] = harness.renderOverlay()
    const mounted = harness.renderSidebar('session-a')
    assert.equal(harness.sockets.length, 1, 'two presentations, one socket')
    const socket = harness.sockets[0]
    await socket.fire('open')
    assert.deepEqual(socket.last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a')) })
    await socket.fire('message', { data: JSON.stringify(frameMessage('session-a')) })
    harness.flushRaf()
    const sidebarCanvas = findByClass(mounted.tree, 'ab-sidebar-canvas')
    const windowCanvas = findByClass(floating.tree, 'ab-agent-browser-canvas')
    assert.ok(sidebarCanvas?.props?.ref?.current.paints > 0, 'the sidebar canvas painted')
    assert.ok(windowCanvas?.props?.ref?.current.paints > 0, 'the floating canvas painted')
    assert.ok(socket.last('frameAck'), 'the frame was acknowledged once')
    // User input from the Sidebar carries the Host identity and takes control.
    const target = sidebarCanvas.props.ref.current
    sidebarCanvas.props.onPointerDown({
      button: 0, buttons: 1, detail: 1, pointerId: 1, clientX: 40, clientY: 60,
      currentTarget: target, preventDefault() {}, setPointerCapture() {}, hasPointerCapture() { return false },
    })
    const input = socket.last('input')
    assert.equal(input.targetId, 'target-session-a')
    assert.equal(input.generation, 1)
    assert.equal(input.event.kind, 'mouse')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].control, 'user')
  } finally {
    harness.restore()
  }
})

test('a hidden sidebar pauses the frames while the visible window keeps them', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    harness.renderOverlay()
    harness.renderSidebar('session-a', { visible: false })
    const socket = harness.sockets[0]
    await socket.fire('open')
    assert.deepEqual(socket.last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
    socket.sent.length = 0
    // Collapsing the column hides the tab; the window still wants frames.
    harness.renderSidebar('session-a', { visible: false })
    assert.deepEqual(socket.sent, [])
    // Hiding the sidebar but showing the tab again must not stall either.
    const { controller } = harness.renderSidebar('session-a', { visible: true })
    assert.equal(controller.signal.aborted, false)
    assert.deepEqual(socket.last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
  } finally {
    harness.restore()
  }
})

test('document visibility pauses both presentations and resumes the union', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    harness.renderOverlay()
    harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    socket.sent.length = 0
    harness.setVisibility('hidden')
    harness.renderOverlay()
    harness.renderSidebar('session-a')
    assert.deepEqual(socket.last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: false })
    socket.sent.length = 0
    harness.setVisibility('visible')
    harness.renderOverlay()
    harness.renderSidebar('session-a')
    assert.deepEqual(socket.last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
  } finally {
    harness.restore()
  }
})

test('minimizing the window leaves an open sidebar tab streaming', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    harness.renderOverlay()
    harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    harness.store.toggleMinimize('session-a')
    harness.renderOverlay()
    harness.renderSidebar('session-a')
    assert.equal(socket.closed, false, 'the sidebar still holds the socket')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, true)
    assert.deepEqual(socket.last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { title: 'After minimize' })) })
    assert.equal(harness.store.getSnapshot().sessions['session-a'].status.title, 'After minimize')
  } finally {
    harness.restore()
  }
})

test('an aborted tab occurrence stops its viewer and releases a lone socket', async () => {
  const harness = createSidebarHarness()
  try {
    const mounted = harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    assert.equal(mounted.controller.signal.aborted, false)
    mounted.controller.abort()
    harness.renderSidebar('session-a')
    assert.equal(socket.closed, true, 'with no other surface the socket is released')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, false)
    // Closing the window must not idle a Session the sidebar still shows.
    harness.store.open('session-b')
    harness.renderOverlay()
    const second = harness.renderSidebar('session-b')
    const betaSocket = harness.sockets.at(-1)
    await betaSocket.fire('open')
    harness.store.close('session-b')
    harness.renderOverlay()
    harness.unmount('window:session-b')
    assert.equal(betaSocket.closed, false, 'the window closed, the sidebar kept the socket')
    assert.equal(harness.store.getSnapshot().sessions['session-b'].status.kind, 'connecting')
    second.controller.abort()
    harness.renderSidebar('session-b')
    assert.equal(betaSocket.closed, true)
  } finally {
    harness.restore()
  }
})

test('stale-identity frames stay dropped and a live frame drives the sidebar title', async () => {
  const harness = createSidebarHarness()
  try {
    const mounted = harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { ready: false, generation: 2, targetId: 'target-2' })) })
    await socket.fire('message', { data: JSON.stringify(frameMessage('session-a', {
      frameId: 'stale', metadata: { viewport: { width: 1280, height: 800 }, targetId: 'target-1', generation: 1 },
    })) })
    assert.equal(harness.store.getSnapshot().sessions['session-a'].status.kind, 'connecting')
    assert.ok(socket.types('frameAck').some(message => message.frameId === 'stale'))
    await socket.fire('message', { data: JSON.stringify(frameMessage('session-a', {
      frameId: 'fresh', metadata: { viewport: { width: 1280, height: 800 }, targetId: 'target-2', generation: 2 },
    })) })
    assert.equal(harness.store.getSnapshot().sessions['session-a'].status.kind, 'ready')
    const title = harness.renderSidebarTitle('session-a')
    assert.equal(textOf(title), 'Example')
    assert.ok(findByClass(mounted.tree, 'ab-sidebar-canvas'))
  } finally {
    harness.restore()
  }
})

test('installSidebarSeats declines a colliding id instead of throwing into the caller', () => {
  const harness = createSidebarHarness()
  try {
    const store = harness.store
    const registry = harness.body.inject('session-a', {}).registry
    const sidebar = { service: harness.sidebarRight, error: null }
    const scope = {
      effect: harness.ctx.effect,
      slots: harness.ctx.slots,
      sidebarRight: harness.sidebarRight,
      sidebarRightTabs: harness.sidebarRightTabs,
    }
    const seatsBefore = harness.seatRegistrations.length
    // The id is already held by the first install, so the type refuses and the
    // seats behind it are never contributed: no half-wired surface.
    assert.equal(installSidebarSeats(scope, { store, registry, t: key => key, sidebar }), false)
    assert.match(String(sidebar.error), /already registered/u)
    assert.equal(harness.seatRegistrations.length, seatsBefore, 'a refused type contributes no seat')
    // The first registration is untouched.
    assert.equal(harness.sidebarRightTabs.registered.length, 1)
  } finally {
    harness.restore()
  }
})

test('a body seat that refuses leaves no sidebar surface advertised to the shell', () => {
  const harness = createSidebarHarness({ failSeat: 'register' })
  try {
    // The nested context pins availability on the body, so the flag stays down and
    // the floating window shows no dead dock control.
    assert.equal(harness.store.getSnapshot().sidebarAvailable, false)
    assert.ok(harness.sidebarRightTabs.registered.length === 1, 'the type itself still registered; only the body failed')
    harness.store.open('session-a')
    const [{ tree }] = harness.renderOverlay()
    const found = []
    const walk = node => {
      if (!node || typeof node !== 'object') return
      if (node.props?.['data-agent-browser-dock-sidebar']) found.push(node)
      for (const child of [].concat(node.props?.children ?? [])) walk(child)
    }
    walk(tree)
    assert.equal(found.length, 0)
    // And a reveal still lands on the window: a type whose body seat refused can be
    // opened as a tab, but the column would have nothing to draw in it.
    assert.equal(openAgentBrowser({ store: harness.store, sidebarRight: harness.sidebarRight, sessionId: 'session-a' }), 'float')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].open, true)
  } finally {
    harness.restore()
  }
})

test('a floating window and a sidebar tab share one store subscription per Session', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    const [floating] = harness.renderOverlay()
    const mounted = harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { url: 'https://example.com/two', title: 'Two views' })) })
    const afterStatus = harness.renderOverlay()
    const afterSidebar = harness.renderSidebar('session-a')
    assert.match(textOf(findByClass(afterStatus[0].tree, 'ab-agent-browser-summary')), /https:\/\/example\.com\/two/)
    assert.match(textOf(findByClass(afterSidebar.tree, 'ab-sidebar-summary')), /Two views/)
    assert.equal(floating.tree.props.style.width === undefined, false)
    assert.ok(mounted.tree.props.className === 'ab-sidebar-root')
  } finally {
    harness.restore()
  }
})

test('the floating window shows the sidebar dock control only when the sidebar resolved', () => {
  const withSidebar = createSidebarHarness()
  try {
    withSidebar.store.open('session-a')
    const [{ tree }] = withSidebar.renderOverlay()
    const dock = findByClass(tree, 'ab-agent-browser-button')
    assert.ok(withSidebar.store.getSnapshot().sidebarAvailable, 'the nested context reported the surface')
    const buttons = []
    const walk = node => {
      if (!node || typeof node !== 'object') return
      if (node.props?.['data-agent-browser-dock-sidebar']) buttons.push(node)
      for (const child of [].concat(node.props?.children ?? [])) walk(child)
    }
    walk(tree)
    assert.equal(buttons.length, 1, 'the window carries one dock-to-sidebar control')
    assert.equal(dock.props['aria-label'], 'back')
    buttons[0].props.onClick()
    assert.equal(withSidebar.store.getSnapshot().sessions['session-a'].dock, 'sidebar')
    assert.deepEqual(withSidebar.openFloatTab(), [{ sessionId: 'session-a', kind: 'agent-browser' }])
  } finally {
    withSidebar.restore()
  }
  const withoutSidebar = createSidebarHarness({ services: false })
  try {
    withoutSidebar.store.open('session-a')
    const [{ tree }] = withoutSidebar.renderOverlay()
    assert.equal(withoutSidebar.store.getSnapshot().sidebarAvailable, false)
    const found = []
    const walk = node => {
      if (!node || typeof node !== 'object') return
      if (node.props?.['data-agent-browser-dock-sidebar']) found.push(node)
      for (const child of [].concat(node.props?.children ?? [])) walk(child)
    }
    walk(tree)
    assert.equal(found.length, 0, 'no dead control when the sidebar is absent')
  } finally {
    withoutSidebar.restore()
  }
})

test('the sidebar body and the floating window write the same per-Session store cell', async () => {
  const harness = createSidebarHarness()
  try {
    harness.store.open('session-a')
    harness.renderOverlay()
    harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', {
      url: 'https://example.com/shared', title: 'Shared page', sessionTitle: 'Shared session', ready: true,
    })) })
    const state = harness.store.getSnapshot().sessions['session-a']
    assert.equal(state.status.url, 'https://example.com/shared')
    assert.equal(state.open, true)
    assert.equal(state.sidebar, true)
    assert.equal(state.status.title, 'Shared page')
    // Two subscribers, one store: dropping the sidebar's listener leaves the
    // window's view of the same cell intact.
    harness.unmount('sidebar:session-a')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, false)
    assert.equal(harness.store.getSnapshot().sessions['session-a'].open, true)
    assert.equal(harness.store.getSnapshot().sessions['session-a'].status.url, 'https://example.com/shared')
  } finally {
    harness.restore()
  }
})

test('two sidebar tabs share one band claim; aborting one keeps the other visible', () => {
  const harness = createSidebarHarness()
  try {
    const first = harness.renderSidebar('session-a', {}, 'sidebar:a1')
    const second = harness.renderSidebar('session-a', {}, 'sidebar:a2')
    assert.equal(harness.sockets.length, 1, 'two tabs, one socket')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, true)
    first.controller.abort()
    harness.renderSidebar('session-a', {}, 'sidebar:a1')
    // The aborted body released its own claim; the live tab still holds the band.
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, true)
    assert.equal(harness.sockets[0].closed, false)
    harness.unmount('sidebar:a1')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, true, 'the surviving tab still claims it')
    second.controller.abort()
    harness.renderSidebar('session-a', {}, 'sidebar:a2')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].sidebar, false, 'the last claim cleared the band')
    assert.equal(harness.sockets[0].closed, true)
  } finally {
    harness.restore()
  }
})

test('the sidebar drives dialog, address, keyboard and resume-agent through the shared socket', async () => {
  const harness = createSidebarHarness()
  try {
    const mounted = harness.renderSidebar('session-a')
    const socket = harness.sockets[0]
    await socket.fire('open')
    await socket.fire('message', { data: JSON.stringify(statusMessage('session-a', { ready: true, control: 'user' })) })

    // Resume agent from the Sidebar toolbar (re-render: the tree mounted above was
    // built before the Host said who holds control).
    let tree = harness.renderSidebar('session-a').tree
    const resume = findByText(tree, 'resumeAgent')
    assert.ok(resume, 'the sidebar offers resume-agent while the user holds control')
    resume.props.onClick()
    assert.equal(socket.last('resumeAgent').type, 'resumeAgent')
    assert.equal(harness.store.getSnapshot().sessions['session-a'].control, 'agent')

    // Address bar submits a normalized HTTP(S) navigation.
    tree = harness.renderSidebar('session-a').tree
    findType(tree, 'form').props.onSubmit({ preventDefault() {} })
    assert.deepEqual(socket.last('navigate'), { type: 'navigate', url: 'https://example.com/start' })

    // Keyboard text goes out as one text input event carrying the identity.
    const keyboard = findType(tree, 'textarea')
    keyboard.props.onKeyDown({ key: 'a', code: 'KeyA', preventDefault() {} })
    const input = socket.last('input')
    assert.equal(input.event.kind, 'text')
    assert.equal(input.event.text, 'a')
    assert.equal(input.generation, 1)

    // A Host dialog renders in the pane and answers over the same socket.
    await socket.fire('message', {
      data: JSON.stringify({ type: 'dialog', sessionId: 'session-a', dialog: { type: 'prompt', message: 'Name?', defaultValue: 'x' } }),
    })
    tree = harness.renderSidebar('session-a').tree
    assert.ok(findByRole(tree, 'alertdialog'), 'the sidebar rendered the page dialog')
    // The prompt field is controlled: typing into it is what the accept payload echoes.
    findByClass(tree, 'ab-sidebar-dialog-input').props.onChange({ target: { value: 'typed' } })
    tree = harness.renderSidebar('session-a').tree
    findByText(tree, 'accept').props.onClick()
    assert.deepEqual(socket.sent.at(-1), { type: 'dialog', sessionId: 'session-a', accept: true, promptText: 'typed' })
    assert.equal(harness.store.getSnapshot().sessions['session-a'].dialog, null)
    // Dismissing a later dialog sends accept:false and never carries prompt text.
    await socket.fire('message', {
      data: JSON.stringify({ type: 'dialog', sessionId: 'session-a', dialog: { type: 'confirm', message: 'Sure?' } }),
    })
    tree = harness.renderSidebar('session-a').tree
    findByText(tree, 'dismiss').props.onClick()
    assert.deepEqual(socket.sent.at(-1), { type: 'dialog', sessionId: 'session-a', accept: false })
  } finally {
    harness.restore()
  }
})

test('a hidden sidebar tab stops frames and a visible one resumes them', async () => {
  const harness = createSidebarHarness()
  try {
    const socketOf = () => harness.sockets[0]
    harness.renderSidebar('session-a', { visible: false }, 'sidebar:hidden')
    await socketOf().fire('open')
    assert.deepEqual(socketOf().last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: false })
    harness.renderSidebar('session-a', { visible: true }, 'sidebar:hidden')
    assert.deepEqual(socketOf().last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: true })
    harness.renderSidebar('session-a', { visible: false }, 'sidebar:hidden')
    assert.deepEqual(socketOf().last('hello'), { type: 'hello', sessionId: 'session-a', receiveFrames: false })
    // The socket itself never moved across hide and show.
    assert.equal(harness.sockets.length, 1)
  } finally {
    harness.restore()
  }
})
