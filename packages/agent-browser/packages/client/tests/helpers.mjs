import { readFileSync } from 'node:fs'
import vm from 'node:vm'

export class MemoryStorage {
  constructor() { this.values = new Map() }
  getItem(key) { return this.values.get(key) ?? null }
  setItem(key, value) { this.values.set(key, String(value)) }
  removeItem(key) { this.values.delete(key) }
}

export class FakeSocket {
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
    return Promise.all((this.listeners.get(name) ?? []).map(listener => listener(event)))
  }
}

export function sourceArtifact() {
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  return `(function () {\n'use strict';\n${source.replace(/^export /gm, '')}\n})();\n`
}

function sameDeps(previous, next) {
  if (!previous || !next || previous.length !== next.length) return false
  return previous.every((value, index) => Object.is(value, next[index]))
}

function fakeCanvasContext() {
  const target = {
    setTransform() {}, clearRect() {}, fillRect() {}, drawImage() {},
    save() {}, restore() {}, translate() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() {}, fill() {}, arc() {}, closePath() {},
  }
  return target
}

function fakeNode(type) {
  const attributes = new Map()
  return {
    type,
    style: {},
    attributes,
    width: 800,
    height: 600,
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0 } },
    getContext() { return fakeCanvasContext() },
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

function attachRefs(value, refs = new WeakMap()) {
  if (Array.isArray(value)) {
    for (const child of value) attachRefs(child, refs)
    return
  }
  if (!value || typeof value !== 'object') return
  if (value.props?.ref && typeof value.props.ref === 'object') {
    const type = typeof value.type === 'string' ? value.type : 'component'
    let node = refs.get(value.props.ref)
    if (!node) {
      node = fakeNode(type)
      refs.set(value.props.ref, node)
    }
    value.props.ref.current = node
  }
  if (value.props?.children) attachRefs(value.props.children, refs)
}

export function createClientHarness({ viewport = { width: 1320, height: 810 }, visibilityState = 'visible' } = {}) {
  const previous = {}
  for (const key of [
    'window', 'document', 'localStorage', 'HTMLElement', 'getComputedStyle',
    'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'createImageBitmap',
  ]) previous[key] = globalThis[key]

  const storage = new MemoryStorage()
  const sockets = []
  const raf = new Map()
  let rafSequence = 0
  const requestAnimationFrame = callback => {
    rafSequence += 1
    raf.set(rafSequence, callback)
    return rafSequence
  }
  const cancelAnimationFrame = id => raf.delete(id)
  const flushRaf = () => {
    const callbacks = [...raf.values()]
    raf.clear()
    for (const callback of callbacks) callback(performance.now())
  }

  const documentListeners = new Map()
  const windowListeners = new Map()
  const addListener = (map, name, listener) => {
    const list = map.get(name) ?? []
    list.push(listener)
    map.set(name, list)
  }
  const removeListener = (map, name, listener) => {
    map.set(name, (map.get(name) ?? []).filter(candidate => candidate !== listener))
  }

  globalThis.window = {
    innerWidth: viewport.width,
    innerHeight: viewport.height,
    devicePixelRatio: 1,
    screen: { availWidth: viewport.width, availHeight: viewport.height },
    addEventListener: (name, listener) => addListener(windowListeners, name, listener),
    removeEventListener: (name, listener) => removeListener(windowListeners, name, listener),
    requestAnimationFrame,
    cancelAnimationFrame,
    open() { throw new Error('window.open must not be called') },
  }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    visibilityState,
    hidden: visibilityState === 'hidden',
    addEventListener: (name, listener) => addListener(documentListeners, name, listener),
    removeEventListener: (name, listener) => removeListener(documentListeners, name, listener),
    createElement() { return fakeNode('style') },
    querySelector() { return null },
    querySelectorAll() { return [] },
    head: { appendChild() {} },
  }
  globalThis.localStorage = storage
  globalThis.HTMLElement = class { focus() {} }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
  globalThis.requestAnimationFrame = requestAnimationFrame
  globalThis.cancelAnimationFrame = cancelAnimationFrame
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.createImageBitmap = async () => ({ width: 1280, height: 800, close() {} })

  let definition
  window.__ModuleLoader__ = { load(value) { definition = value } }
  vm.runInThisContext(sourceArtifact(), { filename: 'agent-browser-client-source.js' })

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
      const previous = hooks.values[index]
      if (!previous || !sameDeps(previous.deps, deps)) hooks.values[index] = { deps, callback }
      return hooks.values[index].callback
    },
    useEffect(effect, deps) {
      const hooks = currentHooks
      const index = hooks.index++
      const previous = hooks.values[index]
      if (!previous || !deps || !sameDeps(previous.deps, deps)) {
        hooks.pendingEffects.push(() => {
          previous?.cleanup?.()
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

  const registrations = new Map()
  const cleanups = []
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
    slots: {
      inject(_slot, register) { register() },
      register(options, component) {
        registrations.set(options.id, { ...options, component })
        return options
      },
    },
  }
  const plugin = definition.factory(() => React)
  plugin.apply(ctx)
  const overlay = registrations.get('agent-browser.window')
  const dock = registrations.get('agent-browser.toggle')
  const store = overlay.inject().store
  const renderDock = (sessionId, displayTitle) => renderComponent(dock.component, {
    ...dock.inject(),
    sessionId,
    t: key => key,
    useSessions: selector => selector({ byId: { [sessionId]: { displayTitle } } }),
  }, `dock:${sessionId}`)

  const renderOverlay = () => {
    const tree = renderComponent(overlay.component, { ...overlay.inject(), t: key => key }, 'overlay')
    if (!tree) return []
    if (tree.type === React.Fragment) return tree.props.children.flat(Infinity).filter(Boolean)
    return [tree]
  }
  const renderWindow = element => renderComponent(element.type, element.props, `window:${element.props.sessionId}`)
  const setVisibility = value => {
    document.visibilityState = value
    document.hidden = value === 'hidden'
    for (const listener of documentListeners.get('visibilitychange') ?? []) listener()
  }
  const restore = () => {
    for (const cleanup of cleanups.reverse()) cleanup?.()
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }

  return { React, store, overlay, sockets, renderOverlay, renderWindow, renderDock, flushRaf, setVisibility, restore, getWindowHooks: sessionId => hookStates.get(`window:${sessionId}`)?.values ?? [] }
}

export function flattenText(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return ''
  if (Array.isArray(value)) return value.map(flattenText).filter(Boolean).join(' ')
  if (typeof value === 'object') return flattenText(value.props?.children)
  return String(value)
}

export function findElement(tree, predicate) {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = findElement(child, predicate)
      if (found) return found
    }
    return null
  }
  if (!tree || typeof tree !== 'object') return null
  if (predicate(tree)) return tree
  return findElement(tree.props?.children, predicate)
}
