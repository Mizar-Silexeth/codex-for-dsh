#!/usr/bin/env node
/**
 * verify-security-patches.mjs —— 0.2.12 安全补丁与等待/附着守卫的**哨兵**
 *
 * 形状学 参照件 线的 `tools/check-production-sentinel.py`，但更严一条：
 * **先问盘上事实，再判红绿**，并且**不许把"必须绿"写死在 shell 里**。
 * 本战役记过两笔同源事故：
 *   · `gen-real-patches.py` 源码里四道斜杠 ⇒ 每次重新生成都把 tel 词界的坏版装回 patch（行为级探针跑过一次绿，不等于文件以后不会退回坏版）；
 *   · `rod-state.mjs` 的教训——旧版把"必须红"硬编码，于是绕过明明已被拦住、杆却因为错误码而继续红（为错误的原因红）。
 * ⇒ 所以本件的判据是**行为级**：真调函数、真喂事件、看真结果，不 grep 字符串当结论。
 *
 * 跑法（默认查**工作树 src**；带 --production 查已安装的 profile 件）：
 *   node scripts/verify-security-patches.mjs
 *   node scripts/verify-security-patches.mjs --production
 * 退出码：0 = 全绿；1 = 有红（逐条列出）。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
// --production 查已安装的 profile 件；路径 env 化（DSH_PROFILE_HOST），默认仍是本机 @local 安装位
const PROFILE_HOST = process.env.DSH_PROFILE_HOST
  ?? '$HOME/…'
const useProduction = process.argv.includes('--production')
const hostDir = useProduction ? PROFILE_HOST : path.join(root, 'packages', 'host')

if (!existsSync(hostDir)) {
  console.error(`路径不存在：${hostDir}`)
  process.exit(1)
}

const results = []
// ⚑ check 必须 await：上一版写成同步 try/catch，async 探针会**立刻返回一个未 settle 的 Promise**，
//   于是 `ok: true` 无条件成立 —— 那正是本册反复要防的"硬编码成功提示"，且这次是我自己写的。
const checks = []
const check = (name, fn) => { checks.push({ name, fn }) }
const runChecks = async () => {
  for (const { name, fn } of checks) {
    try {
      const detail = await fn()
      results.push({ name, ok: true, detail: detail ?? '' })
    } catch (error) {
      results.push({ name, ok: false, detail: String(error?.message ?? error).split('\n')[0] })
    }
  }
}

console.log(`哨兵口径：${useProduction ? '生产 profile 安装件' : '工作树 src'} ｜ ${hostDir}`)

// ── 事实层：装载链（本战役定案：运行时真身是 src/*.js，index-final.js 是打包投影）──
const pkgJson = JSON.parse(readFileSync(path.join(hostDir, 'package.json'), 'utf8'))
const entryIsIndex = pkgJson.exports?.['.'] === './index.js'
check('装载链入口 = index.js（→ src/*.js）', () => {
  if (!entryIsIndex) throw new Error(`exports["."] = ${pkgJson.exports?.['.']}；只进 index-final 的修复不会生效`)
  return `exports["."] = ${pkgJson.exports['.']}`
})

const runtimeSource = [
  'src/protocol.js', 'src/snapshot.js', 'src/cdp-pipe.js', 'src/service.js', 'src/errors.js',
].map(f => {
  const p = path.join(hostDir, f)
  if (!existsSync(p)) throw new Error(`缺件 ${f}`)
  return readFileSync(p, 'utf8')
}).join('\n')
const artifactPath = path.join(hostDir, 'index-final.js')
const artifactSource = existsSync(artifactPath) ? readFileSync(artifactPath, 'utf8') : ''

// ── 行为层 A′：origin 归一化（真调函数，不看字符串）──
const protocol = await import(path.join(hostDir, 'src', 'protocol.js'))
const { originOf, validateNavigationUrl, normalizeHostname } = protocol

const probe = (url, blocked) => {
  try { validateNavigationUrl(url, blocked, { blockPrivateNetwork: true }); return { threw: false } }
  catch (e) { return { threw: true, code: e?.code } }
}
check('A′-1 绕过关闭：blocked 站的尾点写法仍被拒', () => {
  const r = probe('https://blocked.test./p', ['https://blocked.test'])
  if (!r.threw) throw new Error('尾点绕过了黑名单')
  return `拒绝码 ${r.code}`
})
check('A′-2 零误伤：合法 FQDN 尾点可导航（旧无条件拒绝在此会红）', () => {
  const r = probe('https://ad.corp./p', ['https://blocked.test'])
  if (r.threw) throw new Error(`合法 FQDN 被误伤（code=${r.code}）`)
  return '放行'
})
check('A′-3 未放宽成前缀匹配：x.com.evil.io 不因黑名单含 x.com 而被挡', () => {
  if (probe('https://blocked.test.evil.io/p', ['https://blocked.test']).threw) throw new Error('比较被放宽成前缀匹配')
  if (probe('https://sub.blocked.test./p', ['https://blocked.test']).threw) throw new Error('子域被误伤')
  return '两个反向均放行'
})
check('A′-4 归一化不是放宽：非法尾点仍 fail-closed', () => {
  for (const u of ['https://./p', 'https://blocked.test../p']) {
    if (!probe(u, ['https://blocked.test']).threw) throw new Error(`${u} 被放行`)
  }
  if (normalizeHostname('x.com..') !== null) throw new Error('双尾点没判成非法')
  return '两种非法形态均拒'
})
check('A′-5 审批同源：尾点与非尾点算同一个 origin 串', () => {
  if (originOf('https://x.com./p') !== originOf('https://x.com/p')) throw new Error('tokenOrigin 比较会误判 APPROVAL_MISMATCH')
  if (originOf('https://blocked.test.') !== 'https://blocked.test') throw new Error('归一化后 origin 串不等于配置写法')
  return '一致'
})

// ── 行为层 B：凭据词表（真跑 captureSnapshot，不用正则字面量下结论）──
const { captureSnapshot } = await import(path.join(hostDir, 'src', 'snapshot.js'))
const mkCdp = (attrs, value) => ({
  send: async (method) => {
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: [{ role: { value: 'textbox' }, name: { value: 'contact' }, value: { value }, ignored: false, backendDOMNodeId: 1 }] }
    }
    if (method === 'DOM.describeNode') return { node: { attributes: attrs } }
    return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
  },
})
const mkSession = () => ({
  cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
  status: { origin: 'https://example.test', url: 'https://example.test/page', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})
const leaks = async (attrs, value) => {
  const snap = await captureSnapshot(mkCdp(attrs, value), mkSession(), { store: false, strict: false })
  return Object.values(snap.nodes[0] ?? {}).some(v => typeof v === 'string' && v.includes(value))
}
check('B-1 不漏：下划线词形凭据字段必须脱敏', async () => {
  for (const n of ['api_key', 'access_key', 'private_key', 'client_key', 'auth_key']) {
    if (await leaks(['type', 'text', 'name', n], 'SECRETV')) throw new Error(`${n} 的值外流`)
  }
  return '5/5 已脱敏'
})
check('B-2 不漏：sk- 连字符前缀必须按值判抹掉', async () => {
  for (const v of ['sk-proj-abcdefgh', 'sk-abcdefgh']) {
    if (await leaks(['type', 'text', 'id', 'billing_ref'], v)) throw new Error(`${v} 原样进快照`)
  }
  return '2/2 已抹'
})
check('B-3 不误伤：tel/motel/hotel/搜索框必须照旧可见', async () => {
  for (const [attrs, why] of [
    [['type', 'text', 'id', 'motel-booking'], 'motel-booking'],
    [['type', 'text', 'id', 'hotel-list'], 'hotel-list'],
    [['type', 'text', 'name', 'q'], 'name=q 搜索框'],
    [['type', 'text', 'autocomplete', 'given-name'], 'given-name'],
  ]) {
    if (!await leaks(attrs, 'VISIBLEMARK')) throw new Error(`${why} 被过拦`)
  }
  return '4/4 未误伤'
})
check('B-4 不退化：password / phone 既有脱敏仍在', async () => {
  if (await leaks(['type', 'password'], 'SECRET1')) throw new Error('password 没脱敏')
  if (await leaks(['type', 'text', 'name', 'phone'], 'SECRET2')) throw new Error('phone 没脱敏')
  return '两条既有事实成立'
})

// ── 行为层 R1/R2：live 帧与附着世代（需要真类）──
const { CdpPipeClient } = await import(path.join(hostDir, 'src', 'cdp-pipe.js'))
const mkPipe = () => {
  const written = []
  const output = new EventEmitter()
  const input = Object.assign(new EventEmitter(), { write: (p, cb) => { written.push(p); cb?.() } })
  const client = new CdpPipeClient({ input, output, onEvent() {}, timeoutMs: 5_000 })
  const tick = () => new Promise(r => setImmediate(r))
  return { client, written, output, tick }
}
check('R2 附着世代：detach 后落字节必须 fail fast（不是等超时）', async () => {
  const { client, written, output, tick } = mkPipe()
  const attaching = client.send('Target.attachToTarget', { targetId: 'T1' })
  await tick(); output.emit('data', Buffer.from('{"id":1,"result":{"sessionId":"S-7"}}\0'))
  await attaching
  output.emit('data', Buffer.from('{"method":"Target.detachedFromTarget","params":{"sessionId":"S-7"}}\0'))
  await tick()
  const before = written.length
  let rejected = null
  try { await client.send('Page.getFrameTree', {}, 'S-7') } catch (e) { rejected = e }
  if (!rejected || rejected.code !== 'CDP_ERROR') throw new Error('detach 后的 send 没有被拒')
  if (written.length !== before) throw new Error('被拒仍写出了字节')
  return '拒且零写出'
})
check('R1 live 帧：NO_LIVE_SCREENCAST_FRAME 错误码存在且有公开文案', () => {
  const errorsSource = readFileSync(path.join(hostDir, 'src', 'errors.js'), 'utf8')
  if (!errorsSource.includes('NO_LIVE_SCREENCAST_FRAME')) throw new Error('缺错误码 ⇒ live 缺帧会伪装成 CDP 故障')
  return '存在'
})

// ── 计数对账（D-036：每个数都要有命令）──
check('对账：f2p 树红杆数必须恰为 27，且**红杆全部落在 a/b/c 冻结三系**（0.2.13 口径）', () => {
  const dir = path.join(hostDir, 'test', 'f2p')
  const files = readdirSync(dir).filter(f => f.endsWith('.f2p.mjs')).sort().map(f => path.join('test', 'f2p', f))
  // 注意：f2p 树**有红就该非零退出**，所以这里不能用 execFileSync（会在非零时 throw，
  // 把一个正常的"27 根冻结红"读成"命令失败"）⇒ 用 spawnSync 自己取 stdout 判数。
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...files], { cwd: hostDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (run.error) throw run.error
  const out = run.stdout ?? ''
  const fail = /ℹ fail (\d+)/u.exec(out)?.[1] ?? /# fail (\d+)/u.exec(out)?.[1]
  if (fail === undefined) throw new Error('读不到 fail 计数')
  if (Number(fail) !== 27) throw new Error(`f2p 红杆数 ${fail} ≠ 27（设计冻结件）⇒ 要么有人单方修绿/放宽了冻结杆，要么本轮 7 根回归了`)
  // 0.2.13 新增：光看"总数 == 27"不够 —— 7 根 d 杆全绿 + 1 根 a 杆转红，总数照样 27。
  // 那种"数字对、成员错"的假绿是这套对账最该防的形状（本战役 §1.1 记过同族）。
  // 故逐文件数红，并要求红杆集合 **⊆ a/b/c 三系**。
  const redFiles = files.filter(file => {
    const one = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: hostDir, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    const out = one.stdout ?? ''
    const n = /ℹ fail (\d+)/u.exec(out)?.[1] ?? /# fail (\d+)/u.exec(out)?.[1]
    return Number(n ?? 0) > 0
  }).map(file => path.basename(file))
  const leaked = redFiles.filter(name => /^d\d/u.test(name))
  if (leaked.length > 0) throw new Error(`以下 d 系杆本应全绿却仍红：${leaked.join(', ')} ⇒ 0.2.13 的修复回归了`)
  const unfrozen = redFiles.filter(name => !/^[abc]\d/u.test(name))
  if (unfrozen.length > 0) throw new Error(`红杆落在冻结三系之外：${unfrozen.join(', ')} ⇒ 出现了来源不明的红`)
  return `fail=${fail}，红杆 ${redFiles.length} 个文件全部落在 a/b/c 冻结三系，d 系 0 红`
})

await runChecks()
const red = results.filter(r => !r.ok)
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? `  ｜ ${r.detail}` : ''}`)
console.log(`\n合计 ${results.length} 项，绿 ${results.length - red.length}，红 ${red.length}`)
process.exit(red.length === 0 ? 0 : 1)
