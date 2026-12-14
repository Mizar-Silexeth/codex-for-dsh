import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { CdpPipeClient } from './cdp-pipe.js'
import { HostError, ERROR_CODES } from './errors.js'
import { launchSandboxChromium } from '../helper/sandbox-launch.mjs'

const MAC_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
]

async function exists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function cachedPlaywrightChromiums() {
  const roots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    // The per-OS default Playwright cache. macOS uses ~/Library/Caches; Linux
    // and Windows use ~/.cache and %LOCALAPPDATA%. Only the macOS one was
    // listed, so on a Linux host (or a CI leg with PLAYWRIGHT_BROWSERS_PATH
    // unset) the default cache was never even opened.
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
    process.env.XDG_CACHE_HOME && path.join(process.env.XDG_CACHE_HOME, 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'ms-playwright'),
  ].filter(Boolean)
  const candidates = []
  for (const root of roots) {
    let entries
    try {
      entries = await fs.readdir(root)
    } catch {
      continue
    }
    for (const entry of entries.sort().reverse()) {
      if (!entry.startsWith('chromium-')) continue
      candidates.push(
        path.join(root, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        // Playwright ships Linux browsers as `chrome-linux64/` (verified against
        // the real chromium-linux.zip for build v1200: the archive contains
        // `chrome-linux64/chrome`, not `chrome-linux/chrome`). The old
        // `chrome-linux` guess never resolved, so on Linux this function always
        // threw BROWSER_UNAVAILABLE and every "real Chromium" suite silently
        // self-skipped — a fake green, not an environment absence.
        path.join(root, entry, 'chrome-linux64', 'chrome'),
        path.join(root, entry, 'chrome-linux', 'chrome'),
        path.join(root, entry, 'chrome-win', 'chrome.exe'),
      )
    }
  }
  return candidates
}

export async function discoverChromium(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.DSH_AGENT_BROWSER_CHROMIUM,
    process.env.CHROME_PATH,
    ...await cachedPlaywrightChromiums(),
    ...MAC_CANDIDATES,
  ].filter(Boolean)
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate)
    if (await exists(resolved)) return resolved
  }
  throw new HostError(
    ERROR_CODES.BROWSER_UNAVAILABLE,
    'No Chromium executable found; set executablePath or DSH_AGENT_BROWSER_CHROMIUM',
  )
}

function verifyCommandLine(args, profileDir, proxyServer) {
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
    throw new HostError(ERROR_CODES.CDP_ERROR, 'Browser.getBrowserCommandLine returned invalid arguments')
  }
  if (!args.includes('--headless=new') || !args.includes('--remote-debugging-pipe')) {
    throw new HostError(ERROR_CODES.CDP_ERROR, 'Chromium did not start in headless pipe mode')
  }
  if (!args.includes(`--user-data-dir=${profileDir}`)) {
    throw new HostError(ERROR_CODES.CDP_ERROR, 'Chromium command line does not contain the selected profile')
  }
  for (const required of ['--password-store=basic', '--use-mock-keychain']) {
    if (!args.includes(required)) {
      throw new HostError(ERROR_CODES.CDP_ERROR, `Chromium command line is missing keychain isolation flag: ${required}`)
    }
  }
  if (proxyServer) {
    for (const required of [
      `--proxy-server=${proxyServer}`,
      '--proxy-bypass-list=<-loopback>',
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ]) {
      if (!args.includes(required)) {
        throw new HostError(ERROR_CODES.CDP_ERROR, `Chromium command line is missing egress proxy flag: ${required}`)
      }
    }
  }
  for (const forbidden of ['--no-sandbox', '--disable-setuid-sandbox', '--remote-debugging-port']) {
    if (args.some(arg => arg === forbidden || arg.startsWith(`${forbidden}=`))) {
      throw new HostError(ERROR_CODES.CDP_ERROR, `Chromium command line contains forbidden flag: ${forbidden}`)
    }
  }
}

export function buildChromiumArgs(options = {}) {
  const { proxyServer } = typeof options === 'string' ? { proxyServer: options } : options
  const proxyMatch = typeof proxyServer === 'string' ? /^127\.0\.0\.1:(\d+)$/u.exec(proxyServer) : null
  const proxyPort = proxyMatch ? Number(proxyMatch[1]) : undefined
  if (proxyServer !== undefined && (!proxyMatch || !Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65_535)) {
    throw new HostError(ERROR_CODES.INVALID_ARGUMENT, 'proxyServer must be a 127.0.0.1 TCP address with a valid port')
  }
  const proxyArgs = proxyServer
    ? [
      `--proxy-server=${proxyServer}`,
      '--proxy-bypass-list=<-loopback>',
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ]
    : []
  return [
    '--enable-automation',
    '--no-first-run',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--metrics-recording-only',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    ...proxyArgs,
    'about:blank',
  ]
}

export class ChromiumProcess {
  constructor(config = {}) {
    this.config = config
    this.child = undefined
    this.cdp = undefined
    this.launch = undefined
    this.socket = undefined
    this.profileDir = config.profileDir
    this.ownsProfileDir = false
    this.stderrTail = ''
    this.browserCommandLine = undefined
    this.closing = undefined
    this.isClosing = false
    this.crashReported = false
  }

  async start() {
    if (this.cdp) return this.cdp
    if (this.config.noSandbox) {
      throw new HostError(ERROR_CODES.INVALID_ARGUMENT, 'noSandbox is not supported; use the LaunchServices sandbox helper')
    }
    const executablePath = await discoverChromium(this.config.executablePath)
    if (this.config.launcherPath && process.platform !== 'darwin') {
      throw new HostError(ERROR_CODES.INVALID_ARGUMENT, 'firewall launcher is only supported on macOS')
    }
    if (!this.profileDir && this.config.ephemeralProfile) {
      this.profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-agent-browser-'))
      this.ownsProfileDir = true
    } else {
      if (!this.profileDir) this.profileDir = path.join(os.homedir(), '.dsh', 'agent-browser', 'profile')
      await fs.mkdir(this.profileDir, { recursive: true, mode: 0o700 })
    }
    const extraArgs = buildChromiumArgs({ proxyServer: this.config.proxyServer })
    try {
      if (process.platform === 'darwin') {
        this.launch = await launchSandboxChromium({
          chromiumPath: executablePath,
          chromiumLauncherPath: this.config.launcherPath,
          profileDir: this.profileDir,
          chromiumArgs: extraArgs,
          helperAppPath: this.config.helperAppPath,
          runtimeRoot: this.config.runtimeRoot,
          launchTimeoutMs: this.config.launchTimeoutMs ?? 10_000,
          handshakeTimeoutMs: this.config.handshakeTimeoutMs ?? 5_000,
        })
        this.socket = this.launch.socket
        this.child = {
          pid: this.launch.ready.chromiumPid,
          exitCode: null,
          signalCode: null,
          kill: signal => {
            this.crash(new HostError(ERROR_CODES.BROWSER_CRASHED, `Chromium terminated (${signal ?? 'unknown'})`))
            return true
          },
        }
        this.cdp = new CdpPipeClient({
          input: this.socket,
          output: this.socket,
          onEvent: message => this.config.onEvent?.(message),
          timeoutMs: this.config.cdpTimeoutMs ?? 10_000,
          startupMethods: ['Browser.getVersion', 'Browser.getBrowserCommandLine'],
          // The Linux leg reports WHY Chromium died through stderrTail; the
          // macOS leg has no stderr, so hand it the helper's own stage log.
          closeDetails: () => this.launch?.startupDiagnostics,
        })
        this.socket.on('close', () => {
          if (!this.isClosing) this.crash(new HostError(ERROR_CODES.BROWSER_CRASHED, 'Chromium helper connection closed'))
        })
        this.socket.on('error', error => {
          if (!this.isClosing) this.crash(error)
        })
      } else {
        const args = [
          '--headless=new',
          '--remote-debugging-pipe',
          `--user-data-dir=${this.profileDir}`,
          ...extraArgs,
        ]
        this.child = spawn(executablePath, args, {
          stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
        this.child.stderr?.on('data', chunk => {
          this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-8192)
        })
        this.cdp = new CdpPipeClient({
          input: this.child.stdio[3],
          output: this.child.stdio[4],
          onEvent: message => this.config.onEvent?.(message),
          timeoutMs: this.config.cdpTimeoutMs ?? 10_000,
          startupMethods: ['Browser.getVersion', 'Browser.getBrowserCommandLine'],
        })
        this.child.on('error', error => this.crash(error))
        this.child.on('exit', (code, signal) => {
          this.crash(new HostError(
            ERROR_CODES.BROWSER_CRASHED,
            `Chromium exited (${code ?? signal ?? 'unknown'})`,
            { code, signal, stderrTail: this.stderrTail },
          ))
        })
        // Same shape the macOS helper path publishes via launchSandboxChromium:
        // `launch.ready.chromiumPid`. Callers (service.verifyFirewallSlot and the
        // WebTransport E2E evidence) read that path unconditionally, so on a
        // non-darwin host it was always undefined and the PID of a perfectly
        // healthy browser looked "not alive". Publish the real spawned PID
        // instead of leaving the field macOS-only.
        this.launch = {
          ready: {
            chromiumPid: this.child.pid,
            processGroupId: this.child.pid,
            chromiumPath: executablePath,
          },
        }
      }

      const version = await this.cdp.send('Browser.getVersion')
      if (!version?.product) throw new HostError(ERROR_CODES.CDP_ERROR, 'Browser.getVersion returned no product')
      const command = await this.cdp.send('Browser.getBrowserCommandLine')
      this.browserCommandLine = command?.arguments
      verifyCommandLine(this.browserCommandLine, this.profileDir, this.config.proxyServer)
      this.cdp.completeStartup()
      return this.cdp
    } catch (error) {
      await this.close().catch(() => {})
      // A start-up failure on a non-darwin host surfaces as a bare ECONNRESET
      // from the CDP pipe: Chromium writes its reason to stderr and exits, and
      // the pipe closes before the first command is answered. Without the
      // stderr tail that reads like a random socket error and hides the actual
      // cause (on a stock Ubuntu runner: the kernel user-namespace sandbox is
      // unavailable, so Chromium aborts unless it is told how to run). Attach
      // what Chromium said, so the failure is diagnosable from the CI log
      // instead of requiring a reproduction on the runner.
      if (this.stderrTail && !error.details?.stderrTail) {
        // stderrTail keeps the LAST 8 KiB, and a Linux Chromium start-up crash
        // emits a backtrace hundreds of frames long — so the tail alone is
        // nothing but "#37 0x... (/lib/...)" and hides the one line that says
        // why. Report the FIRST lines (the reason: "No usable sandbox",
        // missing library, a FATAL: line) and keep the tail in details for
        // anyone who wants the full stack.
        const raw = this.stderrTail
        const head = raw.slice(0, 2000).replace(/\s+/gu, ' ').trim().slice(0, 600)
        error.details = { ...(error.details ?? {}), stderrTail: raw.slice(-4000), stderrHead: raw.slice(0, 2000) }
        error.message = `${error.message} — Chromium stderr (first lines): ${head}`
      }
      // macOS: no stderr, but the launch carried the helper's stage log at the
      // moment it was removed. Report the last lines instead of a bare code.
      const startup = error.startupDiagnostics ?? this.launch?.startupDiagnostics
      if (startup && !error.details?.startup) {
        error.details = { ...(error.details ?? {}), startup }
        const tail = String(startup.logTail ?? '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
        if (tail) error.message = `${error.message} — helper log (last lines): ${tail}`
      }
      throw error
    }
  }

  crash(error) {
    if (this.crashReported || this.isClosing) return
    this.crashReported = true
    this.cdp?.closeWithError(error)
    this.config.onCrash?.(error)
    void this.close().catch(() => {})
  }

  async close() {
    if (this.closing) return this.closing
    this.isClosing = true
    this.closing = (async () => {
      if (this.cdp && !this.cdp.closed) {
        await this.cdp.send('Browser.close').catch(() => {})
      }
      // Dispatch on HOW the browser was started, not on whether `launch` exists.
      // `launch` now carries a ready-record on every platform (so callers can
      // read launch.ready.chromiumPid), but only the macOS helper path has a
      // `launch.dispose()` that reaps the process. On a non-darwin host the
      // child is ours to kill, and taking the launch branch would close the CDP
      // pipe while leaving Chromium running — which is exactly what turned the
      // WebTransport evidence test red with "Chromium process should be gone
      // after Host disposal" (true !== false, run 49096688220).
      const helperLaunched = typeof this.launch?.dispose === 'function'
      if (helperLaunched) {
        const socket = this.socket
        if (socket && !socket.destroyed) {
          await Promise.race([
            new Promise(resolve => socket.once('close', resolve)),
            new Promise(resolve => setTimeout(resolve, 1_000)),
          ])
        }
        await this.launch.dispose().catch(error => {
          if (this.launch.disposeError) throw this.launch.disposeError
          throw error
        })
      } else if (this.child) {
        const child = this.child
        if (child.exitCode === null || child.signalCode === null) {
          await new Promise(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resolve()
              return
            }
            const timer = setTimeout(() => child.kill('SIGKILL'), 3_000)
            timer.unref?.()
            child.once('exit', () => {
              clearTimeout(timer)
              resolve()
            })
            child.kill('SIGTERM')
          })
        }
      }
      this.cdp?.close()
      this.cdp = undefined
      this.socket = undefined
      this.launch = undefined
      this.child = undefined
      if (this.ownsProfileDir && this.profileDir) {
        const quarantine = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-agent-browser-quarantine-'))
        const moved = path.join(quarantine, 'profile')
        await fs.rename(this.profileDir, moved).catch(async () => {
          await fs.rm(this.profileDir, { recursive: true, force: true }).catch(() => {})
        })
        await fs.rm(quarantine, { recursive: true, force: true }).catch(() => {})
      }
    })()
    return this.closing
  }
}
