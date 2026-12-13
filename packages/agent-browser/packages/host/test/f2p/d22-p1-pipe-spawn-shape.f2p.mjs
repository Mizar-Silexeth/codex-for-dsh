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

test('P1 管道模式：spawn 必须同时具备 --remote-debugging-pipe 与 stdio 的 3/4 两个额外管道，且不得出现 TCP DevTools 参数', () => {
  // 逐条断言，且断言的是**当前实现的真实形状**（不是我以为的形状）
  assert.match(CHROMIUM, /'--remote-debugging-pipe'/, '必须用 pipe 模式')
  assert.match(CHROMIUM, /stdio:\s*\[\s*'ignore'\s*,\s*'ignore'\s*,\s*'pipe'\s*,\s*'pipe'\s*,\s*'pipe'\s*\]/,
    'stdio 必须是 [ignore,ignore,pipe,pipe,pipe]：fd3=写入、fd4=读出')
  assert.match(CHROMIUM, /input:\s*this\.child\.stdio\[3\][\s\S]{0,40}output:\s*this\.child\.stdio\[4\]/,
    'CdpPipeClient 必须接 fd3/fd4 这一对')
  // ★ 现实比"字符串里不许出现"更强：DSH 有一份**主动拒绝**的 forbidden 名单，命中即抛 CDP_ERROR。
  //   （我第一版在这里写 doesNotMatch(/--remote-debugging-port/)，结果被"黑名单自身含有这个词"误判为红 —— 断言方向写反了。）
  assert.match(CHROMIUM, /for \(const forbidden of \[[^\]]*'--remote-debugging-port'[^\]]*\]/,
    '必须存在包含 --remote-debugging-port 的 forbidden 名单（把 TCP DevTools 明确拒掉）')
  assert.match(CHROMIUM, /Chromium command line contains forbidden flag/,
    '命中 forbidden 必须抛错，而不是静默剔除')
  assert.match(CHROMIUM, /verifyCommandLine\(/, '这份自检必须被真实调用')
})
