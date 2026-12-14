/**
 * d28-o3-shadow-record-only.f2p.mjs —— origin 每动作前置·影子记账（只记账，不拦截）专用杆
 *
 * 状态：**开关缺省关**，本杆在无配置改动下即可跑（不依赖任何 profile 写入）。
 * 判据来源与开启判据：docs/ORIGIN-C-20261214.md。
 *
 * 判据（每条都有唯一格名，便于逐格对账）：
 *   SC-0   尺子自校验：桩给得出节点、换站真改 origin、B 确实没进批准集。红杆若红只能红在缺行为。
 *   SC-F1  缺省必须关：不传 config 时 host.config.originShadowRecord === false（base 树=undefined ⇒ 预期红）。
 *   SC-F2  真记账五要素：开=origin、动作名、批准集、wouldBlock、时刻（ISO+epochMs 双格式）一条不少。
 *   SC-F3  动作名逐入口：click/type/scroll/press 四个入口各记自己的名字（不是糊成一团）。
 *   SC-F4  关＝零读数：flag=false 时同场景必须一条都不发（假影子/常开影子都是坏）。
 *   SC-F5  已批站不误记：批准集内动作不产读数（读数=wouldBlock 的代理，掺水就没法算白挡率）。
 *   SC-F6  不读页面：读数字段=白名单键集，值里不许出现按钮文案/输入值（凭据代理）。
 *   SC-F6b logger 通道：一条记录=一行 warn 落 DSH 日志（一周读数的持久化腿）；关时零行。
 *   SC-F7  计数器：host.originShadowHits 逐条递增。
 *   SC-P1  （P2P）纯旁路真不拦：开=换站后 click 仍 ok:true 且输入真落地（在 base 上也绿=同读数）。
 *   SC-P2  （P2P）观察面不锁：换站后 snapshot 可用。
 *   SC-P3  （P2P）恢复面不锁：换站后带批准 navigate 回已批站可用。
 *   SC-P4  （P2P）同站连击零误拒（开关开着一路放行）。
 *   SC-N1  （结构）ORIGIN_CHANGED 码存在且**永不从动作路径抛出**（影子若偷偷拦，这格红）。
 *
 * 跑法（本目录 README §1 口径：用 glob/文件，不传目录）：
 *   cd <树根>/packages/host && node --test test/f2p/d28-o3-shadow-record-only.f2p.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ERROR_CODES } from '../../src/errors.js'
import { navigationActionHash } from '../../src/protocol.js'
import { AgentBrowserHost } from '../../src/service.js'

const A = 'http://127.0.0.1:9911'
const B = 'http://127.0.0.1:9912'
const SLEEP = ms => new Promise(resolve => setTimeout(resolve, ms))
const RECORD_EVENT = 'origin-shadow-record'
const LOG_PREFIX = 'agent-browser: origin-shadow-record'
const SECRET_TEXT = 'TYPED-SECRET-CANARY'
const RECORD_KEYS = ['schema', 'at', 'epochMs', 'sessionId', 'action', 'origin', 'approved', 'wouldBlock', 'enforced']

class FakeCdp {
  constructor() {
    this.calls = []
    this.originOverride = null
    this.onLoad = undefined
    this.dispatchedInputs = 0
  }
  async send(method, params, sessionId) {
    this.calls.push({ method, params, sessionId })
    if (method === 'Input.dispatchMouseEvent' || method === 'Input.dispatchKeyEvent' || method === 'Input.insertText') this.dispatchedInputs += 1
    const url = this.originOverride ?? 'about:blank'
    if (method === 'Target.createBrowserContext') return { browserContextId: 'ctx-1' }
    if (method === 'Target.createTarget') return { targetId: 'tgt-1' }
    if (method === 'Target.attachToTarget') return { sessionId: 'cdp-1' }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url, title: 'T' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-main', url } } }
    if (method === 'Page.navigate') {
      this.originOverride = params.url
      queueMicrotask(() => this.onLoad?.(sessionId))
      return { frameId: 'frame-main' }
    }
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 1 }, { id: 2 }] }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: [{ role: { value: 'button' }, name: { value: 'SubmitButtonLabel' }, backendDOMNodeId: 1 }] }
    }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    return {}
  }
}

async function fixture(t, { extraConfig = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'd28-o3-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = new FakeCdp()
  const agent = { id: 'd28-o3' }
  const logs = []
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: {
      assetRootDir: root,
      navigationTimeoutMs: 200,
      width: 800,
      height: 600,
      browserProcessScope: 'shared',
      blockPrivateNetwork: true,
      allowedPrivateOrigins: [A, B],
      ...extraConfig,
    },
    browser: { cdp, async close() {} },
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    logger: { warn: (...a) => logs.push(a.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')) },
  })
  await host.init()
  cdp.onLoad = sessionId => {
    const session = (sessionId ? host.sessionsByCdp.get(sessionId) : undefined) ?? host.sessions.get(agent.id)
    if (session) host.handleCdpEvent({ sessionId: session.cdpSessionId, method: 'Page.loadEventFired', params: {} })
  }
  t.after(() => host.dispose())
  const records = []
  host.on(RECORD_EVENT, (sessionId, record) => records.push({ sessionId, ...record }))
  return { host, cdp, agent, records, logs }
}

const bind = snap => ({
  snapshotId: snap.snapshotId, revision: snap.revision, fence: snap.fence,
  sessionId: snap.sessionId, targetId: snap.targetId, generation: snap.generation,
})

function tokenFor(origin, tag) {
  return {
    approvalRequestId: `d28-${tag}`,
    sessionId: 'd28-o3',
    origin,
    actionHash: navigationActionHash('d28-o3', origin),
    nonce: `d28-nonce-${tag}-0123456789`,
    expiresAt: Date.now() + 60_000,
    singleUse: true,
  }
}

// 页面（非宿主驱动）自己换站：originOverride 与 Page.frameNavigated 必须一起做，否则桩只是谎报 origin
async function pageMovesTo(host, cdp, agent, target = B) {
  const session = host.sessions.get(agent.id)
  cdp.originOverride = `${target}/pwn`
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Page.frameNavigated',
    params: { frame: { id: 'frame-main', url: `${target}/pwn` } },
  })
  await SLEEP(40)
}

const doAction = (host, agent, snap, kind) => {
  const node = snap.nodes.find(n => n.role === 'button')
  if (kind === 'click') return host.click(agent, { ...bind(snap), nodeId: node.nodeId })
  if (kind === 'type') return host.type(agent, { ...bind(snap), nodeId: node.nodeId, text: SECRET_TEXT })
  if (kind === 'scroll') return host.scroll(agent, { ...bind(snap), deltaY: 240 })
  return host.press(agent, { ...bind(snap), key: 'Enter' })
}

// ─────────────────────────────────────────────────────────────────────────
// SC-0 尺子自校验
// ─────────────────────────────────────────────────────────────────────────
test('SC-0 自校验：桩给得出节点、换站真改 origin、未批站确实没进批准集', async t => {
  const { host, cdp, agent } = await fixture(t)
  await host.navigateUser(agent, `${A}/`)
  const snap = await host.snapshot(agent)
  assert.ok(snap.nodes.some(n => n.role === 'button'), '桩必须给出可点节点（否则后面的红是桩坏）')
  await pageMovesTo(host, cdp, agent)
  const st = await host.status(agent)
  assert.equal(st.origin, B, '换站必须真把 status.origin 改到 B')
  assert.deepEqual(st.approvedOrigins, [A], 'A 仍在批准集，B 必须没被批准')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F1 缺省必须关（F2P：base 树此格 undefined ≠ false ⇒ 预期红）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F1 缺省关：不传 config 时 host.config.originShadowRecord === false（未授权=不记也不拦）', async t => {
  const { host } = await fixture(t)
  assert.equal(host.config.originShadowRecord, false,
    '缺省不是 false ⇒ 影子在维护者没点头前就活了（或根本没这个开关=base）')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F2 真记账五要素（F2P：base 无读数 ⇒ 预期红）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F2 开=换站后 click 记一条：origin/action/approved/wouldBlock/时刻 五要素齐全', async t => {
  const { host, cdp, agent, records } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  const before = Date.now()
  const snap = await host.snapshot(agent)
  await doAction(host, agent, snap, 'click')
  await SLEEP(20)
  assert.equal(records.length, 1, `必须恰有一条影子读数，实得 ${records.length}`)
  const r = records[0]
  assert.equal(r.schema, 'origin-shadow-record/v1')
  assert.equal(r.origin, B, '读数必须交出当前 origin')
  assert.equal(r.action, 'click', '读数必须交出动作名')
  assert.deepEqual(r.approved, [A], '读数必须交出批准集')
  assert.equal(r.wouldBlock, true, '读数必须交出"本应拦截"')
  assert.equal(r.enforced, false, '影子读数必须自证没拦（与真拦法区分）')
  const atMs = Date.parse(r.at)
  assert.ok(Number.isFinite(atMs) && atMs >= before - 5_000 && atMs <= Date.now() + 5_000, 'at 必须是可解析 ISO 时刻')
  assert.ok(Number.isInteger(r.epochMs) && Math.abs(r.epochMs - before) < 60_000, 'epochMs 必须与动作时刻同量级')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F3 动作名逐入口（F2P：base 无读数）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F3 click/type/scroll/press 四入口各记自己的动作名（不是糊成一团）', async t => {
  const { host, cdp, agent, records } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  for (const kind of ['click', 'type', 'scroll', 'press']) {
    const snap = await host.snapshot(agent)
    await doAction(host, agent, snap, kind)
    await SLEEP(10)
  }
  const names = records.map(r => r.action)
  assert.deepEqual(names, ['click', 'type', 'scroll', 'press'], `动作名逐入口必须对上，实得 ${JSON.stringify(names)}`)
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F4 关＝零读数（在 base 上"碰巧"绿——它守的是 shadow 的缺省语义，不是行为差异）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F4 关=零读数：originShadowRecord=false 时同场景一条都不发', async t => {
  const { host, cdp, agent, records } = await fixture(t, { extraConfig: { originShadowRecord: false } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  const snap = await host.snapshot(agent)
  await doAction(host, agent, snap, 'click')
  await doAction(host, agent, snap, 'press')
  await SLEEP(20)
  assert.equal(records.length, 0, '关了还发读数 ⇒ 开关是假的')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F5 已批站不误记（读数必须恰好是 wouldBlock 的代理）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F5 已批站动作不产读数（掺水读数=白挡率算不准）', async t => {
  const { host, cdp, agent, records } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.open(agent)
  await host.navigate(agent, { url: `${A}/`, expectedOrigin: A, approval: tokenFor(A, 'f5') })
  for (let i = 0; i < 3; i += 1) {
    const snap = await host.snapshot(agent)
    await doAction(host, agent, snap, 'click')
  }
  await SLEEP(20)
  assert.equal(records.length, 0, `批准站内动作不该记，实得 ${records.length} 条`)
  await pageMovesTo(host, cdp, agent)
  const snap = await host.snapshot(agent)
  await doAction(host, agent, snap, 'click')
  await SLEEP(20)
  assert.equal(records.length, 1, '换到未批站后必须记 1 条（F5 反向：漏记也是坏）')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F6 不读页面正文/凭据（键集白名单 + 值里禁出现按钮文案与输入内容）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F6 读数不碰页面：字段=白名单键集，值不含页面文案/输入内容', async t => {
  const { host, cdp, agent, records } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  const snap = await host.snapshot(agent)
  await doAction(host, agent, snap, 'type')
  await doAction(host, agent, snap, 'click')
  await SLEEP(20)
  assert.equal(records.length, 2, '前置：两条 wouldBlock 读数')
  for (const r of records) {
    assert.deepEqual(Object.keys(r).sort(), [...RECORD_KEYS].sort(), `读数字段必须=白名单，实得 ${JSON.stringify(Object.keys(r))}`)
    const line = JSON.stringify(r)
    assert.ok(!line.includes('SubmitButtonLabel'), '读数不许带页面元素文案')
    assert.ok(!line.includes(SECRET_TEXT), '读数不许带模型输入内容（凭据代理）')
    assert.ok(!line.includes('/pwn'), '读数只到 origin，不到 path')
  }
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F6b logger 通道（一周读数的持久化腿：一条记录=一行 warn；关时零行）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F6b logger：开=每条落一行 origin-shadow-record warn；关=零行', async t => {
  const on = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await on.host.navigateUser(on.agent, `${A}/`)
  await pageMovesTo(on.host, on.cdp, on.agent)
  const snapOn = await on.host.snapshot(on.agent)
  await doAction(on.host, on.agent, snapOn, 'click')
  await SLEEP(20)
  const onLines = on.logs.filter(l => l.includes(LOG_PREFIX))
  assert.equal(onLines.length, 1, `开时必须有 1 行持久 warn，实得 ${onLines.length}`)
  assert.ok(onLines[0].includes(B), 'warn 行内必须可 grep 到 origin（一周统计的口径）')

  const off = await fixture(t, { extraConfig: { originShadowRecord: false } })
  await off.host.navigateUser(off.agent, `${A}/`)
  await pageMovesTo(off.host, off.cdp, off.agent)
  const snapOff = await off.host.snapshot(off.agent)
  await doAction(off.host, off.agent, snapOff, 'click')
  await SLEEP(20)
  assert.equal(off.logs.filter(l => l.includes(LOG_PREFIX)).length, 0, '关时零行（缺省静默）')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-F7 计数器（F2P：base 无此字段）
// ─────────────────────────────────────────────────────────────────────────
test('SC-F7 计数器逐条递增（host.originShadowHits），关时不涨', async t => {
  const on = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await on.host.navigateUser(on.agent, `${A}/`)
  await pageMovesTo(on.host, on.cdp, on.agent)
  const snap = await on.host.snapshot(on.agent)
  await doAction(on.host, on.agent, snap, 'click')
  await doAction(on.host, on.agent, snap, 'press')
  await SLEEP(20)
  assert.equal(on.host.originShadowHits, 2, '两条 wouldBlock ⇒ 计数 2')
  const off = await fixture(t)
  await off.host.navigateUser(off.agent, `${A}/`)
  await pageMovesTo(off.host, off.cdp, off.agent)
  const snapOff = await off.host.snapshot(off.agent)
  await doAction(off.host, off.agent, snapOff, 'click')
  await SLEEP(20)
  assert.ok(!off.host.originShadowHits, '关 ⇒ 计数不启动')
})

// ─────────────────────────────────────────────────────────────────────────
// SC-P*（P2P）旁路腿：未贴态与已贴态都必须绿（这些钉的是不得改变的行为）
// ─────────────────────────────────────────────────────────────────────────
test('SC-P1（P2P）纯旁路：开=换站后 click 仍放行且输入真落地', async t => {
  const { host, cdp, agent } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  const before = cdp.dispatchedInputs
  const snap = await host.snapshot(agent)
  const r = await doAction(host, agent, snap, 'click')
  assert.equal(r.ok, true, '影子把动作拦了 ⇒ 不是纯旁路（这就是 M-block 变异要抓的）')
  assert.ok(cdp.dispatchedInputs > before, '被记账的动作必须照常产生输入（零抑制）')
})

test('SC-P2（P2P）观察面不锁：开=换站后 snapshot 可用', async t => {
  const { host, cdp, agent } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  const snap = await host.snapshot(agent)
  assert.ok(snap.nodes.some(n => n.role === 'button'), '影子把观察面带崩 ⇒ 看不见自己在哪')
})

test('SC-P3（P2P）恢复面不锁：开=换站后带批准可导航回已批站', async t => {
  const { host, cdp, agent } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  const back = await host.navigate(agent, { url: `${A}/x`, expectedOrigin: A, approval: tokenFor(A, 'p3') })
  assert.equal(back.origin, A, '恢复通道被影子堵死 ⇒ 会话锁死')
})

test('SC-P4（P2P）同站连击零误拒：开关开着 5 click+2 scroll+1 press 一路放行', async t => {
  const { host, agent } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  for (let i = 0; i < 5; i += 1) {
    const snap = await host.snapshot(agent)
    assert.equal((await doAction(host, agent, snap, 'click')).ok, true, `第 ${i} 次同站 click 被影子误伤`)
  }
  const snap = await host.snapshot(agent)
  assert.equal((await doAction(host, agent, snap, 'scroll')).ok, true)
  assert.equal((await doAction(host, agent, snap, 'press')).ok, true)
})

// ─────────────────────────────────────────────────────────────────────────
// SC-N1 结构：码在、但影子永不从动作路径抛出它
// ─────────────────────────────────────────────────────────────────────────
test('SC-N1 ORIGIN_CHANGED 码存在且影子动作路径永不抛（M-block 变异在这里现形）', async t => {
  assert.equal(ERROR_CODES.ORIGIN_CHANGED, 'ORIGIN_CHANGED', '影子树必须带独立码（与真落法同形状，读数可互核）')
  const { host, cdp, agent } = await fixture(t, { extraConfig: { originShadowRecord: true } })
  await host.navigateUser(agent, `${A}/`)
  await pageMovesTo(host, cdp, agent)
  for (const kind of ['click', 'type', 'scroll', 'press']) {
    const fresh = await host.snapshot(agent)
    try {
      await doAction(host, agent, fresh, kind)
    } catch (error) {
      assert.notEqual(error?.code, ERROR_CODES.ORIGIN_CHANGED, `${kind} 被影子拦了 ⇒ 伪旁路`)
      throw error
    }
  }
})
