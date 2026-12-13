/**
 * F2P 红测 | 行为契约 A3 | 矩阵行 I-3 拖拽中段移动
 * 预期解冻后行为：按住态下的移动携带 button=按键名、buttons=位掩码（与自由移动分岔）
 * 现状：`input.js:164-175` 的 switch 只有 move/down/up/press/release/click，无「按住移动」分支；
 *       HeldInputTracker（`input.js:87-125`）**已经**记着 mouseButtons，只是装配时没读
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mouseEventCommands, HeldInputTracker } from '../../src/input.js'

test('A3 I-3 装配层必须能向前传递 buttons 位掩码', () => {
  const [cmd] = mouseEventCommands({
    kind: 'mouse', action: 'move', x: 40, y: 60, button: 'left', buttons: 1, clickCount: 1, modifiers: 0,
  })
  assert.equal(cmd.params.type, 'mouseMoved')
  assert.equal(cmd.params.button, 'left')
  assert.equal(cmd.params.buttons, 1, '拖拽中段应带按住位图（当前 mouseParams 丢弃 buttons）')
})

test('A3 I-3 tracker 的按键状态应与装配器同源可用', () => {
  const tracker = new HeldInputTracker()
  tracker.apply({ method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', button: 'left', x: 1, y: 1 } })
  // 预期实现：提供只读位图（命名由实现方定，此处锁定 heldButtonsMask 契约）
  assert.equal(typeof tracker.heldButtonsMask, 'function',
    '应暴露 heldButtonsMask()，让移动装配不必自己再推断')
  assert.equal(tracker.heldButtonsMask(), 1, 'left 对应 CDP buttons 位 1')
})

test('A3 反向样本：释放后位图归零且既有释放链不变', () => {
  const tracker = new HeldInputTracker()
  tracker.apply({ method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', button: 'left', x: 1, y: 1, modifiers: 0 } })
  const released = tracker.releaseCommands()
  assert.equal(released.length, 1)
  assert.equal(released[0].params.type, 'mouseReleased', '既有「释放必发」行为不得被本改动破坏')
  if (typeof tracker.heldButtonsMask === 'function') assert.equal(tracker.heldButtonsMask(), 0)
})
