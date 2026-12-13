/**
 * F2P 红测 | 行为契约 A2 | 矩阵行 I-2 自由移动
 *   {type:"mouseMoved",x,y,button:"none",buttons:0,modifiers:n}
 * 预期解冻后行为：纯移动事件强制 button:'none' 且 buttons:0（不沿用上一次按下态）
 * 现状：`input.js:152-160` mouseParams 没有 buttons 字段，button 直接透传调用方
 * ⚑ 取证要点：`protocol.js:246-270` **已经**建模了 buttons 位掩码，甚至写了
 *   `button: action==='move' && buttons===0 ? 'none' : button` —— 缺口在装配层丢字段，不是缺 API
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mouseEventCommands } from '../../src/input.js'
import { validateMouseEvent } from '../../src/protocol.js'

test('A2 I-2 纯移动必须带 button:none / buttons:0', () => {
  const [cmd] = mouseEventCommands({
    kind: 'mouse', action: 'move', x: 10, y: 20, button: 'none', buttons: 0, clickCount: 0, modifiers: 0,
  })
  assert.equal(cmd.params.button, 'none')
  assert.equal(cmd.params.buttons, 0, 'buttons 位掩码应被装配进事件（当前被 mouseParams 丢弃）')
})

test('A2 I-2 残留按下态不得污染移动事件', () => {
  // 调用方误传 button:'left' 的移动事件：修复后应归一为 none（对齐目标语义）
  const [cmd] = mouseEventCommands({ kind: 'mouse', action: 'move', x: 1, y: 2, button: 'left', buttons: 0 })
  assert.equal(cmd.params.button, 'none', '无按住按键时移动不得声明按键状态')
})

test('A2 反向样本：按下/抬起的按键语义保持不变', () => {
  const [down] = mouseEventCommands({ kind: 'mouse', action: 'down', x: 5, y: 5, button: 'right', clickCount: 1 })
  const [up] = mouseEventCommands({ kind: 'mouse', action: 'up', x: 5, y: 5, button: 'right', clickCount: 1 })
  assert.equal(down.params.button, 'right')
  assert.equal(up.params.button, 'right')
  assert.equal(down.params.type, 'mousePressed')
  assert.equal(up.params.type, 'mouseReleased')
})

test('A2 反向样本：protocol 侧既有的 buttons 校验与归一不得退化', () => {
  const v = validateMouseEvent({ kind: 'mouse', action: 'move', x: 1, y: 1, buttons: 0 })
  assert.equal(v.button, 'none', 'protocol.js 已有的 move+buttons:0→none 归一必须继续生效')
  assert.throws(() => validateMouseEvent({ kind: 'mouse', action: 'move', x: 1, y: 1, buttons: 99 }),
    /bitmask/, 'buttons 仍须限定在 [0,7]')
})
