import test from 'node:test'
import assert from 'node:assert/strict'
import { InputQueue, inputEventCommands, pointFromBoxModel } from '../src/input.js'

test('input queue serializes operations in submission order', async () => {
  const queue = new InputQueue()
  const order = []
  const first = queue.run(async () => {
    order.push('first-start')
    await new Promise(resolve => setTimeout(resolve, 10))
    order.push('first-end')
  })
  const second = queue.run(async () => { order.push('second') })
  await Promise.all([first, second])
  assert.deepEqual(order, ['first-start', 'first-end', 'second'])
})

test('mouse, wheel, key and text events map to trusted CDP input', () => {
  assert.deepEqual(inputEventCommands({ kind: 'mouse', action: 'click', x: 1, y: 2, button: 'left', clickCount: 1, modifiers: 0 }).map(item => item.params.type), ['mousePressed', 'mouseReleased'])
  assert.equal(inputEventCommands({ kind: 'wheel', x: 1, y: 2, deltaX: 3, deltaY: 4, modifiers: 0 })[0].params.type, 'mouseWheel')
  assert.deepEqual(inputEventCommands({ kind: 'key', action: 'press', key: 'A', code: 'KeyA', modifiers: 0 }).map(item => item.params.type), ['keyDown', 'keyUp'])
  assert.equal(inputEventCommands({ kind: 'key', action: 'press', key: 'A', code: 'KeyA', modifiers: 0 })[0].params.windowsVirtualKeyCode, 65)
  assert.deepEqual(inputEventCommands({ kind: 'text', text: 'hello' }), [{ method: 'Input.insertText', params: { text: 'hello' } }])
})

test('box model quad is reduced to a center point and size', () => {
  assert.deepEqual(pointFromBoxModel({ content: [0, 0, 10, 0, 10, 20, 0, 20] }), { x: 5, y: 10, width: 10, height: 20 })
  assert.throws(() => pointFromBoxModel({ content: [0, 0] }))
})
