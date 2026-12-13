/**
 * 管道信任模型的两条常设护栏（P2P，不依赖新实现，只钉住"已经成立"的结构性质）
 * 级别：这是**护栏**，不是红测 —— 现在必须全绿；哪天变红说明有人把结构改坏了。
 * 为什么需要：`--remote-debugging-pipe`（继承 fd）换成 `--remote-debugging-port`（TCP）**不会让任何功能报错**，
 *   只会让"端点在文件系统上不可寻址、外部进程连不上"这条性质**静默消失**。
 *   这个洞的通用形态是「传输选型即信任边界」—— DSH 靠选型成立，所以更经不起随手改。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

// f2p → test → packages/host/src
const SRC = path.resolve(import.meta.dirname, '../../src')
if (!fs.existsSync(SRC)) throw new Error(`SRC 解析失败：${SRC} 不存在 ⇒ 别急着改用例，先确认路径层数`)
const read = f => fs.readFileSync(path.join(SRC, f), 'utf8')
const CHROMIUM = read('chromium.js')
const SERVICE = read('service.js')
const PIPE = read('cdp-pipe.js')

test('P2 启动自检必须把"不是 pipe 模式"当成错误抛出（这条是 P1 的运行时兜底）', () => {
  assert.match(CHROMIUM, /--headless=new/, '自检要查 headless')
  assert.match(CHROMIUM, /Chromium did not start in headless pipe mode/,
    '自检必须显式拒绝非 pipe 启动，而不是默默继续')
  const i = CHROMIUM.indexOf('Chromium did not start in headless pipe mode')
  const guard = CHROMIUM.slice(Math.max(0, i - 320), i)
  assert.match(guard, /if\s*\(\s*!args\.includes\('--headless=new'\)\s*\|\|\s*!args\.includes\('--remote-debugging-pipe'\)\s*\)/,
    '守卫条件必须两个参数一起查（漏一个就形同虚设）')
})
