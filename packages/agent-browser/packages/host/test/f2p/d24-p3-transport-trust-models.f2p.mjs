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

test('P3 两条传输的信任模型不得混用：A（fd 管道）不引入凭证，B（WS）不假设同机可信', () => {
  // A：CdpPipeClient 的构造不应出现 token/credential 类参数（它是内核给的，无需证明）
  const ctor = PIPE.slice(PIPE.indexOf('constructor({'))
  const head = ctor.slice(0, ctor.indexOf('}') + 1)
  assert.doesNotMatch(head, /token|secret|credential|authoriz/i,
    'fd 管道不该出现凭证参数：一旦出现说明有人在 A 面上叠了 B 面的模型')
  // B：WS upgrade 必须先过 connection.admit 再握手（顺序反了就是先信任后准入）
  const IDX = fs.readFileSync(path.resolve(SRC, '../index.js'), 'utf8')
  const at = IDX.indexOf('connection.admit(req)')
  // ★ 取**调用点**：`handshake(req, socket)` 出现两次，第一次是函数定义、第二次才是 upgrade 里的调用
  const hs = IDX.indexOf('handshake(req, socket)', at)
  assert.ok(at > 0 && hs > at, 'WS 入口必须同时含 admit 与 handshake 调用')
  assert.ok(at < hs, '★ admit 必须在 handshake 之前：先准入再升级')
  assert.match(SERVICE, /case 'Page\.fileChooserOpened'/, '顺带钉：文件选择器仍走 policy-denial（不是静默）')
})
