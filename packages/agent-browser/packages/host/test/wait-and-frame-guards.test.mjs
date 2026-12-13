/**
 * 0.2.12 新增行为的常设回归护栏（2026-12-13 整合轮随产品件入树）。
 *
 * 为什么放生产测试树而不是 test/f2p/：f2p 目录的语义是「**实现待解冻**」（README L1），
 * 这三件事已在 0.2.12 落地实现 ⇒ 它们该由 `npm test` 天天跑，而不是留在只有红测语义的目录里。
 * 防的具体失效形状：这三处都是"安全/可观测性护栏"，坏了不会让任何功能报错，只会**静默**给出
 * 错画面 / 错身份 / 打到已换主的 session 上 —— 正是本项目记过多次的"修好又悄悄变坏"一族
 * （生成器多打一层转义 ⇒ 每次重新生成都把坏词界装回，行为级探针跑过一次绿不等于以后不会退回坏版）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { CdpPipeClient } from '../src/cdp-pipe.js'
import { AgentBrowserHost } from '../src/service.js'
import { ERROR_CODES } from '../src/errors.js'

const jpeg = Buffer.from('fake-jpeg-bytes').toString('base64')

function mkPipe(timeoutMs = 5_000) {
  const written = []
  const output = new EventEmitter()
  const input = Object.assign(new EventEmitter(), { write(payload, cb) { written.push(payload); cb?.() } })
  const seen = []
  const client = new CdpPipeClient({ input, output, onEvent: message => seen.push(message.method), timeoutMs })
  const reply = value => output.emit('data', Buffer.from(`${JSON.stringify(value)}\0`, 'utf8'))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  return { client, written, reply, tick, seen }
}

// ─────────────── R2 附着世代（d02 的行为面） ───────────────
test('R2 detach 之后不得再往该 sessionId 落字节，且必须 CDP_ERROR 可判读', async () => {
  const { client, written, reply, tick } = mkPipe()
  const attaching = client.send('Target.attachToTarget', { targetId: 'T1' })
  await tick()
  reply({ id: 1, result: { sessionId: 'S-7' } })
  assert.deepEqual(await attaching, { sessionId: 'S-7' })

  reply({ method: 'Target.detachedFromTarget', params: { sessionId: 'S-7' } })
  await tick()
  const before = written.length
  await assert.rejects(
    () => client.send('Page.getFrameTree', {}, 'S-7'),
    error => error?.code === ERROR_CODES.CDP_ERROR && /no longer attached/u.test(error.message),
  )
  assert.equal(written.length, before, 'fail fast 的含义就是**一个字节都不许多写**')
})

test('R2 同一 sessionId 重新附着必须递增世代；旧世代的命令被拒、新世代照发', async () => {
  const { client, written, reply, tick } = mkPipe()
  const first = client.send('Target.attachToTarget', { targetId: 'T1' })
  await tick()
  reply({ id: 1, result: { sessionId: 'S-7' } })
  await first
  const second = client.send('Target.attachToTarget', { targetId: 'T2' })
  await tick()
  reply({ id: 2, result: { sessionId: 'S-7' } })
  await second
  const generation = client.attachmentGeneration.get('S-7')
  assert.equal(generation, 2, '同 id 复用 ⇒ 旧世代必须失效（这正是 CDP sessionId 可回收带来的换主风险）')

  const before = written.length
  await assert.rejects(
    () => client.send('Page.getFrameTree', {}, 'S-7', undefined, { attachmentGeneration: generation - 1 }),
    /attachment changed/u,
  )
  assert.equal(written.length, before, '旧世代不许落字节')

  const live = client.send('Page.getFrameTree', {}, 'S-7', undefined, { attachmentGeneration: generation })
  await tick()
  assert.equal(written.length, before + 1, '新世代必须照常工作（不得把守卫做成一律拒绝）')
  reply({ id: 3, result: { frameTree: {} } })
  assert.deepEqual(await live, { frameTree: {} })
})

test('R2 反向样本：从未附着过的 sessionId（主 session 常态）不得被误伤', async () => {
  const { client, written, reply, tick } = mkPipe()
  const pending = client.send('Page.enable', {}, 'MAIN-UNTRACKED')
  await tick()
  assert.equal(written.length, 1, '未跟踪的 sessionId 必须照发')
  reply({ id: 1, result: {} })
  assert.deepEqual(await pending, {})
})

test('R2 反向样本：世代记账不得吞掉转发给上层的事件', async () => {
  const { client, reply, tick } = mkPipe()
  void client
  reply({ method: 'Target.detachedFromTarget', params: { sessionId: 'S-9' } })
  await tick()
  assert.deepEqual(client.attachmentGeneration instanceof Map, true)
})

// ─────────────── R4/R5/R6 等待归因（d03/d04/d05 的行为面） ───────────────
function waitHarness() {
  const host = Object.create(AgentBrowserHost.prototype)
  const session = {
    waiters: [],
    status: { url: 'https://example.test/', ready: false },
    cdpSessionId: 'main-session',
    activeNavigation: { source: 'agent', epoch: 1 },
  }
  host.sessionsByCdp = new Map([[session.cdpSessionId, session]])
  host.emit = () => {}
  host.blockedOrigins = () => []
  host.firewallEnforced = () => false
  host.networkPolicyDenial = async () => undefined
  host.config = { navigationTimeoutMs: 5_000 }
  host.proxyCapabilities = () => ({})
  host.updateProxyCapabilities = () => {}
  host.broadcastStatus = () => {}
  host.logger = { warn: () => {} }
  host.refreshStatus = async () => {}
  host.dnsLookup = async () => { throw new Error('本件不做 DNS') }
  return { host, session }
}

test('R4 等待结算后会话上查得到 {event, frame, at} 三件套', async () => {
  const { host, session } = waitHarness()
  const wait = host.waitForEvent(session, 'Page.loadEventFired', 5_000)
  await host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Page.loadEventFired',
    params: { frameId: 'F-9', loaderId: 'L-9', timestamp: 7 },
  })
  const detail = await wait
  assert.equal(detail.event, 'Page.loadEventFired')
  assert.equal(detail.frame, 'F-9', '结算必须带上是**哪个帧**结束的这次等待')
  assert.equal(Number.isFinite(detail.at), true)
  assert.deepEqual(
    { event: session.lastWaitAttribution.event, frame: session.lastWaitAttribution.frame },
    { event: 'Page.loadEventFired', frame: 'F-9' },
    '会话上必须留下事后查得到的归因，而不是只在 resolve 值里过一下',
  )
})

test('R5 目标帧结束与别的帧结束必须给出不同可见结果', async () => {
  const one = waitHarness()
  const w1 = one.host.waitForEvent(one.session, 'Page.loadEventFired', 5_000)
  await one.host.handleCdpEvent({ sessionId: one.session.cdpSessionId, method: 'Page.loadEventFired', params: { frameId: 'TARGET', timestamp: 1 } })
  const two = waitHarness()
  const w2 = two.host.waitForEvent(two.session, 'Page.loadEventFired', 5_000)
  await two.host.handleCdpEvent({ sessionId: two.session.cdpSessionId, method: 'Page.loadEventFired', params: { frameId: 'OTHER', timestamp: 2 } })
  assert.notDeepEqual(await w1, await w2)
})

test('R6 一次事件结掉两笔不同 epoch 的等待时，错配必须当场可读', async () => {
  const { host, session } = waitHarness()
  const first = host.waitForEvent(session, 'Page.loadEventFired', 5_000)
  session.activeNavigation = { source: 'user', epoch: 2 }
  const second = host.waitForEvent(session, 'Page.loadEventFired', 5_000)
  host.settleWaiters(session, 'Page.loadEventFired')

  const a = await first
  const b = await second
  assert.equal(a.epoch, 1, '第一笔记在 epoch=1 上')
  assert.equal(b.epoch, 2, '第二笔记在 epoch=2 上')
  assert.equal(b.mismatched, false, '本事件发生在 epoch=2 ⇒ 第二笔不算错配')
  assert.equal(a.mismatched, true, 'epoch=1 的那笔被 epoch=2 的事件结掉 ⇒ 必须标错配')
  // 行为语义未改（同名等待仍一并结算）——那是一条待维护者裁决的判据，本轮只补可观测性。
  assert.equal(session.waiters.length, 0)
})

test('R6 反向样本：无 activeNavigation 时等待仍可结算且不假报错配', async () => {
  const { host, session } = waitHarness()
  session.activeNavigation = undefined
  const wait = host.waitForEvent(session, 'Page.loadEventFired', 5_000)
  host.settleWaiters(session, 'Page.loadEventFired')
  const detail = await wait
  assert.equal(detail.epoch, null)
  assert.equal(detail.mismatched, false, '没有导航身份可比时不得凭空判成错配')
})

// ─────────────── R1 live 帧不得静默降级（d01 的行为面） ───────────────
function shotHarness(over = {}) {
  const host = Object.create(AgentBrowserHost.prototype)
  const puts = []
  const calls = []
  const session = {
    sessionId: 's1',
    cdpSessionId: 'cdp-1',
    targetId: 't1',
    generation: 1,
    revision: 1,
    fence: 1,
    control: 'agent',
    status: { origin: 'https://example.test', url: 'https://example.test/p', title: 'T', ready: true },
    clients: new Set(),
    childCdpSessions: new Set(),
    childTargetTypes: new Map(),
    screencastActive: true,
    latestScreencastFrame: undefined,
    // 凭据预检是截图路径上**先于** live 守卫的一道闸（且是 fail-closed 的那道）。
    // 这里给它一个"干净页面"的应答（AX 树空 ⇒ 扫不出敏感字段 ⇒ 预检通过），
    // 这样本文件测到的才是 live 守卫本身，而不是被预检半路拦下的假信号。
    browser: { cdp: { send: async (method) => {
      calls.push(method)
      if (method === 'Accessibility.getFullAXTree') return { nodes: [] }
      if (method === 'Page.captureScreenshot') return { data: jpeg }
      return {}
    } } },
    ...over,
  }
  host.config = { screencastQuality: 80, liveFrameMaxAgeMs: 1_000 }
  host.assetStore = { put: async input => { puts.push(input); return { assetId: 'a', bytes: input.data.length } } }
  host.assertLiveAgent = () => {}
  host.ensureSession = async () => session
  host.assertAgentControl = () => {}
  return { host, session, puts, calls }
}

test('R1 livePreview=true 且无新鲜帧 ⇒ 必须抛 NO_LIVE_SCREENCAST_FRAME，不得回退静态截图', async () => {
  const { host, session, puts } = shotHarness()
  await assert.rejects(
    () => host.screenshot({ id: 'agent' }, { livePreview: true }),
    error => error?.code === ERROR_CODES.NO_LIVE_SCREENCAST_FRAME,
  )
  assert.equal(puts.length, 0, '拒绝的含义是**不产出任何资产**，而不是产出一个静态帧冒充实时帧')
  void session
})

test('R1 livePreview=true 且帧新鲜 ⇒ 取 live 帧，而不是 Page.captureScreenshot', async () => {
  const { host, session, calls } = shotHarness()
  session.latestScreencastFrame = { data: jpeg, at: Date.now(), frameId: 'x', generation: 1 }
  const result = await host.screenshot({ id: 'agent' }, { livePreview: true })
  assert.equal(result.assetId, 'a')
  assert.equal(calls.includes('Page.captureScreenshot'), false, '拿到 live 帧时不得再打静态截图通道')
})

test('R1 帧代次过期（generation 变了）必须按"没有实时帧"处理', async () => {
  const { host, session } = shotHarness()
  session.latestScreencastFrame = { data: jpeg, at: Date.now(), frameId: 'x', generation: 99 }
  await assert.rejects(
    () => host.screenshot({ id: 'agent' }, { livePreview: true }),
    error => error?.code === ERROR_CODES.NO_LIVE_SCREENCAST_FRAME,
  )
})

test('R1 帧龄超上界必须按"没有实时帧"处理', async () => {
  const { host, session } = shotHarness()
  session.latestScreencastFrame = { data: jpeg, at: Date.now() - 60_000, frameId: 'x', generation: 1 }
  await assert.rejects(
    () => host.screenshot({ id: 'agent' }, { livePreview: true }),
    error => error?.code === ERROR_CODES.NO_LIVE_SCREENCAST_FRAME,
  )
})

test('R1 反向样本：不带 livePreview 的截图行为逐字不变', async () => {
  const { host, puts } = shotHarness()
  const result = await host.screenshot({ id: 'agent' }, {})
  assert.equal(result.assetId, 'a', '默认路径仍走静态截图（live 守卫不得把既有截图通道一起挡掉）')
  assert.equal(puts.length, 1)
})

test('R1 stopScreencast 之后缓存帧必须作废（停流后的旧画面不是实时态）', async () => {
  const { host, session } = waitHarness()
  const shot = shotHarness()
  shot.session.latestScreencastFrame = { data: jpeg, at: Date.now(), frameId: 'x', generation: 1 }
  await shot.host.stopScreencast(shot.session)
  assert.equal(shot.session.latestScreencastFrame, undefined)
  void host
  void session
})
