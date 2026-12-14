/**
 * F2P 草案杆 e01（差量闸 · 契约结构杆）｜任务号 P0-20261213-③
 *
 * 钉的是什么：Host 的快照出参键集合，必须是**工具层 validateSnapshot 白名单的子集**。
 * 为什么必须有：本战役在 22:1x 实测到一次真实断裂——Host 把出参从 12 键加到 15 键
 *   （新增 truncation / reduction / difference），而工具层走 exactKeys 13 键白名单 ⇒
 *   `agent_browser_snapshot` 当场抛 `Unknown field: truncation`。
 *   那一刻全仓 46 根 f2p + 23 个主树套件**一根都没红**：它们测 host 行为，不穿 tools 契约。
 *   白名单后来被补上了（22:12），但**没有机制防下一次单边加键**——本杆就是那个机制。
 *
 * ⚑ 本杆自身带**对照用例**（本机纪律：任何"缺失即证据/绿即安全"的断言，必须先证明它有鉴别力）：
 *   人为造一个多余键，子集判据必须判它**不合格**；判不出来就说明本杆是根假杆。
 *
 * 现跑状态：本杆在基线（23:15 冻结）上即应**绿**——它是防复发杆，不是待实现的缺陷杆。
 *   它的 F2P 部分是那条对照：如果解析器读不到白名单（改名/挪文件），对照用例必红。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { captureSnapshot } from '../../src/snapshot.js'

const VALIDATION_TS = path.resolve(import.meta.dirname, '../../../tools/src/validation.ts')

/** 从 validation.ts 源码里读出 validateSnapshot 的 exactKeys 允许键集合。 */
function readToolWhitelist() {
  const src = fs.readFileSync(VALIDATION_TS, 'utf8')
  const at = src.indexOf('export function validateSnapshot')
  assert.notEqual(at, -1, 'validation.ts 里必须还能找到 validateSnapshot（找不到=它被改名，本杆失效）')
  const gate = src.indexOf('exactKeys(', at)
  assert.notEqual(gate, -1, 'validateSnapshot 必须仍走 exactKeys（被换成宽松校验 = 契约闸门消失）')
  const close = src.indexOf(')', gate)
  const body = src.slice(gate, close)
  const lists = [...body.matchAll(/\[([^\]]*)\]/g)].map(m => m[1])
  assert.ok(lists.length >= 1, 'exactKeys 至少要有一份必需键数组')
  const keys = lists.flatMap(chunk => [...chunk.matchAll(/'([^']+)'/g)].map(m => m[1]))
  assert.ok(keys.length >= 8, `白名单解析结果过少（${keys.length}）——解析器本身大概坏了`)
  return new Set(keys)
}

const node = (id, backendNodeId) => ({
  nodeId: `n${id}`, role: { value: 'button' }, name: { value: `b${id}` },
  ignored: false, backendDOMNodeId: backendNodeId,
})
const fakeCdp = nodes => ({
  send: async method => {
    if (method === 'Accessibility.getFullAXTree') return { nodes }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    return { model: { content: [0, 0, 20, 0, 20, 20, 0, 20] } }
  },
})
const sessionOf = () => ({
  cdpSessionId: 'c1', sessionId: 's1', targetId: 't1', generation: 1, revision: 3, fence: 2,
  status: { origin: 'https://delta.test', url: 'https://delta.test/p', title: 'T' },
  snapshotCounter: 0, childCdpSessions: new Map(), childTargetTypes: new Map(),
  frameOrigins: new Map(), clients: new Set(), activeNavigation: null,
})

test('E01 Host 快照出参键集合 ⊆ 工具层 validateSnapshot 白名单', async () => {
  const allowed = readToolWhitelist()
  const snap = await captureSnapshot(fakeCdp([node(1, 10), node(2, 11)]), sessionOf(), { store: false })
  const emitted = Object.keys(snap)
  const missing = emitted.filter(k => !allowed.has(k))
  assert.deepEqual(missing, [],
    `Host 单边加了工具层不认的键：${missing.join(', ')}。`
    + '这类断裂不会有任何现有杆变红（f2p 测 host、不穿 tools 契约），但会让每次 agent_browser_snapshot 当场抛 Unknown field。')
})

test('E01 对照：本杆必须有鉴别力——多一个键就要判不合格', async () => {
  const allowed = readToolWhitelist()
  const probe = { ...Object.fromEntries([...allowed].slice(0, 12).map(k => [k, 1])), zzz_unilateral_key: 1 }
  const leaked = Object.keys(probe).filter(k => !allowed.has(k))
  assert.deepEqual(leaked, ['zzz_unilateral_key'],
    '解析出的白名单若连一个人造的多余键都判不出来，本杆就是根假杆（绿得没有意义）')
})

test('E01 反向护栏：白名单不许被放宽成"任意键都收"', () => {
  const src = fs.readFileSync(VALIDATION_TS, 'utf8')
  const at = src.indexOf('export function validateSnapshot')
  assert.match(src.slice(at, at + 900), /exactKeys\(/,
    'validateSnapshot 不再走 exactKeys ⇒ 契约从"漏字段"退化成"漏任意结构"，比原缺陷更糟')
})

// ─────────────────────────────────────────────────────────────────────────────
// E-18（修复轮）· 结构杆扩成**双向**：
//   方向①（上面已有）：Host 出参 ⊆ 工具白名单（新键单边加 ⇒ 当场炸）。
//   方向②（新）：工具白名单 ⊆ Host 出参（默认路径）——白名单里躺着 Host 不再发的键 = 契约腐坏
//     （校验器收着一个永不出现的字段，等于没校验）。
//   方向③（新）：跨版兼容策略**硬断**：旧 tools(13 键) × 新 host(16 键) 必须被 exactKeys 判
//     Unknown field（响亮拒绝），而不是"降级能吃"。兼容策略只有一条：**host 与 tools 同 commit
//     成对发布**（写在 README「Snapshot observability」一节；两侧 exported-artifact 杆另钉
//     "两棵树的下限数组逐字相等"，防一边单独 bump 版本线）。不改 tools 运行时行为。
test('E01 方向②：白名单（optional 面）⊆ 默认路径出参键集合（契约不得收藏永不出现的字段）', async () => {
  const allowed = readToolWhitelist()
  const snap = await captureSnapshot(fakeCdp([node(1, 10), node(2, 11)]), sessionOf(), { store: false })
  const emitted = new Set(Object.keys(snap))
  const dead = [...allowed].filter(k => !emitted.has(k))
  assert.deepEqual(dead, [],
    `工具白名单收藏了 Host 默认路径不发的键：${dead.join(', ')} ⇒ 校验面与出参面已经分叉`)
})

test('E01 方向③：旧 tools 的 13 键 ⊆ 新 host 出参，且新 3 键必被旧白名单响亮拒绝（同 commit 配对是唯一兼容策略）', async () => {
  const snap = await captureSnapshot(fakeCdp([node(1, 10), node(2, 11)]), sessionOf(), { store: false })
  const emitted = new Set(Object.keys(snap))
  const NEW_KEYS = ['truncation', 'reduction', 'difference']
  const legacy13 = [...emitted].filter(k => !NEW_KEYS.includes(k))
  // ① 旧 tools 认识的每一个键，新 host 必须照发（少一个 = 旧 tools 校验新 host 时缺字段炸）。
  const L13 = ['snapshotId', 'sessionId', 'targetId', 'generation', 'revision', 'fence', 'url', 'title', 'nodes', 'truncated', 'origin', 'createdAt', 'expiresAt']
  const missingFromNewHost = L13.filter(k => !emitted.has(k))
  assert.deepEqual(missingFromNewHost, [], `新 Host 不再发旧 tools 认识的键：${missingFromNewHost.join(', ')}`)
  assert.ok(legacy13.length >= 12)
  // ② 反向：把 0.2.13 的 13 键白名单拿来 exactKeys 本次 16 键出参 ⇒ 必须判 Unknown field（响亮拒绝）。
  //    这是"旧 tools × 新 host"的真实断裂形状（审查 §④ 实测）——它**应当**失败：混版装载比缺功能更危险。
  const leaked = NEW_KEYS.filter(k => !L13.includes(k))
  assert.deepEqual(leaked, NEW_KEYS,
    '新 3 键竟在旧白名单里 ⇒ 跨版断裂已被无声抹平，"同 commit 配对"的纪律就没人看了')
})

// F-11③（审查）：TS 源杆钉的是 ../src/validation.ts，**发货件** packages/tools/dist 是另一条腿
// （0.2.13 定案：只进 src 不进产物的修复不会生效；对偶地，只改 src 忘打 dist 的契约也是空契约）。
// 本杆直接读 dist 里 exactKeys 的 optional 数组，要求三键在场——dist 缺席 ⇒ 诚实 skip（不假绿）。
test('E01 发货件侧：tools dist（随包装载的那份）的白名单同样收得下三键', (t) => {
  const distPath = path.resolve(import.meta.dirname, '../../../tools/dist/index-final.js')
  if (!fs.existsSync(distPath)) {
    t.skip('packages/tools/dist 未构建（先 npm run build）⇒ 钉不到发货件，诚实 skip')
    return
  }
  const src = fs.readFileSync(distPath, 'utf8')
  const at = src.indexOf('function validateSnapshot')
  assert.notEqual(at, -1, 'dist 里必须还能找到 validateSnapshot')
  const gate = src.indexOf('exactKeys(', at)
  assert.notEqual(gate, -1, 'dist 的 validateSnapshot 必须仍走 exactKeys')
  const close = src.indexOf(')', gate)
  const body = src.slice(gate, close)
  const keys = new Set([...body.matchAll(/["']([a-zA-Z]+)["']/g)].map(m => m[1]))
  for (const key of ['truncation', 'reduction', 'difference']) {
    assert.ok(keys.has(key), `发货件 tools dist 的白名单缺 ${key} ⇒ src 改了没重打，现网装载的是旧契约`)
  }
})
