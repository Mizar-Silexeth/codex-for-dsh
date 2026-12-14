/**
 * F2P 草案杆 e07（差量闸 · 配置必须真的接到服务面）｜任务号 P0-20261213-①②③
 *
 * 为什么要单独一根：前面 e02–e06 测的都是 `captureSnapshot` 纯函数。
 * 本战役在 SRC 里定过案——**运行时真身是 AgentBrowserHost**，只测纯函数会漏掉整类缺陷：
 *   "默认值写对了但没往下传 / 传了但键名拼错 / 配置没校验 ⇒ 现网静默走另一条路"。
 * 参照件那侧的同族判词是 `M-101`：同一份源、两个出口，出口不校同源迟早各走各路。
 *
 * 本杆还钉一条维护者最在意的护栏：**默认配置下服务面不得出现任何新字段**
 * ——换判据属行为变更，必须先 `shadow` 采够 `OP-03` 的账，再由维护者择期切 'byte'。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AgentBrowserHost } from '../../src/service.js'

// 资产根放在**写域内**的 _probe 目录：不污染 work/（否则 diff 会把探针目录当成产物），
// 也不需要任何删除动作来收尾。
const PROBE_ROOT = path.resolve(import.meta.dirname, '../../../../_probe/assets')
const wide = (n, mutate = -1) => Array.from({ length: n }, (_, i) => ({
  role: { value: 'button' },
  name: { value: i === mutate ? 'MUTATED-NODE' : `node-${i}-${'p'.repeat(36)}` },
  ignored: false,
  backendDOMNodeId: 7000 + i,
}))

class StubCdp {
  constructor() {
    this.nodes = wide(60)
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }

  async send(method, params = {}) {
    if (method === 'Target.createBrowserContext') return { browserContextId: `ctx-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `tgt-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: 'https://wiring.test/', title: 'W' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://wiring.test/' } } }
    if (method === 'Page.navigate') return { frameId: 'main' }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1 }] }
    if (method === 'Accessibility.getFullAXTree') return { nodes: this.nodes }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    void params
    return {}
  }
}

async function boot(t, config = {}) {
  const root = path.join(PROBE_ROOT, `${process.pid}-${Math.random().toString(16).slice(2)}`)
  await fsp.mkdir(root, { recursive: true })
  const cdp = new StubCdp()
  const agent = { id: 'session-wiring-1' }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: root, navigationTimeoutMs: 500, browserProcessScope: 'shared', ...config },
    browser: { cdp, async close() {}, async start() {} },
    logger: { warn() {} },
  })
  await host.init()
  t.after(() => host.dispose().catch(() => {}))
  return { host, agent, cdp }
}

test('E07 默认配置：服务面不得出现字节账/交付标记（换判据必须先影子、必须先授权）', async t => {
  const { host, agent, cdp } = await boot(t)
  await host.open(agent)
  const first = await host.snapshot(agent)
  assert.equal(first.difference.reason, 'no-base')
  cdp.nodes = wide(60, 11)
  const second = await host.snapshot(agent)
  assert.equal(second.difference.bytes, undefined, '默认 count 路径不许偷偷开始记账')
  assert.equal(second.difference.gate, undefined, '默认路径不得出现闸来源字段')
  assert.equal(second.difference.delivered, undefined, '默认路径绝不差分化交付')
  assert.ok(second.nodes.every(n => typeof n.name === 'string' && n.name.length > 0), '默认仍发全量文本')
})

test('E07 byte 闸 + deltaDelivery：服务面第二拍只回骨架（收益真兑现）', async t => {
  const { host, agent, cdp } = await boot(t, { differenceGate: 'byte', deltaDelivery: true })
  await host.open(agent)
  await host.snapshot(agent)
  cdp.nodes = wide(60, 4)
  const second = await host.snapshot(agent)
  assert.equal(second.difference.delivered, true, '配置到位后必须兑现差分化交付')
  assert.ok(second.difference.bytes.saved >= 1000, `省额必须过地板（实测 ${second.difference.bytes?.saved}）`)
  const untouched = second.nodes.find(n => n.nodeId !== 'n5')
  assert.equal(untouched.name, undefined, '未变更节点必须退化为骨架')
  assert.ok(second.nodes.some(n => n.nodeId === 'n5' && n.name === 'MUTATED-NODE'), '变更节点必须带全文')
})

test('E07 shadow 闸：字节账在场，但交付判决与默认逐字相同（先量不改）', async t => {
  const { host, agent, cdp } = await boot(t, { differenceGate: 'shadow' })
  await host.open(agent)
  const a = await host.snapshot(agent)
  cdp.nodes = wide(60, 9)
  const b = await host.snapshot(agent)
  assert.ok(b.difference.bytes, '影子模式必须留下 OP-03 要的字节账')
  assert.equal(b.difference.gate.mode, 'byte', '账里要写明"按字节闸会怎么判"')
  assert.equal(b.difference.delivered, undefined, '影子不得兑现收益')
  assert.ok(b.nodes.every(n => typeof n.name === 'string'), '影子模式下全量文本照旧（用户侧零变化）')
  void a
})

test('E07 配置校验：非法闸名 / 非正地板 / 非布尔开关必须在装配期就抛', async t => {
  for (const config of [
    { differenceGate: 'nope' },
    { differenceFloorBytes: 0 },
    { differenceFloorBytes: 1.5 },
    { differenceRatioNumerator: 11, differenceRatioDenominator: 10 },
    { deltaDelivery: 'yes' },
  ]) {
    await assert.rejects(
      () => boot(t, config),
      err => err?.code === 'INVALID_ARGUMENT' || err?.message?.includes('must be'),
      `非法配置必须被拦：${JSON.stringify(config)}`,
    )
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// F-02 · Config 面接线杆（2026-12-14 修复轮，任务 §B-6）
//
// 上面全部走的是**直接构造 AgentBrowserHost** 的路径——那正是审查指出的半接线形状：
// 键只要不在 `packages/host/index.js` 的插件 Config schema 里，写进 cordis.patch.yml
// 就会被 schema 丢弃，维护者从配置面**永远拨不到** shadow/byte。本杆强制走 Config 面：
//   1. 取 index.js 导出的真 `Config` schema，`parse()` 注入的 differenceGate:'shadow'；
//   2. 断言 parse **没把未知键丢掉**（round-2 五键必须在 schema 上声明）；
//   3. 把 parse 产物原样喂进 boot() ⇒ 服务面必须出现 shadow 的字节账。
// 任何一环断掉，shadow 采账在现网就无法执行（= 审查的"配置没接上"复发）。
//
// 装载细节（诚实声明）：host 树**按设计不携带** cordis/schemastery（装配发生在宿主 profile），
// 所以本杆用 `module.register()` 给这两个包名做只读重定向：schemastery 挂到 tools 树
// node_modules 里的**原件**（不是 mock——parse/校验语义与现网一致，这才叫 Config 面）。
// 键"声明在 schema 上"的可核验痕迹 = **默认值会被填充 + 非法值会被拒**；
// 未声明的键在 schemastery 里只是透传（没有默认也没有校验），而真正的现网宿主（cordis）
// 会**直接丢弃未声明键**（本战役实测记录）。两头都钉住，才不是"看起来接上了"。
// Layout-agnostic resolution of the schemastery ORIGINAL (never a mock): a pnpm-style
// tree keeps it under packages/tools/node_modules, while an npm-workspace install hoists
// it to the repository root. Both are the same published package, so the parse/validate
// semantics this rod depends on are identical either way.
function resolveSchemasteryOriginal() {
  const candidates = [
    '../../../../packages/tools/node_modules/@deepseek-ai/schemastery/lib/index.mjs',
    '../../../../../../node_modules/@deepseek-ai/schemastery/lib/index.mjs',
  ].map(relative => fileURLToPath(new URL(relative, import.meta.url)))
  return candidates.find(candidate => fs.existsSync(candidate))
}

async function loadHostConfigSchema() {
  const { register } = await import('node:module')
  const schemasteryFile = resolveSchemasteryOriginal()
  if (schemasteryFile === undefined) {
    return undefined
  }
  const toolsSchemastery = pathToFileURL(schemasteryFile).href
  register('data:text/javascript,' + encodeURIComponent(`
    export async function resolve(specifier, context, next) {
      if (specifier === '@deepseek-ai/cordis') return { url: 'data:text/javascript,export class Service { static init = Symbol("service.init"); static inject = [] }; export default Service', shortCircuit: true }
      if (specifier === '@deepseek-ai/schemastery') return { url: ${JSON.stringify(toolsSchemastery)}, shortCircuit: true }
      return next(specifier, context)
    }
  `), import.meta.url)
  return (await import('../../index.js')).Config
}

test('E07 Config 面：插件 schema parse 出的 shadow 必须能拨动服务面的字节账（不是只能直接构造）', async t => {
  const Config = await loadHostConfigSchema()
  if (Config === undefined) {
    t.skip('@deepseek-ai/schemastery 原件不可解析（未安装依赖？）⇒ Config 面无法验证，不假绿')
    return
  }
  assert.equal(typeof Config, 'function', 'index.js 必须导出可解析配置的插件 Config schema（schemastery：schema 即可调用件）')
  // ① 默认值被填充 ⇒ 键**真的声明在 schema 上**（未声明的键没有默认值可谈）。
  const bare = Config({})
  for (const [key, want] of [
    ['differenceGate', 'count'],
    ['deltaDelivery', false],
    ['differenceFloorBytes', 1000],
    ['differenceRatioNumerator', 7],
    ['differenceRatioDenominator', 10],
    // 0.2.17 · 跨拍稳定身份的**回退键**也必须走配置面：键只在 service.js 的默认值里、不在插件
    // Config schema 里 ⇒ profile 写了被宿主丢弃，"false 回位置号"这条回退在现网拨不动（F-02 同族）。
    ['stableNodeIds', true],
    // 0.2.17 · origin 影子记账同理：键没声明进 Config ⇒ 「profile 写了 true 才记」这条启用路径
    // 在现网根本拨不动（同族半接线）。缺省必须是 false——影子不得在无人点头时自己活。
    ['originShadowRecord', false],
  ]) {
    assert.ok(key in bare, `${key} 未声明进 Config schema ⇒ 现网 cordis 会把它丢掉（shadow 采账在配置面拨不动）`)
    assert.deepEqual(bare[key], want, `${key} 的默认值必须照 protocol.js/service.js 的口径（实测 ${bare[key]}）`)
  }
  // ② 非法值在 Config 面就被拦 ⇒ 五键不是透传的字符串，而是真校验。
  assert.throws(() => Config({ differenceGate: 'nope' }), 'differenceGate 必须受 union 校验')
  assert.throws(() => Config({ differenceFloorBytes: 0 }), 'floorBytes 必须受 min 校验（界照 protocol.js）')
  assert.throws(() => Config({ deltaDelivery: 'yes' }), 'deltaDelivery 必须是布尔')
  // ③ parse 出的 shadow 产物喂进服务面 ⇒ 字节账必须**真的出现**（不是只进 src 不进服务）。
  const parsed = Config({ differenceGate: 'shadow' })
  assert.equal(parsed.differenceGate, 'shadow', 'parse 必须把 shadow 原样带出')
  // （firewallMode 覆成 best-effort：本杆用注入浏览器 boot，Config 默认 'required' 的拒绝形状是另一根杆的事。）
  const { host, agent, cdp } = await boot(t, { ...parsed, firewallMode: 'best-effort' })
  await host.open(agent)
  await host.snapshot(agent)
  cdp.nodes = wide(60, 9)
  const b = await host.snapshot(agent)
  assert.ok(b.difference.bytes, '从 Config 面注入的 shadow 必须在服务面留下字节账（否则=配置没接上）')
  assert.equal(b.difference.gate.mode, 'byte', '影子账里要写明"按字节闸会怎么判"')
  assert.equal(b.difference.delivered, undefined, 'shadow 不得兑现交付，只采账')
})
