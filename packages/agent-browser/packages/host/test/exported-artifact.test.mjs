import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const artifactSource = new URL('../index-final.js', import.meta.url)
const toolsRoot = new URL('../../tools/', import.meta.url)
const artifactTemp = await fs.mkdtemp(path.join(fileURLToPath(toolsRoot), '.host-artifact-test-'))
const artifactPath = path.join(artifactTemp, 'index-final.js')
await fs.copyFile(artifactSource, artifactPath)
after(() => fs.rm(artifactTemp, { recursive: true, force: true }))
const Artifact = await import(pathToFileURL(artifactPath))

// 本轮合入的版本下限，提到模块作用域：既给下面的产物杆用，也给"host/tools 两树下限逐字相等"
// 的跨版配对杆用（两处读同一个来源，防一根改了另一根没跟着改）。0.2.17 = 跨拍稳定身份 + 启动取证 + origin 影子记账。
const MIN_VERSION = [0, 2, 17]

class ArtifactCdp {
  constructor() {
    this.calls = []
    this.url = 'about:blank'
    this.targetSequence = 0
    this.contextSequence = 0
    this.cdpSequence = 0
  }
  async send(method, params = {}, sessionId) {
    this.calls.push({ method, params, sessionId })
    if (method === 'Target.createBrowserContext') return { browserContextId: `context-${++this.contextSequence}` }
    if (method === 'Target.createTarget') return { targetId: `target-${++this.targetSequence}` }
    if (method === 'Target.attachToTarget') return { sessionId: `cdp-${++this.cdpSequence}` }
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.url, title: 'Artifact' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: this.url } } }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: [{ role: { value: 'button' }, name: { value: 'Continue' }, backendDOMNodeId: 1 }] }
    }
    if (method === 'DOM.describeNode') return { node: { attributes: [] } }
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0, 10, 0, 10, 20, 0, 20] } }
    return {}
  }
}

test('production Host export contains the AB-5/AB-3/AB-10/AB-11 fixes', async () => {
  const source = await fs.readFile(new URL('../index-final.js', import.meta.url), 'utf8')
  assert.match(source, /Fetch\.continueResponse/u)
  assert.match(source, /commands:\s*\["selectAll"\]/u)
  assert.match(source, /Target\.createBrowserContext/u)
  assert.match(source, /CREDENTIAL_VISIBLE/u)
  assert.match(source, /launchSandboxChromium/u)
  assert.match(source, /noSandbox is not supported/u)
  assert.match(source, /FIREWALL_UNAVAILABLE/u)
  assert.match(source, /firewallMode/u)
  assert.match(source, /acquireFirewallSlot/u)
  assert.match(source, /preflightFirewallSlot/u)
  assert.match(source, /verifyInstallation/u)
  const pkg = JSON.parse(await fs.readFile(new URL('../../../package.json', import.meta.url), 'utf8'))
  // 版本口径（2026-12-13 B2 轮改写法）：这里原先是一行字面量 `assert.equal(pkg.version, '0.2.8')`，
  // 于是每次 bump 都会**必然**把这根杆变红（参照件 线 内部状态册 §4.3 也记过"包内版本串与包版脱钩"）。
  // 字面量证明不了任何事——产物 index-final.js 里根本没有版本串可比对（现查 `0` 命中）。
  // 真正要防的失效是「**打进包的是比预期更旧的树**」，所以改判成下限 + 形态两条：
  //   ① 必须是 x.y.z 纯数字 semver（挡住 0.2.8-sidebar-p2 这类带后缀的临时件被当正式版）；
  //   ② 必须 ≥ 0.2.17（0.2.17 = 跨拍稳定 nodeId + 启动失败取证 + origin 影子记账件；低于它 ⇒ 这次构建不含本轮能力，红）。
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u, `pkg.version 必须是纯数字 semver，实得 ${pkg.version}`)
  const parts = pkg.version.split('.').map(Number)
  // 逐位比较（高位优先）：写成数值三元比较而不是拼数，避免 0.1.99 这类被拼成"不小于 0.2.13"的假绿。
  const cmp = parts.reduce((acc, part, index) => acc !== 0 ? acc : part - MIN_VERSION[index], 0)
  assert.ok(cmp >= 0, `pkg.version ${pkg.version} 低于本轮合入下限 ${MIN_VERSION.join('.')} ⇒ 产物不含该版本的能力`)
  assert.equal(pkg.scripts.prepack, 'npm run build && npm run check')
})

test('F-01/F-18 跨版配对：host 与 tools 两棵树的合入版本下限必须逐字相等', async () => {
  // 契约杆（e01）钉"两侧键集合当场对得上"；这条钉"两棵树的**发布线**同进退"。
  // tools 侧 exported-artifact 自己有一份 MIN_VERSION 字面量。两边各写各的，
  // 一次只 bump 一侧 = 悄悄制造"16 键产物 vs 13 键白名单"的跨版断裂（README 已定策略：同 commit 成对发布）。
  // 本杆不 import tools 测试，而是把它源码里那一行读回来比字面量——这样它才会真的拦单边 bump。
  const toolsTest = await fs.readFile(new URL('../../tools/tests/exported-artifact.test.ts', import.meta.url), 'utf8')
  const toolsMin = /const MIN_VERSION = \[(\d+),\s*(\d+),\s*(\d+)\]/u.exec(toolsTest)
  assert.ok(toolsMin, 'tools 侧 exported-artifact 必须仍用 `const MIN_VERSION = [a, b, c]` 写法（本杆靠它读下限）')
  const toolsFloor = [Number(toolsMin[1]), Number(toolsMin[2]), Number(toolsMin[3])]
  assert.deepEqual(toolsFloor, MIN_VERSION,
    `host 树版本下限 [${MIN_VERSION.join(', ')}] 与 tools 树 [${toolsFloor.join(', ')}] 不等 ⇒ 有一侧单独 bump，跨版配对破裂`)
})

test('production Host export fails closed for required shared Chromium', () => {
  const ctx = {
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    agents: new Map(),
    connection: {},
    logger: { warn() {} },
    reflect: { provide() {} },
  }
  assert.throws(() => new Artifact.AgentBrowserService(ctx, {
    firewallMode: 'required',
    browserProcessScope: 'shared',
  }), { code: 'INVALID_ARGUMENT' })
})

test('production Host export executes the fixed service contract', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-artifact-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = new ArtifactCdp()
  const agent = { id: 'artifact-session' }
  const ctx = {
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    agents: new Map([[agent.id, agent]]),
    connection: {},
    logger: { warn() {} },
    reflect: { provide() {} },
  }
  const service = new Artifact.AgentBrowserService(ctx, { assetRootDir: root, navigationTimeoutMs: 20, browserProcessScope: 'shared' })
  service.host.browser = { cdp, async close() {} }
  service.host.assetStore = { async put(input) { return { assetId: 'asset', bytes: input.data.length } }, async close() {} }
  t.after(() => service.host.dispose())
  assert.equal(Artifact.name, 'dsh-agent-browser-host')
  assert.deepEqual(Artifact.inject, ['webServer', 'connection', 'agents'])
  const opened = await service.open(agent)
  assert.equal(opened.targetId, 'target-1')
  const snapshot = await service.snapshot(agent)
  assert.equal(snapshot.sessionId, agent.id)
  assert.equal(snapshot.targetId, opened.targetId)
  assert.equal(snapshot.generation, opened.generation)
  const takeover = await service.requestUserTakeover(agent, { reason: 'authentication' })
  assert.deepEqual(takeover, { ok: true, control: 'user', revision: service.host.sessions.get(agent.id).revision, fence: service.host.sessions.get(agent.id).fence })
  assert.ok(cdp.calls.some(call => call.method === 'Target.createBrowserContext'))
  assert.ok(cdp.calls.some(call => call.method === 'Fetch.enable'))
})
