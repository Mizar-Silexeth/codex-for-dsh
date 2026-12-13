import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { AgentBrowserHost } from '../src/service.js'
import { discoverChromium } from '../src/chromium.js'
import { budget, createRealChromiumGate } from './helpers/environment.mjs'
import { ERROR_CODES } from '../src/errors.js'
import { navigationActionHash } from '../src/protocol.js'

// Scratch root for real-browser runs; override with DSH_AGENT_BROWSER_TEST_TMPDIR.
const ISOLATED_ROOT = process.env.DSH_AGENT_BROWSER_TEST_TMPDIR
  ?? path.join(os.tmpdir(), 'dsh-agent-browser-runtime-regression')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// FIX-3: see network-proxy.test.mjs for the measured rationale. The three
// `real Chromium` tests below launch a real browser per test; cold CI runs
// starve the fixed first-launch budgets, so the file preflights one real
// launch and scales every dependent timeout from the measured latency.
const chromiumGate = createRealChromiumGate({
  name: 'security-boundary real Chromium',
  AgentBrowserHost,
  discoverChromium,
})

function realTest(name, optionsOrFn, maybeFn) {
  const [options, fn] = typeof optionsOrFn === 'function' ? [{}, optionsOrFn] : [optionsOrFn, maybeFn]
  return test(name, options, async t => {
    if (!(await chromiumGate.check(t))) return
    return fn(t)
  })
}

async function waitFor(predicate, timeoutMs = budget(3_000)) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  assert.fail('condition did not become true before the deadline')
}

class PolicyCdp {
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
    if (method === 'Target.getTargetInfo') return { targetInfo: { url: this.url, title: 'Policy' } }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main-frame', url: this.url } } }
    if (method === 'Page.navigate') { this.url = params.url; return { frameId: 'main-frame' } }
    return {}
  }
}

async function policyFixture(t) {
  await fs.mkdir(ISOLATED_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(ISOLATED_ROOT, 'policy-unit-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const cdp = new PolicyCdp()
  const browser = { cdp, async close() {} }
  const agent = { id: 'policy-session' }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.local' },
    connection: {},
    config: { assetRootDir: root, blockedOrigins: ['https://blocked.test'], navigationTimeoutMs: 30, browserProcessScope: 'shared' },
    browser,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    logger: { warn() {} },
  })
  await host.init()
  t.after(() => host.dispose())
  await host.open(agent)
  return { host, cdp, browser, agent }
}

test('AB-5 policy fails unapproved, blocked, unknown-session and non-HTTP document requests before continue', async t => {
  const { host, cdp, browser, agent } = await policyFixture(t)
  const session = host.sessions.get(agent.id)
  session.activeNavigation = { source: 'agent', epoch: 1 }
  const paused = (requestId, url, sessionId = session.cdpSessionId, resourceType = 'Document') => ({
    sessionId,
    method: 'Fetch.requestPaused',
    params: { requestId, resourceType, frameId: 'main-frame', request: { url } },
  })
  host.handleCdpEvent(paused('unapproved', 'https://unapproved.test/'), browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.failRequest' && call.params.requestId === 'unapproved'))
  host.handleCdpEvent(paused('blocked', 'https://blocked.test/'), browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.failRequest' && call.params.requestId === 'blocked'))
  host.handleCdpEvent(paused('unknown', 'https://unknown.test/', 'cdp-unknown'), browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.failRequest' && call.params.requestId === 'unknown'))
  host.handleCdpEvent(paused('file', 'file:///etc/passwd'), browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.failRequest' && call.params.requestId === 'file'))
  assert.equal(cdp.calls.filter(call => call.method === 'Fetch.continueRequest').length, 0)
})

test('AB-5 user mode allows non-blocked documents and agent mode allows approved origins', async t => {
  const { host, cdp, browser, agent } = await policyFixture(t)
  const session = host.sessions.get(agent.id)
  session.control = 'user'
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Fetch.requestPaused',
    params: { requestId: 'user-allowed', resourceType: 'Document', frameId: 'main-frame', request: { url: 'https://user.test/' } },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.continueRequest' && call.params.requestId === 'user-allowed'))
  session.control = 'agent'
  host.approvedOrigins.set(agent.id, new Set(['https://approved.test']))
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Fetch.requestPaused',
    params: { requestId: 'agent-approved', resourceType: 'Document', frameId: 'main-frame', request: { url: 'https://approved.test/' } },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.continueRequest' && call.params.requestId === 'agent-approved'))
})

test('AB-5 response-stage 3xx Location is policy-checked before continueResponse', async t => {
  const { host, cdp, browser, agent } = await policyFixture(t)
  const session = host.sessions.get(agent.id)
  session.control = 'user'
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Fetch.requestPaused',
    params: {
      requestId: 'response-redirect',
      resourceType: 'Document',
      responseStatusCode: 302,
      responseHeaders: [{ name: 'Location', value: 'https://blocked.test/target' }],
      frameId: 'main-frame',
      request: { url: 'https://user.test/start' },
    },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.failRequest' && call.params.requestId === 'response-redirect'))
  assert.equal(cdp.calls.some(call => call.method === 'Fetch.continueResponse' && call.params.requestId === 'response-redirect'), false)
})

test('AB-5 OOPIF attach enables policy before resume and child documents are denied before continue', async t => {
  const { host, cdp, browser, agent } = await policyFixture(t)
  const session = host.sessions.get(agent.id)
  host.handleCdpEvent({
    sessionId: session.cdpSessionId,
    method: 'Target.attachedToTarget',
    params: {
      sessionId: 'child-cdp',
      targetInfo: { type: 'iframe', targetId: 'child-target', browserContextId: session.browserContextId },
      waitingForDebugger: true,
    },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'child-cdp'))
  const enableIndex = cdp.calls.findIndex(call => call.method === 'Fetch.enable' && call.sessionId === 'child-cdp')
  const resumeIndex = cdp.calls.findIndex(call => call.method === 'Runtime.runIfWaitingForDebugger' && call.sessionId === 'child-cdp')
  assert.ok(enableIndex >= 0 && enableIndex < resumeIndex)
  host.handleCdpEvent({
    sessionId: 'child-cdp',
    method: 'Fetch.requestPaused',
    params: { requestId: 'child-blocked', resourceType: 'Document', frameId: 'child-frame', request: { url: 'https://blocked.test/frame' } },
  }, browser)
  await waitFor(() => cdp.calls.some(call => call.method === 'Fetch.failRequest' && call.params.requestId === 'child-blocked'))
  assert.equal(cdp.calls.some(call => call.method === 'Fetch.continueRequest' && call.params.requestId === 'child-blocked'), false)
})

async function listen(server, hostname = '127.0.0.1', bindHost = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, bindHost, resolve)
  })
  return `http://${hostname}:${server.address().port}`
}

async function close(server) {
  await new Promise(resolve => server.close(resolve))
}

realTest('AB-5 real Chromium blocks 302/307 redirects and cross-site iframe before the target server receives a request', async t => {
  await fs.mkdir(ISOLATED_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(ISOLATED_ROOT, 'security-real-'))
  let host
  const hits = { a: 0, b: 0, c: 0 }
  let originB
  let originC
  const serverA = http.createServer((req, res) => {
    hits.a += 1
    if (req.url.startsWith('/redirect-302')) {
      res.writeHead(302, { location: `${originB}/target?case=302`, 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (req.url.startsWith('/redirect-307')) {
      res.writeHead(307, { location: `${originB}/target?case=307`, 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (req.url.startsWith('/iframe-blocked')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`<!doctype html><title>iframe blocked</title><iframe src="${originB}/frame-target?case=iframe"></iframe>`)
      return
    }
    if (req.url.startsWith('/iframe-allowed')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(`<!doctype html><title>iframe allowed</title><iframe src="${originC}/frame-target?case=allowed"></iframe>`)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end('<!doctype html><title>A</title><h1>A</h1>')
  })
  const serverB = http.createServer((req, res) => {
    hits.b += 1
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('B')
  })
  const serverC = http.createServer((req, res) => {
    hits.c += 1
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end('<!doctype html><title>C</title><h1>C</h1>')
  })
  t.after(async () => {
    await host?.dispose().catch(() => {})
    await Promise.allSettled([close(serverA), close(serverB), close(serverC)])
    await fs.rm(root, { recursive: true, force: true })
  })
  const originA = await listen(serverA)
  originB = await listen(serverB, '[::1]', '::1')
  originC = await listen(serverC)
  const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
  const agent = { id: 'security-real-session' }
  host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      profileDir: path.join(root, 'profile'),
      assetRootDir: path.join(root, 'assets'),
      blockedOrigins: [originB],
      blockPrivateNetwork: false,
      navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
      width: 800,
      height: 600,
    },
    logger: { warn() {} },
  })
  await host.init()
  await host.open(agent)
  await sleep(50)
  assert.equal(host.sessionsByCdp.size, 1)
  assert.equal(host.orphanCdpSessions.size, 0)
  const token = {
    approvalRequestId: 'approval-security-1',
    sessionId: agent.id,
    origin: originA,
    actionHash: navigationActionHash(agent.id, originA),
    nonce: 'nonce-security-1234567890',
    expiresAt: Date.now() + 60_000,
    singleUse: true,
  }
  await assert.rejects(host.navigate(agent, { url: `${originA}/redirect-302`, expectedOrigin: originA, approval: token }), { code: ERROR_CODES.NAVIGATION_BLOCKED })
  await sleep(100)
  assert.equal(hits.b, 0)
  await assert.rejects(host.navigate(agent, { url: `${originA}/redirect-307`, expectedOrigin: originA }), { code: ERROR_CODES.NAVIGATION_BLOCKED })
  await sleep(100)
  assert.equal(hits.b, 0)

  await host.navigate(agent, { url: `${originA}/iframe-blocked`, expectedOrigin: originA })
  await sleep(250)
  assert.equal(hits.b, 0)

  host.approvedOrigins.set(agent.id, new Set([originA, originC]))
  await host.navigate(agent, { url: `${originA}/iframe-allowed`, expectedOrigin: originA })
  await sleep(250)
  assert.ok(hits.c > 0, 'allowed cross-site iframe was not loaded')

  const beforeUser = hits.b
  await assert.rejects(host.navigateUser(agent, `${originB}/direct`), { code: ERROR_CODES.NAVIGATION_BLOCKED })
  assert.equal(hits.b, beforeUser)
  assert.ok(hits.a > 0)
})

realTest('AB-020 real Chromium blocks private navigation and popup targets before requests', async t => {
  await fs.mkdir(ISOLATED_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(ISOLATED_ROOT, 'popup-private-real-'))
  let host
  const hits = { opener: 0, popup: 0 }
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/popup')) {
      hits.popup += 1
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('popup')
      return
    }
    hits.opener += 1
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end('<!doctype html><title>opener</title><script>window.open("/popup", "blocked-popup")</script>')
  })
  t.after(async () => {
    await host?.dispose().catch(() => {})
    await close(server)
    await fs.rm(root, { recursive: true, force: true })
  })
  const origin = await listen(server)
  const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
  const agent = { id: 'popup-private-real' }
  host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      profileDir: path.join(root, 'profile'),
      assetRootDir: path.join(root, 'assets'),
      navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
      width: 800,
      height: 600,
    },
    logger: { warn() {} },
  })
  await host.init()
  await assert.rejects(host.navigateUser(agent, `${origin}/private`), { code: ERROR_CODES.ORIGIN_DENIED })
  assert.equal(hits.opener, 0)
  host.config.allowedPrivateOrigins.push(origin)
  await host.navigateUser(agent, `${origin}/opener`)
  await sleep(500)
  assert.ok(hits.opener >= 1)
  assert.equal(hits.popup, 0)
})

realTest('AB-10 real Chromium isolates cookie, localStorage and sessionStorage per Session context', async t => {
  await fs.mkdir(ISOLATED_ROOT, { recursive: true })
  const root = await fs.mkdtemp(path.join(ISOLATED_ROOT, 'context-real-'))
  let host
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    if (req.url.startsWith('/set')) {
      res.end(`<!doctype html><title>set</title><pre id="values">set</pre><script>
        document.cookie='synthetic=synthetic-A; path=/';
        localStorage.setItem('synthetic','synthetic-A');
        sessionStorage.setItem('synthetic','synthetic-A');
        document.getElementById('values').textContent='synthetic-A';
      </script>`)
      return
    }
    res.end(`<!doctype html><title>get</title><pre id="values"></pre><script>
      document.getElementById('values').textContent=JSON.stringify({cookie:document.cookie,local:localStorage.getItem('synthetic'),session:sessionStorage.getItem('synthetic')});
    </script>`)
  })
  t.after(async () => {
    await host?.dispose().catch(() => {})
    await close(server)
    await fs.rm(root, { recursive: true, force: true })
  })
  const origin = await listen(server)
  const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
  const first = { id: 'storage-a' }
  const second = { id: 'storage-b' }
  host = new AgentBrowserHost({
    agents: new Map([[first.id, first], [second.id, second]]),
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      profileDir: path.join(root, 'profile'),
      assetRootDir: path.join(root, 'assets'),
      blockPrivateNetwork: false,
      browserProcessScope: 'shared',
      navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
      width: 800,
      height: 600,
    },
    logger: { warn() {} },
  })
  await host.init()
  await host.navigateUser(first, `${origin}/set`)
  await sleep(100)
  const browser = host.browser
  const firstSnapshot = await host.snapshot(first)
  assert.match(JSON.stringify(firstSnapshot), /synthetic-A/u)
  const firstSession = host.sessions.get(first.id)
  await host.navigateUser(second, `${origin}/get`)
  await sleep(100)
  const secondSnapshot = await host.snapshot(second)
  assert.doesNotMatch(JSON.stringify(secondSnapshot), /synthetic-A/u)
  const secondSession = host.sessions.get(second.id)
  assert.notEqual(firstSession.browserContextId, secondSession.browserContextId)
  assert.notEqual(firstSession.targetId, secondSession.targetId)
  assert.equal(host.browser, browser)
  await host.disposeSession(first.id)
  await host.navigateUser(first, `${origin}/get`)
  await sleep(100)
  const reopenedSnapshot = await host.snapshot(first)
  assert.doesNotMatch(JSON.stringify(reopenedSnapshot), /synthetic-A/u)
  assert.notEqual(host.sessions.get(first.id).browserContextId, firstSession.browserContextId)
})
