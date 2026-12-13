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
  // Version floor, asserted by SHAPE + FLOOR (never a pinned literal — a literal turns this
  // rod red on every bump and proves nothing about the artifact). What it must catch: a build
  // that packaged an older tree. Two conditions:
  //   (1) pure numeric x.y.z semver (rejects 0.2.8-sidebar-p2 style scratch builds masquerading
  //       as a release);
  //   (2) >= 0.2.12 — the release carrying the 0.2.12 product fixes; anything lower means this
  //       build does not contain them.
  const MIN_VERSION = [0, 2, 12]
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u, `pkg.version must be a plain numeric semver, got ${pkg.version}`)
  const parts = pkg.version.split('.').map(Number)
  // Digit-wise, most-significant first. NOT a concatenated number compare: that form passes
  // 0.1.99 as ">= 0.2.12" — a false green this repo hit during authoring and fixed on the spot.
  const cmp = parts.reduce((acc, part, index) => (acc !== 0 ? acc : part - MIN_VERSION[index]), 0)
  assert.ok(cmp >= 0, `pkg.version ${pkg.version} is below the 0.2.12 floor => the artifact is missing this release's fixes`)
  assert.equal(pkg.scripts.prepack, 'npm run build && npm run check')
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
