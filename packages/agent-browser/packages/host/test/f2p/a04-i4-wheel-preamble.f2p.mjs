/**
 * F2P 红测 | 行为契约 A4 | 矩阵行 I-4 滚轮
 * 预期解冻后行为：wheel 命令序列首项是一次 mouseMoved，使 CSS :hover 先更新
 * 现状：`input.js:178-190` wheelEventCommands 只返回 1 条 mouseWheel（x,y 直传，落点本身正确）
 * ⚑ 诚实标注：本条修的是 **hover 态**，不是「滚错位置」——落点由 service.js:1393-1395 从节点几何算出
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { wheelEventCommands } from '../../src/input.js'

test('A4 I-4 wheel 前应有一次同点 mouseMoved（hover 生效）', () => {
  const cmds = wheelEventCommands({ kind: 'wheel', x: 120, y: 240, deltaX: 0, deltaY: 300, modifiers: 0 })
  assert.equal(cmds.length, 2, '期望 [mouseMoved, mouseWheel] 两条（当前只有一条）')
  assert.equal(cmds[0].params.type, 'mouseMoved')
  assert.equal(cmds[0].params.x, 120)
  assert.equal(cmds[1].params.type, 'mouseWheel')
})

test('A4 反向样本：delta 数值与顺序语义不变', () => {
  const cmds = wheelEventCommands({ kind: 'wheel', x: 7, y: 9, deltaX: 40, deltaY: -80 })
  const wheel = cmds.find(c => c.params.type === 'mouseWheel')
  assert.equal(wheel.params.deltaX, 40)
  assert.equal(wheel.params.deltaY, -80)
  assert.equal(wheel.params.x, 7)
  assert.ok(!('button' in wheel.params), 'wheel 不应引入 button（对齐目标语义）')
})
