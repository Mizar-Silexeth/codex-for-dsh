/**
 * F2P 红测 | 行为契约 B5 | 矩阵行 I-7 落点令牌
 * 预期解冻后行为：装配层接受并前传焦点令牌；焦点在 focus 与 dispatch 之间漂移时事件被拒
 * 现状：`service.js:1373-1375` 用 `DOM.focus{backendNodeId}` 保证落点，但**无跨往返令牌**；
 *       `input.js:192-209` 的参数装配里没有令牌位
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { keyEventCommands, mouseEventCommands } from '../../src/input.js'

test('B5 I-7 键事件装配必须携带焦点令牌', () => {
  const [cmd] = keyEventCommands({ kind: 'key', action: 'press', key: 'a', code: 'KeyA', focusToken: 'ft-9' })
  assert.equal(cmd.params.focusToken, 'ft-9', '令牌须随事件下发（令牌须随每个按键事件下发）')
})

test('B5 I-7 鼠标事件同样需要令牌', () => {
  const [cmd] = mouseEventCommands({ kind: 'mouse', action: 'click', x: 3, y: 4, button: 'left', focusToken: 'ft-9' })
  assert.equal(cmd.params.focusToken, 'ft-9')
})

test('B5 反向样本：无令牌时既有行为逐字不变（向后兼容）', () => {
  const [a, b] = keyEventCommands({ kind: 'key', action: 'press', key: 'Enter' })
  assert.equal(a.params.type, 'keyDown'); assert.equal(b.params.type, 'keyUp')
  assert.ok(!('focusToken' in a.params), '缺令牌时不得凭空注入字段')
})

test('B5 桌面分支不可测（诚实标注）', { skip: '需 A2 桌面壳 CDP 中继（desktop-patch/A2-DESKTOP-CDP-RELAY.md L1 标「未应用，等维护者拍板」）；焦点漂移在 host 侧无对应通道，冻结期无法写有效断言' }, () => {})
