import vm from 'node:vm'
import { sourceArtifact } from './helpers.mjs'

/**
 * Everything the right Sidebar hands a tab body that the floating-window harness
 * never needed: `ctx.inject`, `sidebarRight`, `sidebarRightTabs`, and the keyed
 * seat that binds `useTabInfo`. The canvas, rAF queue and socket are the shapes
 * the existing tests already trust, so the two presentations are compared on the
 * same footing.
 */

/**
 * The Sidebar surface needs a Context the floating-window harness never built:
 * `ctx.inject`, `sidebarRight`, `sidebarRightTabs`, and a keyed seat that hands a
 * body its `useTabInfo`. Everything else (the fake canvas, the rAF queue, the
 * socket) is the same shape the existing tests already rely on.
 */
export class FakeSocket {
  constructor(sessionId = null) {
    this.listeners = new Map()
    this.sent = []
    this.readyState = 1
    this.closed = false
    this.boundSessionId = sessionId
  }
  addEventListener(name, listener) {
    const list = this.listeners.get(name) ?? []
    list.push(listener)
    this.listeners.set(name, list)
  }
  send(text) {
    const message = JSON.parse(text)
    if (message.type === 'hello' && this.boundSessionId === null) this.boundSessionId = message.sessionId
    this.sent.push(message)
  }
  close() { this.closed = true; this.readyState = 3 }
  fire(name, event = {}) {
    return Promise.all((this.listeners.get(name) ?? []).map(listener => listener(event)))
  }
  types(type) { return this.sent.filter(message => message.type === type) }
  last(type) { return this.sent.filter(message => message.type === type).at(-1) }
}

function fakeNode(type) {
  const attributes = new Map()
  return {
    type,
    style: {},
    width: 800,
    height: 600,
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0 } },
    paints: 0,
    getContext() {
      const node = this
      return {
        setTransform() {}, clearRect() {}, fillRect() {}, drawImage() { node.paints += 1 }, save() {}, restore() {},
        translate() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() {}, closePath() {},
      }
    },
    setAttribute(name, value) { attributes.set(name, String(value)) },
    removeAttribute(name) { attributes.delete(name) },
    hasPointerCapture() { return false },
    setPointerCapture() {},
    releasePointerCapture() {},
    focus() {},
    contains() { return false },
    addEventListener() {},
    removeEventListener() {},
    remove() {},
    closest() { return null },
  }
}

function sameDeps(previous, next) {
  if (!previous || !next || previous.length !== next.length) return false
  return previous.every((value, index) => Object.is(value, next[index]))
}

function attachRefs(value, refs = new WeakMap()) {
  if (Array.isArray(value)) {
    for (const child of value) attachRefs(child, refs)
    return
  }
  if (!value || typeof value !== 'object') return
  if (value.props?.ref && typeof value.props.ref === 'object') {
    if (!refs.get(value.props.ref)) refs.set(value.props.ref, fakeNode(typeof value.type === 'string' ? value.type : 'component'))
    value.props.ref.current = refs.get(value.props.ref)
  }
  if (value.props?.children) attachRefs(value.props.children, refs)
}

/**
 * Boot the client artifact against a Context that carries the right Sidebar.
 * @param options - `{ sidebarRight, sidebarRightTabs, failSeat, visibilityState, viewport }`.
 * @returns the harness: sockets, store, registry, seat handles and render helpers.
 */
export function createSidebarHarness(options = {}) {
  const previous = {}
  for (const key of [
    'window', 'document', 'localStorage', 'HTMLElement', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'createImageBitmap',
  ]) previous[key] = globalThis[key]
  // `platform` lets a test state which HOST the body is pretending to run on.
  // The body derives `primary` from navigator.platform (see macHost() in
  // client.js), so on a Linux runner a Meta-based chord is correctly "not a
  // conflict" — which made the chord tests pass on macOS and fail on ubuntu
  // (run 49089103460: ubuntu-24.04 legs red at tests/sidebar-keyboard.test.mjs
  // :104 and :131). Defaults to `macos` so existing macOS-authored tests are
  // unchanged, and a test that exercises the other branch asks for it
  // explicitly instead of inheriting whatever OS the runner happens to be.
  previous.navigator = globalThis.navigator
  const platform = options.platform ?? 'macos'
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      platform: platform === 'macos' ? 'MacIntel' : 'Linux x86_64',
      userAgent: platform === 'macos' ? 'Macintosh' : 'X11; Linux x86_64',
    },
    configurable: true,
    writable: true,
  })

  const viewport = options.viewport ?? { width: 1320, height: 810 }
  const visibilityState = options.visibilityState ?? 'visible'
  const storageValues = new Map()
  const sockets = []
  const raf = new Map()
  let rafSequence = 0
  const requestAnimationFrame = callback => { rafSequence += 1; raf.set(rafSequence, callback); return rafSequence }
  const cancelAnimationFrame = id => raf.delete(id)

  globalThis.window = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    devicePixelRatio: 1,
    screen: { availWidth: viewport.width, availHeight: viewport.height },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame,
    cancelAnimationFrame,
    open() { throw new Error('window.open must not be called') },
  }
  const documentListeners = new Map()
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    visibilityState,
    hidden: visibilityState === 'hidden',
    addEventListener(name, listener) {
      const list = documentListeners.get(name) ?? []
      list.push(listener)
      documentListeners.set(name, list)
    },
    removeEventListener(name, listener) {
      documentListeners.set(name, (documentListeners.get(name) ?? []).filter(candidate => candidate !== listener))
    },
    createElement() { return fakeNode('style') },
    querySelector() { return null },
    querySelectorAll() { return [] },
    head: { appendChild() {} },
  }
  globalThis.localStorage = {
    getItem: key => storageValues.get(key) ?? null,
    setItem: (key, value) => { storageValues.set(key, String(value)) },
    removeItem: key => { storageValues.delete(key) },
  }
  globalThis.HTMLElement = class { focus() {} }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
  globalThis.requestAnimationFrame = requestAnimationFrame
  globalThis.cancelAnimationFrame = cancelAnimationFrame
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.createImageBitmap = async () => ({ width: 1280, height: 800, close() {} })

  let definition
  globalThis.window.__ModuleLoader__ = { load(value) { definition = value } }
  vm.runInThisContext(sourceArtifact(), { filename: 'agent-browser-sidebar-source.js' })

  const hookStates = new Map()
  let currentHooks = null
  const React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } } },
    useState(initial) {
      const hooks = currentHooks
      const index = hooks.index++
      if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial
      return [hooks.values[index], value => {
        hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value
      }]
    },
    useRef(initial) {
      const hooks = currentHooks
      const index = hooks.index++
      if (!(index in hooks.values)) hooks.values[index] = { current: initial }
      return hooks.values[index]
    },
    useCallback(callback, deps) {
      const hooks = currentHooks
      const index = hooks.index++
      const before = hooks.values[index]
      if (!before || !sameDeps(before.deps, deps)) hooks.values[index] = { deps, callback }
      return hooks.values[index].callback
    },
    useMemo(factory, deps) {
      const hooks = currentHooks
      const index = hooks.index++
      const before = hooks.values[index]
      if (!before || !sameDeps(before.deps, deps)) hooks.values[index] = { deps, value: factory() }
      return hooks.values[index].value
    },
    useEffect(effect, deps) {
      const hooks = currentHooks
      const index = hooks.index++
      const before = hooks.values[index]
      if (!before || !deps || !sameDeps(before.deps, deps)) {
        hooks.pendingEffects.push(() => {
          before?.cleanup?.()
          const cleanup = effect()
          hooks.values[index] = { deps, cleanup }
        })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      subscribe(() => {})
      return getSnapshot()
    },
  }

  const cleanups = []
  const registrations = new Map()
  const seatRegistrations = []
  const openedTabs = []
  const sidebarRight = options.sidebarRight ?? {
    openTabIn(sessionId, kind, tabOptions) { openedTabs.push({ sessionId, kind, ...tabOptions }) },
  }
  const sidebarRightTabs = options.sidebarRightTabs ?? {
    registered: [],
    register(definitionValue) {
      if (this.registered.some(entry => entry.id === definitionValue.id)) {
        throw new Error(`sidebarRight: tab type id "${definitionValue.id}" is already registered`)
      }
      this.registered.push(definitionValue)
      return () => {
        const index = this.registered.indexOf(definitionValue)
        if (index >= 0) this.registered.splice(index, 1)
      }
    },
  }
  const ctx = {
    locale: { bind() { return key => key }, register() {} },
    connection: {
      openWebSocket() {
        const socket = new FakeSocket()
        sockets.push(socket)
        return socket
      },
    },
    effect(effect) {
      const cleanup = effect()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    },
    ...(options.services === false ? {} : {
      inject(deps, callback) {
        for (const dep of deps) {
          if (this[dep] === undefined) throw new Error(`missing service ${dep}`)
        }
        callback(this)
      },
      sidebarRight,
      sidebarRightTabs,
    }),
    slots: {
      inject(name, register) {
        if (name === 'sidebar.right.pane.tab' && options.failSeat === 'body') throw new Error('seat refused the body')
        if (name === 'sidebar.right.pane.tab.title' && options.failSeat === 'title') throw new Error('seat refused the title')
        register()
        return () => {}
      },
      register(registration, component) {
        if (registration.key !== undefined) {
          if (options.failSeat === 'register') throw new Error('seat refused the registration')
          seatRegistrations.push({ ...registration, component })
          return registration
        }
        registrations.set(registration.id, { ...registration, component })
        return registration
      },
    },
  }
  const plugin = definition.factory(() => React)
  plugin.apply(ctx)

  const overlay = registrations.get('agent-browser.window')
  const dock = registrations.get('agent-browser.toggle')
  const reveal = registrations.get('agent-browser.reveal-listener')
  const body = seatRegistrations.find(entry => entry.name === 'sidebar.right.pane.tab')
  const title = seatRegistrations.find(entry => entry.name === 'sidebar.right.pane.tab.title')
  const store = overlay.inject().store

  function renderComponent(component, props, instanceKey) {
    const hooks = hookStates.get(instanceKey) ?? { index: 0, values: [], pendingEffects: [] }
    hookStates.set(instanceKey, hooks)
    hooks.index = 0
    hooks.pendingEffects = []
    currentHooks = hooks
    const tree = component(props)
    currentHooks = null
    for (const effect of hooks.pendingEffects) effect()
    attachRefs(tree)
    return tree
  }

  const renderOverlay = () => {
    const tree = renderComponent(overlay.component, { ...overlay.inject(), t: key => key }, 'overlay')
    if (!tree) return []
    const elements = tree.type === React.Fragment ? tree.props.children.flat(Infinity).filter(Boolean) : [tree]
    return elements.map(element => ({ element, tree: renderComponent(element.type, element.props, `window:${element.props.sessionId}`) }))
  }

  /**
   * Mount one Sidebar tab body the way the seat does.
   * @param sessionId - Session the tab belongs to.
   * @param tabPatch - overrides for the live tab information.
   * @param instanceKey - render identity so a re-render keeps its hook state.
   */
  const controllers = new Map()
  const renderSidebar = (sessionId, tabPatch = {}, instanceKey = `sidebar:${sessionId}`) => {
    // One occurrence per key: a re-render of the same tab must keep the same
    // signal, exactly as the Dockkit occurrence outlives a repaint.
    let controller = controllers.get(instanceKey)
    if (controller === undefined) {
      controller = new AbortController()
      controllers.set(instanceKey, controller)
    }
    const tab = {
      id: `tab-${sessionId}`,
      kind: 'agent-browser',
      title: 'Agent Browser',
      visible: true,
      signal: controller.signal,
      navigation: { address: `sidebar://agent-browser`, params: undefined, revision: 0 },
      actions: { close() {}, openTab() {}, openResource() {}, bindCommands: () => () => {} },
      ...tabPatch,
    }
    const props = {
      sessionId,
      ...body.inject(sessionId, {}),
      t: key => key,
      useTabInfo: () => ({
        sidebar: { expanded: true, fullscreen: false },
        panel: { id: 'pane-1', isFloating: false },
        tab,
      }),
    }
    const tree = renderComponent(body.component, props, instanceKey)
    return { tree, tab, controller, props }
  }

  const renderSidebarTitle = sessionId => {
    const tab = { id: `tab-${sessionId}`, sessionId, title: 'Agent Browser', visible: true }
    return renderComponent(title.component, {
      sessionId,
      ...title.inject(sessionId, {}),
      t: key => key,
      useTabInfo: () => ({ sidebar: {}, panel: {}, tab }),
    }, `sidebar-title:${sessionId}`)
  }

  const renderDock = sessionId => renderComponent(dock.component, { ...dock.inject(), sessionId, t: key => key, useSessions: () => undefined }, `dock:${sessionId}`)
  const renderReveal = sessionId => renderComponent(reveal.component, { ...reveal.inject(), sessionId }, `reveal:${sessionId}`)
  /**
   * Unmount one rendered instance the way React would: run its effect cleanups
   * and forget its hook state. Without this, a shell that stops rendering would
   * keep a viewer the real page has already released.
   * @param instanceKey - the key passed to the renderer.
   */
  const unmount = instanceKey => {
    const hooks = hookStates.get(instanceKey)
    if (!hooks) return false
    for (const value of hooks.values) {
      if (value && typeof value.cleanup === 'function') {
        value.cleanup()
        value.cleanup = null
      }
    }
    hookStates.delete(instanceKey)
    return true
  }
  const flushRaf = () => {
    const callbacks = [...raf.values()]
    raf.clear()
    for (const callback of callbacks) callback(performance.now())
  }
  const setVisibility = value => {
    document.visibilityState = value
    document.hidden = value === 'hidden'
    for (const listener of documentListeners.get('visibilitychange') ?? []) listener()
  }
  const restore = () => {
    for (const cleanup of cleanups.reverse()) cleanup?.()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      // `navigator` is a getter-only accessor on Node's globalThis, so it is
      // restored by re-defining the property instead of assigning to it.
      else if (key === 'navigator') Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
      else globalThis[key] = value
    }
  }

  return {
    ctx,
    store,
    sockets,
    openedTabs,
    sidebarRight,
    sidebarRightTabs,
    overlay,
    dock,
    body,
    title,
    seatRegistrations,
    renderOverlay,
    renderSidebar,
    renderSidebarTitle,
    renderDock,
    renderReveal,
    flushRaf,
    unmount,
    setVisibility,
    restore,
    socketFor: sessionId => sockets.find(socket => socket.boundSessionId === sessionId),
    openFloatTab: () => openedTabs.filter(entry => entry.kind === 'agent-browser'),
  }
}

export function findByClass(tree, className) {
  const walk = value => {
    if (Array.isArray(value)) {
      for (const child of value) {
        const found = walk(child)
        if (found) return found
      }
      return null
    }
    if (!value || typeof value !== 'object') return null
    if (value.props?.className === className) return value
    return walk(value.props?.children)
  }
  return walk(tree)
}

export function textOf(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return ''
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join(' ')
  if (typeof value === 'object') return textOf(value.props?.children)
  return String(value)
}

export function statusMessage(sessionId, patch = {}) {
  return {
    type: 'status',
    sessionId,
    url: 'https://example.com/start',
    title: 'Example',
    ready: true,
    control: 'agent',
    targetId: `target-${sessionId}`,
    generation: 1,
    ...patch,
  }
}

export function frameMessage(sessionId, patch = {}) {
  return {
    type: 'frame',
    sessionId,
    frameId: `frame-${sessionId}`,
    mime: 'image/jpeg',
    data: 'aGVsbG8=',
    metadata: { viewport: { width: 1280, height: 800 }, targetId: `target-${sessionId}`, generation: 1, cursor: 'default' },
    ...patch,
  }
}

export function findType(node, type) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findType(child, type)
      if (found) return found
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (node.type === type) return node
  return findType(node.props?.children, type)
}

export function findByRole(node, role) {
  return findElementBy(node, value => value.props?.role === role)
}

export function findElementBy(node, predicate) {
  if (Array.isArray(node)) return node.map(child => findElementBy(child, predicate)).find(Boolean) ?? null
  if (!node || typeof node !== 'object') return null
  if (predicate(node)) return node
  return findElementBy(node.props?.children, predicate)
}

export function findByText(node, key) {
  return findElementBy(node, value => value.type === 'button' && (value.props?.['aria-label'] === key || textOf(value) === key))
}

