import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { AgentBrowserHost } from '../packages/host/src/service.js'
import { discoverChromium } from '../packages/host/src/chromium.js'

const execFileAsync = promisify(execFile)
const args = process.argv.slice(2)
const options = { chromium: undefined, manifest: '/usr/local/libexec/dsh-agent-browser/manifest.json', url: 'https://example.com/' }
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--chromium') options.chromium = args[++index]
  else if (arg === '--manifest') options.manifest = args[++index]
  else if (arg === '--url') options.url = args[++index]
  else throw new Error(`unknown argument: ${arg}`)
}
if (!options.chromium) throw new Error('usage: node scripts/firewall-host-canary.mjs --chromium <path> [--manifest <path>] [--url <url>]')

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-firewall-host-canary-'))
const agent = { id: 'firewall-host-canary' }
const host = new AgentBrowserHost({
  agents: new Map([[agent.id, agent]]),
  webServer: { getOrigin: () => 'https://dsh.invalid' },
  connection: {},
  config: {
    executablePath: await discoverChromium(options.chromium),
    assetRootDir: path.join(root, 'assets'),
    ephemeralProfile: true,
    ephemeralAssets: true,
    browserProcessScope: 'session',
    firewallMode: 'required',
    firewallManifest: options.manifest,
    egressProxy: true,
    blockWebRtcScripts: true,
    serviceWorkerPolicy: 'auto',
    navigationTimeoutMs: 60_000,
  },
  logger: { warn() {} },
})
const report = {
  status: 'UNVER',
  url: options.url,
  session: null,
  firewall: null,
  cleanup: { hostDisposed: false, residualGidProcesses: null, rootRemoved: false },
  errors: [],
}
try {
  await host.init()
  await host.navigateUser(agent, options.url)
  const status = await host.status(agent)
  const session = host.sessions.get(agent.id)
  const slot = session?.browser?.firewallSlot
  report.session = {
    ready: status.ready,
    title: status.title,
    capabilities: status.capabilities,
    chromiumPid: session?.browser?.launch?.ready?.chromiumPid,
    helperPid: session?.browser?.launch?.ready?.helperPid,
    proxyPort: session?.browser?.egressProxy?.port ?? null,
  }
  report.firewall = slot ? { id: slot.id, gid: slot.gid, proxyPort: slot.proxyPort, enforced: session.browser.firewallActive === true } : null
  if (!status.ready) throw new Error('Host session is not ready')
  if (status.capabilities.firewallPolicy !== 'enforced') throw new Error('Host did not report firewallPolicy=enforced')
  if (status.capabilities.webrtcPolicy !== 'script-blocked') throw new Error('Host did not report webrtcPolicy=script-blocked')
  if (status.capabilities.websocketPolicy !== 'proxy-enforced') throw new Error('Host did not report websocketPolicy=proxy-enforced')
  if (!slot || session.browser.firewallActive !== true) throw new Error('Host session has no enforced firewall slot')
  report.status = 'PASS'
} catch (error) {
  report.errors.push(error instanceof Error ? error.message : String(error))
} finally {
  await host.disposeSession(agent.id).catch(error => report.errors.push(`disposeSession: ${error.message}`))
  await host.dispose().catch(error => report.errors.push(`dispose: ${error.message}`))
  report.cleanup.hostDisposed = host.disposed
  const slot = report.firewall
  if (slot) {
    try {
      await execFileAsync('/usr/local/libexec/dsh-agent-browser/gidcheck', ['--gid', String(slot.gid), '--json'], { timeout: 10_000 })
      report.cleanup.residualGidProcesses = 0
    } catch (error) {
      report.cleanup.residualGidProcesses = error.code === 67 ? 'present' : `unverified:${error.code ?? 'unknown'}`
      report.errors.push(`gidcheck after dispose failed: ${error.message}`)
      report.status = 'FAIL'
    }
  }
  await fs.rm(root, { recursive: true, force: true }).catch(error => report.errors.push(`root cleanup: ${error.message}`))
  report.cleanup.rootRemoved = !(await fs.access(root).then(() => true).catch(() => false))
}
console.log(JSON.stringify(report, null, 2))
if (report.status !== 'PASS' || report.errors.length > 0 || report.cleanup.residualGidProcesses !== 0) process.exitCode = 1
