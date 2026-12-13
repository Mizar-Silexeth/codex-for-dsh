import { ERROR_CODES, HostError, fail, throwIfAborted } from './errors.js'

const VIRTUAL_KEY_CODES = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
  Digit0: 48,
  Digit1: 49,
  Digit2: 50,
  Digit3: 51,
  Digit4: 52,
  Digit5: 53,
  Digit6: 54,
  Digit7: 55,
  Digit8: 56,
  Digit9: 57,
  KeyA: 65,
  KeyB: 66,
  KeyC: 67,
  KeyD: 68,
  KeyE: 69,
  KeyF: 70,
  KeyG: 71,
  KeyH: 72,
  KeyI: 73,
  KeyJ: 74,
  KeyK: 75,
  KeyL: 76,
  KeyM: 77,
  KeyN: 78,
  KeyO: 79,
  KeyP: 80,
  KeyQ: 81,
  KeyR: 82,
  KeyS: 83,
  KeyT: 84,
  KeyU: 85,
  KeyV: 86,
  KeyW: 87,
  KeyX: 88,
  KeyY: 89,
  KeyZ: 90,
  Meta: 91,
  ContextMenu: 93,
  F1: 112,
  F2: 113,
  F3: 114,
  F4: 115,
  F5: 116,
  F6: 117,
  F7: 118,
  F8: 119,
  F9: 120,
  F10: 121,
  F11: 122,
  F12: 123,
  Semicolon: 186,
  Equal: 187,
  Comma: 188,
  Minus: 189,
  Period: 190,
  Slash: 191,
  Backquote: 192,
  BracketLeft: 219,
  Backslash: 220,
  BracketRight: 221,
  Quote: 222,
}

export class HeldInputTracker {
  constructor() {
    this.keys = new Map()
    this.mouseButtons = new Map()
  }

  apply(command) {
    const params = command.params ?? {}
    if (command.method === 'Input.dispatchKeyEvent') {
      const key = `${params.code ?? ''}:${params.key}`
      if (params.type === 'keyDown') this.keys.set(key, { key: params.key, code: params.code, modifiers: params.modifiers ?? 0 })
      if (params.type === 'keyUp') this.keys.delete(key)
    }
    if (command.method === 'Input.dispatchMouseEvent') {
      if (params.type === 'mousePressed') {
        this.mouseButtons.set(params.button, { x: params.x, y: params.y, modifiers: params.modifiers ?? 0, clickCount: params.clickCount ?? 1 })
      }
      if (params.type === 'mouseReleased') this.mouseButtons.delete(params.button)
    }
  }

  releaseCommands() {
    const commands = []
    for (const held of this.keys.values()) {
      commands.push({ method: 'Input.dispatchKeyEvent', params: { ...held, type: 'keyUp' } })
    }
    for (const held of this.mouseButtons.values()) {
      commands.push({ method: 'Input.dispatchMouseEvent', params: { ...held, type: 'mouseReleased' } })
    }
    this.keys.clear()
    this.mouseButtons.clear()
    return commands
  }

  clear() {
    this.keys.clear()
    this.mouseButtons.clear()
  }
}

export class InputQueue {
  constructor() {
    this.tail = Promise.resolve()
    this.held = new HeldInputTracker()
  }

  run(operation) {
    const result = this.tail.then(operation, operation)
    this.tail = result.then(() => {}, () => {})
    return result
  }

  track(command) {
    this.held.apply(command)
  }

  releaseCommands() {
    return this.held.releaseCommands()
  }

  clearHeld() {
    this.held.clear()
  }
}

function mouseParams(event) {
  return {
    x: event.x,
    y: event.y,
    button: event.button,
    clickCount: event.clickCount,
    modifiers: event.modifiers,
  }
}

export function mouseEventCommands(event) {
  const base = mouseParams(event)
  switch (event.action) {
    case 'move': return [{ method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mouseMoved' } }]
    case 'down': return [{ method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mousePressed' } }]
    case 'up': return [{ method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mouseReleased' } }]
    case 'press': return [{ method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mousePressed' } }]
    case 'release': return [{ method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mouseReleased' } }]
    case 'click': return [
      { method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mousePressed' } },
      { method: 'Input.dispatchMouseEvent', params: { ...base, type: 'mouseReleased' } },
    ]
    default: return fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported mouse action')
  }
}

export function wheelEventCommands(event) {
  return [{
    method: 'Input.dispatchMouseEvent',
    params: {
      type: 'mouseWheel',
      x: event.x,
      y: event.y,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      modifiers: event.modifiers,
    },
  }]
}

export function keyEventCommands(event) {
  const windowsVirtualKeyCode = VIRTUAL_KEY_CODES[event.code] ?? VIRTUAL_KEY_CODES[event.key]
  const params = {
    key: event.key,
    code: event.code,
    modifiers: event.modifiers,
    ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode } : {}),
  }
  switch (event.action) {
    case 'down': return [{ method: 'Input.dispatchKeyEvent', params: { ...params, type: 'keyDown' } }]
    case 'up': return [{ method: 'Input.dispatchKeyEvent', params: { ...params, type: 'keyUp' } }]
    case 'press': return [
      { method: 'Input.dispatchKeyEvent', params: { ...params, type: 'keyDown' } },
      { method: 'Input.dispatchKeyEvent', params: { ...params, type: 'keyUp' } },
    ]
    default: return fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported key action')
  }
}

export function textEventCommands(event) {
  return [{ method: 'Input.insertText', params: { text: event.text } }]
}

export function inputEventCommands(event) {
  switch (event.kind) {
    case 'mouse': return mouseEventCommands(event)
    case 'wheel': return wheelEventCommands(event)
    case 'key': return keyEventCommands(event)
    case 'text': return textEventCommands(event)
    default: return fail(ERROR_CODES.INVALID_ARGUMENT, 'Unsupported input event kind')
  }
}

export async function runCdpCommands(cdp, sessionId, commands, signal) {
  for (const command of commands) {
    throwIfAborted(signal)
    await cdp.send(command.method, command.params, sessionId, signal)
  }
}

export function pointFromBoxModel(model) {
  const quad = model?.content
  if (!Array.isArray(quad) || quad.length !== 8 || quad.some(value => !Number.isFinite(value))) {
    throw new HostError(ERROR_CODES.NODE_NOT_FOUND, 'Node has no usable bounding box')
  }
  const xs = [quad[0], quad[2], quad[4], quad[6]]
  const ys = [quad[1], quad[3], quad[5], quad[7]]
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  const right = Math.max(...xs)
  const bottom = Math.max(...ys)
  return {
    x: left + (right - left) / 2,
    y: top + (bottom - top) / 2,
    width: right - left,
    height: bottom - top,
  }
}
