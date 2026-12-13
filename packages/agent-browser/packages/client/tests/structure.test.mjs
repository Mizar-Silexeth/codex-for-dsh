import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { sourceArtifact } from './helpers.mjs'

class MemoryStorage {
  constructor() { this.values = new Map() }
  getItem(key) { return this.values.get(key) ?? null }
  setItem(key, value) { this.values.set(key, String(value)) }
}

class FakeSocket {
  constructor() { this.listeners = new Map(); this.sent = []; this.readyState = 1 }
  addEventListener(name, listener) { const list = this.listeners.get(name) ?? []; list.push(listener); this.listeners.set(name, list) }
  send(text) { this.sent.push(JSON.parse(text)) }
  close() { this.readyState = 3 }
  fire(name, event = {}) { for (const listener of this.listeners.get(name) ?? []) listener(event) }
}

test('Agent Browser window renders compact overlay toolbar without header or banner', () => {
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  const socket = new FakeSocket()
  const storage = new MemoryStorage()
  globalThis.window = {
    innerWidth: 1320,
    innerHeight: 810,
    devicePixelRatio: 2,
    screen: { availWidth: 1470, availHeight: 838 },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame() { return 1 },
    cancelAnimationFrame() {},
    open() { throw new Error('window.open must not be called') },
  }
  globalThis.document = {
    baseURI: 'http://127.0.0.1:3080/',
    visibilityState: 'visible',
    createElement() { return { style: {}, setAttribute() {}, appendChild() {} } },
    querySelector() { return null },
    querySelectorAll() { return [] },
    addEventListener() {},
    removeEventListener() {},
    head: { appendChild() {} },
  }
  globalThis.localStorage = storage
  globalThis.HTMLElement = class { focus() {} }
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    let definition
    window.__ModuleLoader__ = { load(value) { definition = value } }
    const artifact = sourceArtifact()
    vm.runInThisContext(artifact, { filename: 'agent-browser-client.js' })

    const hookStates = new WeakMap()
    let currentHooks = null
    const React = {
      Fragment: Symbol('Fragment'),
      createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } } },
      useState(initial) {
        const hooks = currentHooks
        const index = hooks.index++
        if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial
        return [hooks.values[index], value => { hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value }]
      },
      useRef(initial) {
        const hooks = currentHooks
        const index = hooks.index++
        if (!(index in hooks.values)) hooks.values[index] = { current: initial }
        return hooks.values[index]
      },
      useCallback(callback) { return callback },
      useEffect(effect) { currentHooks.effects.push(effect) },
      useSyncExternalStore(subscribe, getSnapshot) { subscribe(() => {}); return getSnapshot() },
    }
    function renderComponent(component, props) {
      const hooks = { index: 0, values: [], effects: [] }
      hookStates.set(component, hooks)
      currentHooks = hooks
      const tree = component(props)
      currentHooks = null
      for (const effect of hooks.effects) effect()
      return tree
    }

    const registrations = new Map()
    const ctx = {
      locale: { bind() { return key => key }, register() {} },
      connection: { openWebSocket() { return socket } },
      effect(effect) { effect() },
      slots: {
        inject(_slot, register) { register() },
        register(options, component) { registrations.set(options.id, { ...options, component }); return options },
      },
    }
    const plugin = definition.factory(() => React)
    plugin.apply(ctx)
    const overlay = registrations.get('agent-browser.window')
    assert.ok(overlay)
    const store = overlay.inject().store
    store.open('s1')
    const props = { ...overlay.inject(), t: key => key }
    const outer = renderComponent(overlay.component, props)
    assert.equal(outer.type.name, 'AgentBrowserWindow')
    const tree = renderComponent(outer.type, outer.props)
    assert.equal(tree.type, 'section')
    const children = tree.props.children
    const stage = children.find(child => child?.props?.className === 'ab-agent-browser-stage')
    assert.ok(stage)
    const toolbar = stage.props.children.find(child => child?.props?.className === 'ab-agent-browser-toolbar')
    assert.ok(toolbar)
    assert.equal(children.some(child => child?.props?.className === 'ab-agent-browser-header'), false)
    assert.equal(children.some(child => child?.props?.className === 'ab-agent-browser-banner'), false)
    socket.fire('open')
    assert.equal(socket.sent[0]?.type, 'hello')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  }
})
