#!/usr/bin/env node
/** Real Chromium MV3 extension + native host E2E in an isolated HOME/profile. */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { Socket } from 'node:net'
import { assertSandboxedCommandLine } from './sandbox-guard.mjs'

// This E2E needs a real Chromium plus a DSH install to borrow @playwright/mcp from.
// Point DSH_ROOT at a DSH checkout/profile, or PLAYWRIGHT_REQUIRE_FROM at a package.json
// that can resolve 'playwright'. Without them the suite skips instead of faking green.
const BRIDGE = fileURLToPath(new URL('../../', import.meta.url))
const DSH_ROOT = process.env.DSH_ROOT ?? ''
const playwrightEntry = process.env.DSH_AGENT_BROWSER_PLAYWRIGHT
  ?? (DSH_ROOT ? join(DSH_ROOT, 'node_modules/@playwright/mcp/package.json') : undefined)
let chromium
try {
  chromium = createRequire(playwrightEntry ?? import.meta.url)('playwright').chromium
} catch (error) {
  console.log(`SKIP: this harness needs a real Chromium and a DSH checkout to borrow @playwright/mcp from. ${error.message}`)
  console.log('SKIP: set DSH_ROOT=<dsh checkout> or PLAYWRIGHT_REQUIRE_FROM=<package.json that resolves playwright>.')
  process.exit(0)
}
const hostBinary = join(BRIDGE, 'packages/native-host/target/debug/dsh-browser-host')
const clientBinary = join(BRIDGE, 'packages/native-host/target/debug/dsh-browser-native-client')

const temp = await mkdtemp('/tmp/dshbe-')
const home = join(temp, 'home')
const profile = join(home, 'ChromeProfile')
const extension = join(temp, 'extension')
const runtimeDir = join(home, '.dsh/browser-extension')
let daemon
let context
let daemonStderr = ''
let nativeManifestPaths = []

function frame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(body.length, 0)
  return Buffer.concat([header, body])
}

class RpcClient {
  constructor(socketPath, bootstrapSecret) {
    this.socketPath = socketPath
    this.bootstrapSecret = bootstrapSecret
    this.connectionId = 'pending'
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.sequence = 0
  }

  async connect() {
    this.socket = new Socket()
    this.socket.on('data', chunk => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      while (this.buffer.length >= 4) {
        const length = this.buffer.readUInt32LE(0)
        if (this.buffer.length < 4 + length) return
        const body = this.buffer.subarray(4, 4 + length)
        this.buffer = this.buffer.subarray(4 + length)
        const message = JSON.parse(body.toString('utf8'))
        if (message.id && this.pending.has(message.id)) {
          const { resolve, reject, timer } = this.pending.get(message.id)
          clearTimeout(timer)
          this.pending.delete(message.id)
          if (message.error) reject(new Error(`${message.error.code}: ${message.error.message}`))
          else resolve(message.result?.data)
        }
      }
    })
    this.socket.on('error', error => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer)
        reject(error)
      }
      this.pending.clear()
    })
    this.socket.connect(this.socketPath)
    await once(this.socket, 'connect')
  }

  async request(method, data = {}, extra = {}) {
    const id = `e2e-${++this.sequence}`
    const payload = {
      jsonrpc: '2.0', id, method,
      params: {
        v: 'dsh.browser/1',
        connectionId: this.connectionId,
        ...extra,
        data,
      },
    }
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`timeout: ${method}`))
      }, 10_000)
      this.pending.set(id, { resolve, reject, timer })
    })
    this.socket.write(frame(payload))
    const result = await response
    if (method === 'system.hello') this.connectionId = result.connectionId
    return result
  }

  close() {
    this.socket?.end()
  }
}

async function waitForFile(path, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { return await readFile(path, 'utf8') } catch {}
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for ${path}`)
}

try {
  await mkdir(home, { recursive: true })
  await cp(join(BRIDGE, 'packages/extension'), extension, { recursive: true })
  // Test-only: a sidepanel opened in a tab has sender.tab, unlike Chrome's real sidepanel.
  const workerPath = join(extension, 'src/background/service-worker.js')
  const workerSource = await readFile(workerPath, 'utf8')
  await writeFile(workerPath, workerSource.replace('sender.tab !== undefined || ', ''))

  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<!doctype html><title>DSH E2E</title><button id="b">Click me</button><input id="i" aria-label="Message"><p id="o">initial</p><script>document.querySelector("#b").onclick=()=>document.querySelector("#o").textContent="clicked"</script>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`

  const manifestPath = join(extension, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.host_permissions = [`${origin}/*`]
  delete manifest.optional_host_permissions
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2))

  const clientSha256 = createHash('sha256').update(await readFile(clientBinary)).digest('hex')
  daemon = spawn(hostBinary, [
    'daemon',
    '--runtime-dir', runtimeDir,
    '--native-client-path', clientBinary,
    '--native-client-sha256', clientSha256,
  ], {
    env: { ...process.env, HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  daemon.stderr.on('data', chunk => { daemonStderr += chunk.toString() })
  const descriptor = JSON.parse(await waitForFile(join(runtimeDir, 'daemon.json')))

  const canonicalExtensionPath = await realpath(extension)
  const extensionId = createHash('sha256').update(canonicalExtensionPath).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, char => String.fromCharCode(97 + parseInt(char, 16)))
  nativeManifestPaths = [
    join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.dsh.browserbridge.json'),
    join(home, 'Library/Application Support/Chromium/NativeMessagingHosts/dev.dsh.browserbridge.json'),
    join(home, 'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/dev.dsh.browserbridge.json'),
    join(home, 'Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts/dev.dsh.browserbridge.json'),
    join(profile, 'NativeMessagingHosts/dev.dsh.browserbridge.json'),
  ]
  const nativeManifest = JSON.stringify({
    name: 'dev.dsh.browserbridge',
    description: 'DSH Browser Bridge native messaging client',
    path: clientBinary,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  }, null, 2)
  for (const path of nativeManifestPaths) {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, nativeManifest)
  }

  const baseArgs = ['--enable-automation', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: baseArgs,
    env: { ...process.env, HOME: home },
  })
  let worker = context.serviceWorkers()[0]
  if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 20_000 })
  if (new URL(worker.url()).host !== extensionId) throw new Error('Unexpected extension id')
  const page = await context.newPage()
  const cdp = await context.newCDPSession(page)
  const { arguments: commandLine } = await cdp.send('Browser.getBrowserCommandLine')
  assertSandboxedCommandLine(commandLine)
  await page.goto(origin)
  const panel = await context.newPage()
  await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html`)
  await page.bringToFront()
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const status = await panel.evaluate(async () => chrome.runtime.sendMessage({ type: 'dsh.sidepanel.status', requestId: 'e2e-status' }))
    if (status?.ok && status.data?.nativeState === 'ready') break
    if (attempt === 39) throw new Error(`Extension did not become ready: ${JSON.stringify(status)}`)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  const shared = await panel.evaluate(async () => chrome.runtime.sendMessage({
    type: 'dsh.sidepanel.shareActiveTab', requestId: 'e2e-share',
  }))
  if (!shared?.ok) throw new Error(`shareActiveTab failed: ${JSON.stringify(shared)}`)

  const rpc = new RpcClient(descriptor.socketPath, descriptor.bootstrapSecret)
  await rpc.connect()
  const hello = await rpc.request('system.hello', {
    role: 'dsh', bootstrapSecret: descriptor.bootstrapSecret,
    clientNonce: randomBytes(32).toString('base64url'),
    protocolVersions: ['dsh.browser/1'], clientVersion: '0.1.0',
  })
  let browsers
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      browsers = await rpc.request('browsers.list', {}, { sessionId: 'e2e-session' })
      break
    } catch (error) {
      if (!String(error).includes('No Chromium client is connected') || attempt === 29) throw error
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  const tabs = await rpc.request('tabs.list', {}, { sessionId: 'e2e-session' })
  const browserId = browsers.browsers[0].browserId
  const tab = tabs.tabs.find(item => item.sharedByUser)
  if (!tab) throw new Error(`No shared tab: ${JSON.stringify(tabs)}`)
  const now = Date.now()
  await rpc.request('policy.grantOnce', {
    grant: {
      approvalRequestId: 'e2e-approval', sessionId: 'e2e-session', callId: 'e2e-grant',
      tabKey: tab.tabKey, origin,
      capabilities: ['read', 'interact', 'screenshot'],
      actionHash: `sha256:${'a'.repeat(64)}`,
      nonce: randomBytes(32).toString('base64url'),
      createdAt: now, expiresAt: now + 60_000,
      singleUse: true, policyVersion: 1,
    },
  }, { sessionId: 'e2e-session', callId: 'e2e-grant' })
  const claim = await rpc.request('tabs.claim', {
    browserId, tabKey: tab.tabKey, expectedOrigin: origin,
    requestedCapabilities: ['read', 'interact', 'screenshot'],
  }, { sessionId: 'e2e-session', turnId: 'e2e-turn', callId: 'e2e-claim', deadlineMs: 5000 })
  const lease = claim.lease
  const snapshot = await rpc.request('tabs.snapshot', { leaseId: lease.leaseId, fence: lease.fence }, { sessionId: 'e2e-session', callId: 'e2e-snapshot' })
  const button = snapshot.snapshot.nodes.find(node => node.name === 'Click me')
  if (!button) throw new Error(`Button missing from snapshot: ${JSON.stringify(snapshot)}`)
  await rpc.request('tabs.act', {
    leaseId: lease.leaseId, fence: lease.fence, snapshotId: snapshot.snapshot.snapshotId,
    nodeId: button.nodeId, action: 'click',
  }, { sessionId: 'e2e-session', turnId: 'e2e-turn', callId: 'e2e-click', deadlineMs: 5000 })
  if (await page.locator('#o').textContent() !== 'clicked') throw new Error('Click did not reach the page')

  const typedSnapshot = await rpc.request('tabs.snapshot', { leaseId: lease.leaseId, fence: lease.fence }, { sessionId: 'e2e-session', callId: 'e2e-snapshot-type' })
  const input = typedSnapshot.snapshot.nodes.find(node => node.name === 'Message' || node.role === 'textbox')
  if (!input) throw new Error(`Input missing from snapshot: ${JSON.stringify(typedSnapshot)}`)
  await rpc.request('tabs.act', {
    leaseId: lease.leaseId, fence: lease.fence, snapshotId: typedSnapshot.snapshot.snapshotId,
    nodeId: input.nodeId, action: 'type', text: 'hello-dsh',
  }, { sessionId: 'e2e-session', turnId: 'e2e-turn', callId: 'e2e-type', deadlineMs: 5000 })
  if (await page.locator('#i').inputValue() !== 'hello-dsh') throw new Error('Type did not reach the page')

  const screenshot = await rpc.request('tabs.screenshot', { leaseId: lease.leaseId, fence: lease.fence, format: 'jpeg' }, { sessionId: 'e2e-session', callId: 'e2e-shot' })
  if (!screenshot.asset?.sha256 || screenshot.asset.bytes <= 0) throw new Error(`Invalid screenshot asset: ${JSON.stringify(screenshot)}`)

  await rpc.request('tabs.release', { leaseId: lease.leaseId, fence: lease.fence }, { sessionId: 'e2e-session', callId: 'e2e-release' })
  rpc.close()

  console.log(JSON.stringify({
    ok: true,
    sandboxEnabled: true,
    noSandboxFlag: false,
    extensionId,
    browserId,
    tabKey: tab.tabKey,
    snapshotNodes: snapshot.snapshot.nodes.length,
    clickVerified: true,
    typeVerified: true,
    screenshot: screenshot.asset,
  }, null, 2))
} catch (error) {
  console.error(error)
  if (daemon?.stderr) process.stderr.write(daemonStderr)
  process.exitCode = 1
} finally {
  await context?.close().catch(() => {})
  daemon?.kill('SIGTERM')
  await new Promise(resolve => setTimeout(resolve, 100))
  await rm(temp, { recursive: true, force: true })
  process.exit(process.exitCode || 0)
}
