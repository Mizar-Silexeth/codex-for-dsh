import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { AgentBrowserHost } from '../../packages/host/src/service.js'
import { discoverChromium } from '../../packages/host/src/chromium.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const frontmostAsn = () => execFileSync('/usr/bin/lsappinfo', ['front'], { encoding: 'utf8' }).trim()
const tcpListeners = pid => {
  try {
    return execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch (error) {
    if (error.status === 1) return ''
    throw error
  }
}
const pidAlive = pid => {
  try { process.kill(pid, 0); return true } catch (error) { return error?.code === 'EPERM' }
}

const cycles = Number(process.env.DSH_SANDBOX_CYCLES ?? 20)
const server = http.createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end('<!doctype html><title>Sandbox cycles</title><button id="b">Click</button><input id="i" aria-label="Message"><p id="o">ready</p><script>document.querySelector("#b").onclick=()=>document.querySelector("#o").textContent="clicked"</script>')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-ab-sandbox-cycles-'))
const executablePath = await discoverChromium(process.env.DSH_AGENT_BROWSER_CHROMIUM)
const agent = { id: 'sandbox-cycles' }
const host = new AgentBrowserHost({
  agents: new Map([[agent.id, agent]]),
  webServer: { getOrigin: () => 'http://dsh.invalid' },
  connection: {},
  config: {
    executablePath,
    ephemeralProfile: true,
    assetRootDir: path.join(root, 'assets'),
    navigationTimeoutMs: 10_000,
  },
  logger: { warn() {} },
})
const observedPids = new Set()
const asnSamples = []
const tcpSamples = []
const argvSamples = []
await host.init()
try {
  const baselineAsn = frontmostAsn()
  for (let cycle = 0; cycle < cycles; cycle += 1) {
    const opened = await host.open(agent)
    assert.ok(opened.targetId)
    const browser = host.browser
    observedPids.add(browser.child.pid)
    observedPids.add(browser.launch.ready.helperPid)
    argvSamples.push([...browser.launch.context.chromiumArgs])
    tcpSamples.push(tcpListeners(browser.child.pid))
    await host.navigateUser(agent, origin)
    await host.reloadUser(agent)
    await sleep(30)
    const snapshot = await host.snapshot(agent)
    assert.ok(snapshot.nodes.length > 0)
    await host.disposeSession(agent.id)
    await browser.close()
    host.browser = undefined
    host.browserGeneration += 1
    asnSamples.push(frontmostAsn())
  }
  assert.ok(asnSamples.every(asn => asn === baselineAsn), 'frontmost application changed during sandbox cycles')
  assert.ok(tcpSamples.every(listeners => listeners === ''), 'Chromium opened a TCP debugging listener')
  assert.ok(argvSamples.every(args => args.includes('--headless=new') && args.includes('--remote-debugging-pipe')))
  for (const args of argvSamples) {
    for (const forbidden of ['--no-sandbox', '--disable-setuid-sandbox', '--remote-debugging-port']) {
      assert.equal(args.some(arg => arg === forbidden || arg.startsWith(`${forbidden}=`)), false)
    }
  }
  for (let attempt = 0; attempt < 100 && [...observedPids].some(pidAlive); attempt += 1) await sleep(50)
  assert.equal([...observedPids].some(pidAlive), false, 'orphan Chromium/helper process remained after cleanup')
  const runtimeDirs = []
  for (const runtimeRoot of ['/tmp', '/private/tmp']) {
    const entries = await fs.readdir(runtimeRoot).catch(() => [])
    runtimeDirs.push(...entries.filter(name => name.startsWith('dsh-ab-launch-')).map(name => path.join(runtimeRoot, name)))
  }
  assert.deepEqual(runtimeDirs, [], 'orphan helper runtime directory remained')
  console.log(JSON.stringify({
    ok: true,
    cycles,
    frontmostAsn: baselineAsn,
    frontmostAsnChanges: asnSamples.filter(asn => asn !== baselineAsn).length,
    chromiumTcpListeners: tcpSamples.filter(Boolean).length,
    forbiddenArgvHits: 0,
    observedPids: [...observedPids],
    orphanPids: [...observedPids].filter(pidAlive),
    orphanRuntimeDirs: runtimeDirs,
  }, null, 2))
} finally {
  await host.dispose().catch(() => {})
  await new Promise(resolve => server.close(resolve))
  await fs.rm(root, { recursive: true, force: true })
}
