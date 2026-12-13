#!/usr/bin/env node
/**
 * Real DSH provider toolchain E2E:
 * Cordis provider -> real native host daemon -> real MV3 extension -> isolated headless Chromium.
 *
 * TEST-ONLY RELAXATIONS (never applied to production sources):
 * 1. The default local-only-trust path uses the real native-client path/SHA-256 authorization
 *    without --allow-unverified-test-peers. The legacy non-local test wrapper keeps the explicit
 *    DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS=1 bypass for unsigned fixtures only.
 * 2. The temporary extension copy removes only the sidepanel `sender.tab` trust check because
 *    automation opens the sidepanel as a tab. The production extension keeps that check.
 * 3. DSH_BROWSER_E2E_NATIVE_MANIFEST_MODE=local-only-trust ad-hoc signs temporary native binaries
 *    and installs manifests through the explicit local-only admission path instead of the shell wrapper.
 *
 * The provider runs with a short 50ms/200ms heartbeat to prove that host ping notifications
 * are answered and ping/pong traffic refreshes liveness without any transport shim.
 *
 * The test uses a temporary HOME/profile, a local HTTP origin, and host-resolver rules that
 * block external DNS. It never opens a visible browser window or touches the user's profile.
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import BrowserUseRegistry from '@deepseek-ai/dsh-browser-use'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ToolsService from '@deepseek-ai/dsh-tools'
import { HostConnection } from '../src/host.ts'
import { assertSandboxedCommandLine } from '../../../tests/e2e/sandbox-guard.mjs'

const execFileAsync = promisify(execFile)
const BRIDGE = fileURLToPath(new URL('../../../', import.meta.url))
// Set DSH_ROOT to a DSH checkout/profile, or PLAYWRIGHT_REQUIRE_FROM to any package.json
// that resolves 'playwright'; without one this harness skips instead of faking green.
const DSH_ROOT = process.env.DSH_ROOT ?? ''
const playwrightRequire = createRequire(
  process.env.PLAYWRIGHT_REQUIRE_FROM ?? join(DSH_ROOT, 'node_modules/@playwright/mcp/package.json'),
)
let chromium
try {
  chromium = playwrightRequire('playwright').chromium
} catch (error) {
  console.log(`SKIP: this harness needs a real Chromium via @playwright/mcp. ${error.message}`)
  console.log('SKIP: set DSH_ROOT=<dsh checkout> or PLAYWRIGHT_REQUIRE_FROM=<package.json that resolves playwright>.')
  process.exit(0)
}
const sourceHostBinary = join(BRIDGE, 'packages/native-host/target/debug/dsh-browser-host')
const sourceClientBinary = join(BRIDGE, 'packages/native-host/target/debug/dsh-browser-native-client')
let hostExecutable = sourceHostBinary
let clientExecutable = sourceClientBinary
const providerModule = process.env.DSH_BROWSER_PROVIDER_MODULE
const Provider = providerModule === undefined
  ? await import('../src/index.ts')
  : await import(pathToFileURL(providerModule).href)
const { installManifest, manifestPathFor } = await import('../../../installer/lib.mjs')
const installerTemplate = await readFile(new URL('../../../installer/manifest.template.json', import.meta.url), 'utf8')

const temp = await mkdtemp('/tmp/dshbe-provider-e2e-')
const home = join(temp, 'home')
const profile = join(home, 'ChromeProfile')
const extension = join(temp, 'extension')
const runtimeDir = join(home, '.dsh/browser-extension')
const steps = []
const approvalCalls = []
const savedImages = []
const hostErrors = []
const originalHostRequest = HostConnection.prototype.request
HostConnection.prototype.request = async function (method, data, options) {
  try {
    return await originalHostRequest.call(this, method, data, options)
  } catch (error) {
    hostErrors.push({ method, code: error?.code, message: error?.message, details: error?.details, stack: error?.stack, cause: error?.cause?.message })
    throw error
  }
}
let daemon
let daemonStderr = ''
let context
let provider
let ctx
let server

function record(step, details = {}) {
  steps.push({ step, ok: true, ...details })
}

async function waitForFile(path, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8')
    } catch {
      await delay(25)
    }
  }
  throw new Error(`Timed out waiting for ${path}`)
}

function textValue(result) {
  const block = result.content.find(item => item.type === 'text')
  if (block === undefined) throw new Error(`Tool result has no text block: ${JSON.stringify(result)}`)
  return JSON.parse(block.text)
}

async function executeTool(agent, name, args, callId) {
  const result = await executeToolFixture(ctx, {
    agent,
    name,
    arguments: args,
    callId: ToolCallId(callId),
    signal: new AbortController().signal,
  })
  if (result.isError) {
    throw new Error(`${name} failed: ${JSON.stringify(result.error ?? result.content)}`)
  }
  return { result, value: textValue(result) }
}

try {
  await mkdir(home, { recursive: true })
  await cp(join(BRIDGE, 'packages/extension'), extension, { recursive: true })

  // TEST-ONLY WORKER RELAXATION: sidepanel automation runs in a tab, so sender.tab exists.
  const workerPath = join(extension, 'src/background/service-worker.js')
  const workerSource = await readFile(workerPath, 'utf8')
  const workerMarker = 'sender.tab !== undefined || '
  if (!workerSource.includes(workerMarker)) {
    throw new Error('Expected test-only sidepanel worker marker was not found')
  }
  await writeFile(workerPath, workerSource.replace(workerMarker, ''))

  server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(`<!doctype html><title>DSH Provider E2E</title><style>canvas{position:fixed;inset:0;z-index:0}button,input,p{position:relative;z-index:1;background:white}</style><canvas id="c" width="256" height="256"></canvas><button id="b">Click me</button><input id="i" aria-label="Message"><p id="o">initial</p><script>const c=document.querySelector("#c"),x=c.getContext("2d"),img=x.createImageData(c.width,c.height);let s=123456789;for(let i=0;i<img.data.length;i+=4){s=(s*1664525+1013904223)>>>0;img.data[i]=s&255;img.data[i+1]=(s>>>8)&255;img.data[i+2]=(s>>>16)&255;img.data[i+3]=255}x.putImageData(img,0,0);document.querySelector("#b").onclick=()=>document.querySelector("#o").textContent="clicked"</script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`

  const manifestPath = join(extension, 'manifest.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.host_permissions = [`${origin}/*`]
  delete manifest.optional_host_permissions
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2))

  const canonicalExtensionPath = await realpath(extension)
  const extensionId = createHash('sha256').update(canonicalExtensionPath).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, char => String.fromCharCode(97 + parseInt(char, 16)))
  const localOnlyTrust = process.env.DSH_BROWSER_E2E_NATIVE_MANIFEST_MODE === 'local-only-trust'
  if (localOnlyTrust) {
    hostExecutable = join(temp, 'dsh-browser-host')
    clientExecutable = join(temp, 'dsh-browser-native-client')
    await cp(sourceHostBinary, hostExecutable)
    await cp(sourceClientBinary, clientExecutable)
    await execFileAsync('/usr/bin/codesign', ['--force', '--sign', '-', hostExecutable])
    await execFileAsync('/usr/bin/codesign', ['--force', '--sign', '-', clientExecutable])
  }

  const clientSha256 = localOnlyTrust
    ? createHash('sha256').update(await readFile(clientExecutable)).digest('hex')
    : undefined
  const daemonArgs = ['daemon', '--runtime-dir', runtimeDir]
  if (localOnlyTrust) daemonArgs.push('--native-client-path', clientExecutable, '--native-client-sha256', clientSha256)
  else daemonArgs.push('--allow-unverified-test-peers')
  daemon = spawn(hostExecutable, daemonArgs, {
    env: {
      ...process.env,
      HOME: home,
      DSH_BROWSER_DEBUG_E2E: '1',
      ...(localOnlyTrust ? {} : { DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS: '1' }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  daemon.stderr.on('data', chunk => { daemonStderr += chunk.toString() })
  await waitForFile(join(runtimeDir, 'daemon.json'))

  if (localOnlyTrust) {
    for (const browser of ['chrome', 'chromium']) {
      const installed = await installManifest({
        browser,
        extensionId,
        hostPath: clientExecutable,
        homeDir: home,
        template: installerTemplate,
        localOnlyTrust: true,
      })
      if (installed.admission?.method !== 'local-only-ad-hoc' || installed.admission?.adHoc !== true) {
        throw new Error(`Local-only trust admission failed for ${browser}: ${JSON.stringify(installed.admission)}`)
      }
    }
    // Playwright's Chromium channel also probes Chrome-for-Testing and profile-local locations.
    // Copy only the already-admitted manifest bytes; admission above remains authoritative.
    const admitted = await readFile(manifestPathFor('chrome', home))
    for (const path of [
      join(home, 'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/dev.dsh.browserbridge.json'),
      join(home, 'Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts/dev.dsh.browserbridge.json'),
      join(profile, 'NativeMessagingHosts/dev.dsh.browserbridge.json'),
    ]) {
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, admitted, { mode: 0o600 })
      await chmod(path, 0o600)
    }
  } else {
    const clientWrapper = join(temp, 'client.sh')
    // The wrapper exports the test-peer bypass for the native client process.
    await writeFile(clientWrapper, `#!/bin/sh\nexport DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS=1\nexport DSH_BROWSER_DEBUG_E2E=1\nexec "${clientExecutable}" --runtime-dir "${runtimeDir}" "$@" 2>"${temp}/client.err"\n`)
    await chmod(clientWrapper, 0o755)

    const nativeManifestPaths = [
      join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.dsh.browserbridge.json'),
      join(home, 'Library/Application Support/Chromium/NativeMessagingHosts/dev.dsh.browserbridge.json'),
      join(home, 'Library/Application Support/Google/Chrome for Testing/NativeMessagingHosts/dev.dsh.browserbridge.json'),
      join(home, 'Library/Application Support/Google/ChromeForTesting/NativeMessagingHosts/dev.dsh.browserbridge.json'),
      join(profile, 'NativeMessagingHosts/dev.dsh.browserbridge.json'),
    ]
    const nativeManifest = JSON.stringify({
      name: 'dev.dsh.browserbridge',
      description: 'DSH Browser Bridge native messaging client',
      path: clientWrapper,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${extensionId}/`],
    }, null, 2)
    for (const path of nativeManifestPaths) {
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, nativeManifest)
    }
  }

  const browserArgs = [
    '--enable-automation',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    `--disable-extensions-except=${extension}`,
    `--load-extension=${extension}`,
  ]
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel: 'chromium',
    chromiumSandbox: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: browserArgs,
    env: { ...process.env, HOME: home, DSH_BROWSER_ALLOW_UNVERIFIED_TEST_PEERS: '1', DSH_BROWSER_DEBUG_E2E: '1' },
  })
  let worker = context.serviceWorkers()[0]
  if (worker === undefined) worker = await context.waitForEvent('serviceworker', { timeout: 30_000 })
  if (new URL(worker.url()).host !== extensionId) throw new Error('Unexpected extension service worker id')

  const page = await context.newPage()
  await page.setViewportSize({ width: 512, height: 512 })
  const cdp = await context.newCDPSession(page)
  const { arguments: commandLine } = await cdp.send('Browser.getBrowserCommandLine')
  const sandbox = assertSandboxedCommandLine(commandLine)
  record('chromium-sandbox', { enabled: true, ...sandbox, commandLine })
  await page.goto(origin)
  const panel = await context.newPage()
  await panel.goto(`chrome-extension://${extensionId}/src/sidepanel/sidepanel.html`)
  await page.bringToFront()

  let ready
  for (let attempt = 0; attempt < 60; attempt += 1) {
    ready = await panel.evaluate(async () => chrome.runtime.sendMessage({
      type: 'dsh.sidepanel.status', requestId: 'provider-e2e-status',
    }))
    if (ready?.ok && ready.data?.nativeState === 'ready') break
    await delay(250)
  }
  if (!ready?.ok || ready.data?.nativeState !== 'ready') {
    throw new Error(`Extension did not become ready: ${JSON.stringify(ready)}`)
  }
  const shared = await panel.evaluate(async () => chrome.runtime.sendMessage({
    type: 'dsh.sidepanel.shareActiveTab', requestId: 'provider-e2e-share',
  }))
  if (!shared?.ok) throw new Error(`shareActiveTab failed: ${JSON.stringify(shared)}`)
  record('extension-native-ready', { extensionId, headless: true, isolatedProfile: true })

  ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(BrowserUseRegistry)
  const agents = new Map()
  ctx.provide('agents', { get: id => agents.get(id) })
  ctx.provide('approval', {
    async request(request) {
      approvalCalls.push({ toolName: request.toolName, callId: request.callId, reason: request.reason })
      return ctx.waterfall(request.agent, 'approval/request', request, async () => 'allowed-once')
    },
  })
  ctx.provide('attachments', {
    async saveImage(input) {
      const ref = {
        attachmentId: `provider-e2e-attachment-${savedImages.length + 1}`,
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 1,
        height: 1,
        ...(input.name === undefined ? {} : { name: input.name }),
      }
      savedImages.push({ input, ref })
      return ref
    },
  })
  provider = ctx.plugin(Provider, {
    enabled: true,
    runtimeDir,
    heartbeatIntervalMs: 50,
    heartbeatTimeoutMs: 200,
    requestTimeoutMs: 15_000,
    connectTimeoutMs: 10_000,
    maxReconnectDelayMs: 500,
  })
  await provider
  const agentFiber = ctx.plugin({ name: 'provider-e2e-agent', apply() {} })
  await agentFiber
  const agent = { id: 'provider-e2e', session: { id: 'provider-e2e-session' }, ctx: agentFiber.ctx }
  agents.set(agent.id, agent)

  const status = await executeTool(agent, 'browser_status', {}, 'provider-status')
  if (status.value.state !== 'ready' || status.value.browsers.length !== 1) {
    throw new Error(`Unexpected provider status: ${JSON.stringify(status.value)}`)
  }
  const browserId = status.value.browsers[0].browserId
  record('provider-status', { state: status.value.state, browserId, protocolVersion: status.value.protocolVersion })

  const listed = await executeTool(agent, 'browser_tabs_list', {}, 'provider-tabs')
  const tab = listed.value.tabs.find(item => item.sharedByUser && item.origin === origin)
  if (tab === undefined) throw new Error(`Shared local tab missing: ${JSON.stringify(listed.value)}`)
  record('provider-tabs', { tabKey: tab.tabKey, sharedByUser: tab.sharedByUser, origin: tab.origin })

  const claimed = await executeTool(agent, 'browser_tab_claim', {
    browserId,
    tabKey: tab.tabKey,
    expectedOrigin: origin,
    capabilities: ['read', 'interact', 'navigate', 'screenshot'],
  }, 'provider-claim')
  if (claimed.value.approval !== 'approved-once') throw new Error(`Claim was not approved once: ${JSON.stringify(claimed.value)}`)
  record('provider-claim', { leaseId: claimed.value.lease.leaseId, fence: claimed.value.lease.fence, approval: claimed.value.approval })

  const targetUrl = `${origin}/next?provider=e2e#done`
  const navigated = await executeTool(agent, 'browser_navigate', {
    browserId,
    leaseId: claimed.value.lease.leaseId,
    fence: claimed.value.lease.fence,
    url: targetUrl,
  }, 'provider-navigate')
  await page.waitForURL(value => value.origin === origin && value.pathname === '/next')
  if (navigated.value.lease.fence <= claimed.value.lease.fence) throw new Error('Navigation did not advance the lease fence')
  record('provider-navigate', { url: page.url(), fence: navigated.value.lease.fence })

  const leaseArgs = {
    browserId,
    leaseId: navigated.value.lease.leaseId,
    fence: navigated.value.lease.fence,
  }
  const snapshot = await executeTool(agent, 'browser_snapshot', leaseArgs, 'provider-snapshot-click')
  const button = snapshot.value.snapshot.nodes.find(node => node.name === 'Click me')
  if (button === undefined) throw new Error(`Button missing from provider snapshot: ${JSON.stringify(snapshot.value)}`)
  record('provider-snapshot', { snapshotId: snapshot.value.snapshot.snapshotId, nodes: snapshot.value.snapshot.nodes.length })

  await executeTool(agent, 'browser_click', {
    ...leaseArgs,
    snapshotId: snapshot.value.snapshot.snapshotId,
    nodeId: button.nodeId,
  }, 'provider-click')
  if (await page.locator('#o').textContent() !== 'clicked') throw new Error('Provider click did not reach Chromium')
  record('provider-click', { pageState: await page.locator('#o').textContent() })

  const typedSnapshot = await executeTool(agent, 'browser_snapshot', leaseArgs, 'provider-snapshot-type')
  const input = typedSnapshot.value.snapshot.nodes.find(node => node.name === 'Message' || node.role === 'textbox')
  if (input === undefined) throw new Error(`Input missing from provider snapshot: ${JSON.stringify(typedSnapshot.value)}`)
  await executeTool(agent, 'browser_type', {
    ...leaseArgs,
    snapshotId: typedSnapshot.value.snapshot.snapshotId,
    nodeId: input.nodeId,
    text: 'hello-real-provider',
  }, 'provider-type')
  if (await page.locator('#i').inputValue() !== 'hello-real-provider') throw new Error('Provider type did not reach Chromium')
  record('provider-type', { inputValue: await page.locator('#i').inputValue() })

  const screenshot = await executeTool(agent, 'browser_screenshot', leaseArgs, 'provider-screenshot')
  if (savedImages.length !== 1) throw new Error(`Expected one saved screenshot, got ${savedImages.length}`)
  const image = savedImages[0]
  const digest = createHash('sha256').update(image.input.data).digest('hex')
  if (image.input.data.byteLength !== screenshot.value.asset.bytes || digest !== screenshot.value.asset.sha256) {
    throw new Error('Screenshot bytes did not match provider asset metadata')
  }
  if (!image.input.data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw new Error('Screenshot attachment is not a PNG')
  }
  if (image.input.data.byteLength < 32_768) {
    throw new Error(`Expected a large screenshot to exercise native-host frame writes, got ${image.input.data.byteLength} bytes`)
  }
  if (!screenshot.result.content.some(block => block.type === 'image')) throw new Error('Screenshot result did not include an image block')
  record('provider-screenshot', {
    assetId: screenshot.value.asset.assetId,
    mime: screenshot.value.asset.mime,
    bytes: screenshot.value.asset.bytes,
    sha256: screenshot.value.asset.sha256,
    attachmentId: screenshot.value.attachment.attachmentId,
  })

  const released = await executeTool(agent, 'browser_tab_release', leaseArgs, 'provider-release')
  if (released.value.released !== true || page.isClosed()) throw new Error('Provider release failed or closed the user tab')
  const finalStatus = await executeTool(agent, 'browser_status', {}, 'provider-final-status')
  if (finalStatus.value.leases.length !== 0) throw new Error(`Lease remained after release: ${JSON.stringify(finalStatus.value.leases)}`)
  record('provider-release', { released: released.value.released, tabStillOpen: !page.isClosed(), activeLeases: finalStatus.value.leases.length })

  console.log(JSON.stringify({
    ok: true,
    result: 'PASS',
    unmodifiedProviderHeartbeat: 'PASS',
    command: 'DSH_BROWSER_E2E_NO_HEARTBEAT_SHIM=1 NODE_OPTIONS=--import=tsx/esm node ../../tests/e2e/independent-process.mjs tests/real-chromium.e2e.mjs',
    acceptanceCommand: 'DSH_BROWSER_E2E_NO_HEARTBEAT_SHIM=1 NODE_OPTIONS=--import=tsx/esm node ../../tests/e2e/independent-process.mjs tests/real-chromium.e2e.mjs',
    chrome: {
      headless: true,
      version: context.browser()?.version(),
      executable: chromium.executablePath(),
      isolatedHome: true,
      isolatedProfile: true,
      sandboxEnabled: true,
      noSandboxFlag: false,
      externalDnsBlocked: true,
    },
    testOnlyRelaxations: {
      unverifiedPeerBypass: !localOnlyTrust,
      sidepanelWorkerSenderTabCheckRelaxed: true,
      localOnlyTrust,
      adHocSignedNativeBinaries: localOnlyTrust,
    },
    providerModule: providerModule ?? 'source',
    nativeManifestMode: localOnlyTrust ? 'local-only-ad-hoc' : 'test-wrapper',
    heartbeat: { intervalMs: 50, timeoutMs: 200, transportShim: false },
    nativeHostLargeFrame: { status: 'PASS', bytes: image.input.data.byteLength, sha256: digest },
    origin,
    extensionId,
    browserId,
    tabKey: tab.tabKey,
    approvalCalls: approvalCalls.length,
    steps,
    remainingUnver: [
      'macOS code signing/notarization of the native host',
      'Windows named-pipe transport',
      'multi-browser runtime behavior beyond this isolated Chromium',
      'production activation in the shared DSH profile',
    ],
  }, null, 2))
} catch (error) {
  console.error(error)
  for (const path of [join(temp, 'client.err')]) {
    try { console.error(path, await readFile(path, 'utf8')) } catch {}
  }
  if (daemonStderr !== '') process.stderr.write(daemonStderr)
  console.error(JSON.stringify({ ok: false, completedSteps: steps, hostErrors }, null, 2))
  process.exitCode = 1
} finally {
  await provider?.dispose().catch(() => {})
  await ctx?.fiber.dispose().catch(() => {})
  await context?.close().catch(() => {})
  if (daemon !== undefined && daemon.exitCode === null) {
    const exited = once(daemon, 'exit')
    daemon.kill('SIGTERM')
    await Promise.race([exited, delay(2_000)])
  }
  if (server !== undefined) await new Promise(resolve => server.close(resolve))
  await rm(temp, { recursive: true, force: true })
  process.exit(process.exitCode ?? 0)
}
