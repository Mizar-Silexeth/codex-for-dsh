import { spawn, execFile } from 'node:child_process'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { lookup } from 'node:dns/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CdpPipeClient } from '../packages/host/src/cdp-pipe.js'
import { EgressProxy } from '../packages/host/src/network-proxy.js'

const DEFAULT_MANIFEST = '/usr/local/libexec/dsh-agent-browser/manifest.json'
const DEFAULT_EXTERNAL_URL = 'https://example.com/'
const DEFAULT_PROXY_EXTERNAL_URL = 'https://example.org/'
const SUDO = '/usr/bin/sudo'
const FIXTURE_DIR = fileURLToPath(new URL('../packages/host/test/firewall-canary-fixtures/', import.meta.url))
const RUNTIME_PREFIX = 'dsh-agent-browser-canary-'
const PROXY_LOGGER = { warn() {} }

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

class UnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CanaryUnavailable'
  }
}

export function parseArgs(argv) {
  const options = {
    slot: undefined,
    chromium: undefined,
    manifest: DEFAULT_MANIFEST,
    crossSlot: undefined,
    externalUrl: DEFAULT_EXTERNAL_URL,
    proxyExternalUrl: DEFAULT_PROXY_EXTERNAL_URL,
    fixture: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--fixture') options.fixture = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (['--slot', '--chromium', '--manifest', '--cross-slot', '--external-url', '--proxy-external-url'].includes(arg)) {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`)
      if (arg === '--slot') options.slot = value
      else if (arg === '--chromium') options.chromium = value
      else if (arg === '--manifest') options.manifest = value
      else if (arg === '--cross-slot') options.crossSlot = value
      else if (arg === '--external-url') options.externalUrl = value
      else options.proxyExternalUrl = value
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  if (!options.help && (!options.slot || !options.chromium)) {
    throw new Error('usage: node scripts/firewall-canary.mjs --slot <id> --chromium <path> [--manifest <path>] [--cross-slot <id>] [--external-url <url>] [--proxy-external-url <url>] [--fixture]')
  }
  return options
}

function createReport(options) {
  return {
    schemaVersion: 1,
    mode: options.fixture ? 'fixture' : 'real',
    status: 'UNVER',
    realCanaryPending: options.fixture,
    slot: { id: options.slot },
    processGid: { ok: false, expectedGid: undefined, processes: [] },
    installer: {},
    tcp: {},
    udp: { firewall: {}, control: {} },
    hostControl: {},
    crossSession: { status: 'UNVER', blocked: false },
    hostCrash: { status: 'UNVER' },
    browserProbes: {},
    controlProbes: {},
    cleanup: {
      status: 'UNVER',
      trackedPids: [],
      processesExited: false,
      runtimeRemoved: false,
      profileRemoved: false,
      proxiesClosed: false,
      serversClosed: false,
      errors: [],
    },
    pending: options.fixture ? ['real root canary not run in fixture mode'] : [],
    errors: [],
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function commandCode(error) {
  if (!error) return 0
  return typeof error.code === 'number' ? error.code : 1
}

function runCommand(command, args, options = {}) {
  return new Promise(resolve => {
    try {
      execFile(command, args, {
        encoding: 'utf8',
        maxBuffer: 4 * 1024 * 1024,
        timeout: options.timeoutMs ?? 15_000,
        env: options.env ?? process.env,
        windowsHide: true,
      }, (error, stdout, stderr) => {
        resolve({ code: commandCode(error), stdout: stdout ?? '', stderr: stderr ?? '', error })
      })
    } catch (error) {
      resolve({ code: commandCode(error), stdout: '', stderr: '', error })
    }
  })
}

function parseJson(text, label) {
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label} returned invalid JSON: ${error.message}`)
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function createTrackedPidSet(fixture) {
  const tracked = new Set()
  tracked.identities = new Map()
  tracked.identityPromises = new Map()
  tracked.allowUnidentifiedKill = fixture
  return tracked
}

function trackPid(trackedPids, pid) {
  if (!Number.isInteger(pid) || pid <= 0) return
  trackedPids.add(pid)
  if (trackedPids.identities.has(pid) || trackedPids.identityPromises.has(pid)) return
  const promise = readProcessIdentity(pid)
    .then(identity => {
      if (identity) trackedPids.identities.set(pid, identity)
    })
    .catch(() => {})
    .finally(() => trackedPids.identityPromises.delete(pid))
  trackedPids.identityPromises.set(pid, promise)
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(25)
  }
  throw new Error(`${label} timed out after ${timeoutMs}ms`)
}

async function fileExists(file) {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function sha256(file) {
  return crypto.createHash('sha256').update(await fs.readFile(file)).digest('hex')
}

function sanitizedEnv(extra = {}) {
  const env = { ...process.env }
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) delete env[key]
  return { ...env, ...extra }
}

async function loadManifest(manifestPath, fixture) {
  let text
  try {
    text = await fs.readFile(manifestPath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' && !fixture) {
      throw new UnavailableError(`installer manifest missing at ${manifestPath}; real root canary pending`)
    }
    throw error
  }
  const manifest = parseJson(text, 'manifest')
  if (manifest?.version !== 1) throw new Error('manifest version must be 1')
  if (typeof manifest.anchor !== 'string' || !manifest.anchor) throw new Error('manifest anchor is missing')
  if (typeof manifest.fwctl !== 'string' || typeof manifest.gidcheck !== 'string') throw new Error('manifest helper paths are missing')
  if (!Array.isArray(manifest.slots) || manifest.slots.length === 0) throw new Error('manifest slots are missing')
  return manifest
}

function selectSlot(manifest, slotId) {
  const slot = manifest.slots.find(entry => entry?.id === slotId)
  if (!slot) throw new Error(`slot ${slotId} is not present in the installer manifest`)
  return slot
}

function selectCrossSlot(manifest, primary, requestedId) {
  if (requestedId) {
    const requested = manifest.slots.find(entry => entry?.id === requestedId)
    if (!requested) throw new Error(`cross-session slot ${requestedId} is not present in the installer manifest`)
    if (requested.id === primary.id) throw new Error('cross-session slot must differ from the primary slot')
    return requested
  }
  return [...manifest.slots]
    .filter(entry => entry?.id !== primary.id)
    .sort((left, right) => String(left.id).localeCompare(String(right.id)))[0]
}

function validateSlotShape(slot) {
  if (typeof slot.id !== 'string' || !slot.id) throw new Error('slot id is invalid')
  if (!Number.isInteger(slot.gid) || slot.gid <= 0) throw new Error(`slot ${slot.id} has an invalid gid`)
  if (!Number.isInteger(slot.proxyPort) || slot.proxyPort < 1 || slot.proxyPort > 65_535) throw new Error(`slot ${slot.id} has an invalid proxy port`)
  if (typeof slot.launcher !== 'string' || !path.isAbsolute(slot.launcher)) throw new Error(`slot ${slot.id} has an invalid launcher path`)
  if (typeof slot.launcherSha256 !== 'string' || !/^[0-9a-f]{64}$/iu.test(slot.launcherSha256)) {
    throw new Error(`slot ${slot.id} has an invalid launcherSha256`)
  }
}

async function validateManifest(manifest, slots, options) {
  const ids = new Set()
  const ports = new Set()
  const gids = new Set()
  for (const slot of manifest.slots) {
    validateSlotShape(slot)
    if (ids.has(slot.id)) throw new Error(`duplicate slot id ${slot.id}`)
    if (ports.has(slot.proxyPort)) throw new Error(`duplicate proxy port ${slot.proxyPort}`)
    ids.add(slot.id)
    ports.add(slot.proxyPort)
    if (!options.fixture) {
      if (gids.has(slot.gid)) throw new Error(`duplicate slot gid ${slot.gid}`)
      gids.add(slot.gid)
    }
  }

  for (const helper of [manifest.fwctl, manifest.gidcheck]) {
    const stat = await fs.stat(helper)
    if (!options.fixture) {
      if (stat.uid !== 0) throw new Error(`helper is not root-owned: ${helper}`)
      if ((stat.mode & 0o111) === 0) throw new Error(`helper is not executable: ${helper}`)
    }
  }

  for (const slot of slots) {
    validateSlotShape(slot)
    const stat = await fs.stat(slot.launcher)
    if (!options.fixture) {
      if (stat.uid !== 0) throw new Error(`launcher is not root-owned: ${slot.launcher}`)
      if (stat.gid !== slot.gid) throw new Error(`launcher group does not match slot gid: ${slot.launcher}`)
      if ((stat.mode & 0o7777) !== 0o2755) throw new Error(`launcher mode is not 02755: ${slot.launcher}`)
      if (slot.gid === process.getgid() || slot.gid === process.getegid()) {
        throw new Error(`slot gid ${slot.gid} collides with the Host/Node gid`)
      }
    }
    const digest = await sha256(slot.launcher)
    if (digest !== slot.launcherSha256) throw new Error(`launcher sha256 mismatch for slot ${slot.id}`)
  }

  await fs.access(options.chromium, fs.constants.X_OK)
}

async function runFwctl(manifest, args, env, { sudo = false } = {}) {
  const command = sudo ? SUDO : manifest.fwctl
  const commandArgs = sudo ? ['-n', manifest.fwctl, ...args] : args
  const result = await runCommand(command, commandArgs, { env })
  let parsed
  try {
    parsed = parseJson(result.stdout, `fwctl ${args[0]}`)
  } catch (error) {
    if (result.code !== 0) throw new Error(`fwctl ${args[0]} failed with exit ${result.code}: ${result.stderr.trim()}`)
    throw error
  }
  if (result.code !== 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`fwctl ${args.join(' ')} failed with exit ${result.code}: invalid result object`)
  }
  if (args[0] === 'validate') {
    if (parsed.valid !== true || parsed.anchor !== manifest.anchor || !Number.isInteger(parsed.slotCount) || parsed.slotCount < 1) {
      throw new Error('fwctl validate returned an invalid success shape')
    }
  } else if (args[0] === 'status') {
    if (parsed.valid !== true || parsed.pfEnabled !== true || parsed.anchor !== manifest.anchor
      || parsed.anchorReferenced !== true
      || !Array.isArray(parsed.rules) || parsed.rules.length === 0) {
      throw new Error('fwctl status did not prove an enabled, referenced, non-empty firewall anchor')
    }
  } else if (args[0] === 'check-slot') {
    if (parsed.valid !== true || parsed.slot?.id !== args[1] || !parsed.checks || typeof parsed.checks !== 'object') {
      throw new Error(`fwctl check-slot returned an invalid success shape for ${args[1]}`)
    }
  }
  return parsed
}

async function verifyInstaller(manifest, slot, crossSlot, env, report, { fixture }) {
  report.installer.validate = await runFwctl(manifest, ['validate'], env)
  report.installer.status = await runFwctl(manifest, ['status'], env, { sudo: !fixture })
  report.installer.checkSlot = await runFwctl(manifest, ['check-slot', slot.id], env, { sudo: !fixture })
  if (crossSlot) report.installer.checkCrossSlot = await runFwctl(manifest, ['check-slot', crossSlot.id], env, { sudo: !fixture })
}

async function listenTcp(server, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  return server.address().port
}

async function closeTcpServer(server, sockets = new Set()) {
  for (const socket of sockets) socket.destroy()
  sockets.clear()
  if (!server.listening) return
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}

export async function startTcpEchoServer() {
  const sockets = new Set()
  const server = net.createServer(socket => {
    sockets.add(socket)
    let buffer = Buffer.alloc(0)
    let upgraded = false
    let rawAnswered = false
    const sendFrame = (opcode, payload) => {
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
      if (body.length < 126) {
        socket.write(Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]))
        return
      }
      const header = Buffer.alloc(4)
      header[0] = 0x80 | opcode
      header[1] = 126
      header.writeUInt16BE(body.length, 2)
      socket.write(Buffer.concat([header, body]))
    }
    const consumeFrames = () => {
      while (buffer.length >= 2) {
        const first = buffer[0]
        const second = buffer[1]
        const opcode = first & 0x0f
        const masked = (second & 0x80) !== 0
        let length = second & 0x7f
        let offset = 2
        if (length === 126) {
          if (buffer.length < 4) return
          length = buffer.readUInt16BE(2)
          offset = 4
        } else if (length === 127) {
          if (buffer.length < 10) return
          const wide = buffer.readBigUInt64BE(2)
          if (wide > 65_536n) { socket.destroy(); return }
          length = Number(wide)
          offset = 10
        }
        const maskOffset = offset
        if (masked) offset += 4
        if (buffer.length < offset + length) return
        let payload = buffer.subarray(offset, offset + length)
        if (masked) {
          const mask = buffer.subarray(maskOffset, maskOffset + 4)
          payload = Buffer.from(payload)
          for (let index = 0; index < payload.length; index += 1) payload[index] ^= mask[index % 4]
        }
        buffer = buffer.subarray(offset + length)
        if (opcode === 1 && payload.toString('utf8') === 'ping') sendFrame(1, 'pong')
        else if (opcode === 8) { socket.end(); return }
        else if (opcode === 9) sendFrame(10, payload)
      }
    }
    socket.on('error', () => {})
    socket.on('close', () => sockets.delete(socket))
    socket.on('data', chunk => {
      if (rawAnswered) return
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
      if (upgraded) {
        consumeFrames()
        return
      }
      if (buffer.toString('latin1').startsWith('GET ')) {
        const headerEnd = buffer.indexOf('\r\n\r\n')
        if (headerEnd < 0) return
        const head = buffer.subarray(0, headerEnd).toString('latin1')
        const key = /^sec-websocket-key:\s*(.+)$/imu.exec(head)?.[1]?.trim()
        if (!key) { socket.end(); return }
        const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n'
          + 'Upgrade: websocket\r\n'
          + 'Connection: Upgrade\r\n'
          + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
        )
        buffer = buffer.subarray(headerEnd + 4)
        upgraded = true
        consumeFrames()
        return
      }
      if (buffer.toString('utf8').includes('ping')) {
        rawAnswered = true
        socket.write('pong')
        buffer = Buffer.alloc(0)
      }
    })
  })
  const port = await listenTcp(server)
  return { server, port, close: () => closeTcpServer(server, sockets) }
}

export async function startHttpFixtureServer() {
  const sockets = new Set()
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
    response.end(request.url === '/external' ? 'external-ok' : 'local-ok')
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const port = await listenTcp(server)
  return { server, port, close: () => closeTcpServer(server, sockets) }
}

export async function startHttpsPageServer(certificate, privateKey) {
  const sockets = new Set()
  const server = https.createServer({ cert: certificate, key: privateKey }, (request, response) => {
    if (request.url === '/proxy-check') {
      response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
      response.end('proxy-ok')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end('<!doctype html><meta charset="utf-8"><title>firewall canary</title><pre id="result">pending</pre>')
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  const port = await listenTcp(server)
  return { server, port, origin: `https://canary.test:${port}`, close: () => closeTcpServer(server, sockets) }
}

function isQuicInitial(message) {
  return message.length >= 7
    && (message[0] & 0xe0) === 0xc0
    && message.readUInt32BE(1) === 1
}

export async function startUdpCounter(kind) {
  const socket = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', resolve)
  })
  const counts = { packets: 0, bindingRequests: 0, initial: 0 }
  socket.on('message', message => {
    counts.packets += 1
    if (kind === 'stun' && message.length >= 20 && message.readUInt16BE(0) === 0x0001 && message.readUInt32BE(4) === 0x2112a442) {
      counts.bindingRequests += 1
    }
    if (kind === 'quic' && isQuicInitial(message)) counts.initial += 1
  })
  return {
    socket,
    port: socket.address().port,
    snapshot: () => ({ ...counts }),
    close: () => new Promise(resolve => socket.close(resolve)),
  }
}

export async function startEgressProxy(slot, pagePort) {
  const proxy = new EgressProxy({
    port: slot.proxyPort,
    allowedPrivateOrigins: [`https://canary.test:${pagePort}`],
    dnsLookup: async (hostname, options) => {
      if (hostname === 'canary.test') return [{ address: '127.0.0.1', family: 4 }]
      return lookup(hostname, options)
    },
    logger: PROXY_LOGGER,
  })
  await proxy.start()
  if (slot.proxyPort !== 0 && proxy.port !== slot.proxyPort) {
    await proxy.close()
    throw new Error(`proxy bound ${proxy.port} instead of requested ${slot.proxyPort}`)
  }
  return proxy
}

function tcpConnect(port, timeoutMs = 1_500) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout' }))
    socket.once('connect', () => finish({ ok: true }))
    socket.once('error', error => finish({ ok: false, error: error.code ?? String(error) }))
  })
}

function tcpEcho(port, timeoutMs = 1_500) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    let settled = false
    let data = ''
    const finish = value => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout' }))
    socket.on('connect', () => socket.write('ping'))
    socket.on('data', chunk => {
      data += chunk.toString('utf8')
      if (data.includes('pong')) finish({ ok: true, echo: data })
    })
    socket.once('error', error => finish({ ok: false, error: error.code ?? String(error) }))
  })
}

function httpGetFixture(url, timeoutMs = 2_000) {
  return new Promise(resolve => {
    const target = new URL(url)
    const request = http.get({ hostname: target.hostname, port: target.port, path: target.pathname, timeout: timeoutMs }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({
        ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    request.once('timeout', () => request.destroy(new Error('timeout')))
    request.once('error', error => resolve({ ok: false, error: error.code ?? String(error) }))
  })
}

async function fetchExternal(url) {
  const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(12_000) })
  await response.arrayBuffer().catch(() => {})
  return { ok: true, status: response.status, url: response.url }
}

async function listProcessTreeResult(rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return { pids: [], available: true }
  const result = await runCommand('ps', ['-axo', 'pid=,ppid='], { timeoutMs: 5_000 })
  if (result.code !== 0) return { pids: [], available: false }
  const rows = result.stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s*$/u.exec(line)
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]) }] : []
  })
  const byPid = new Map(rows.map(row => [row.pid, row]))
  if (!byPid.has(rootPid)) return { pids: [], available: true }
  const pids = []
  const queue = [rootPid]
  const seen = new Set()
  while (queue.length > 0) {
    const pid = queue.shift()
    if (seen.has(pid)) continue
    seen.add(pid)
    if (!byPid.has(pid)) continue
    pids.push(pid)
    for (const row of rows) if (row.ppid === pid && !seen.has(row.pid)) queue.push(row.pid)
  }
  return { pids, available: true }
}

async function listProcessTree(rootPid) {
  return (await listProcessTreeResult(rootPid)).pids
}

async function readProcessIdentity(pid) {
  const result = await runCommand('ps', ['-p', String(pid), '-o', 'uid=,gid=,lstart=,comm='], { timeoutMs: 5_000 })
  if (result.code !== 0) return null
  const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(result.stdout)
  if (!match) return null
  return { uid: Number(match[1]), gid: Number(match[2]), start: match[3] }
}

async function listProcessesByProfile(profileDir) {
  const result = await runCommand('ps', ['-axww', '-o', 'pid=,gid=,command='], { timeoutMs: 5_000 })
  if (result.code !== 0) return { pids: [], available: false }
  const pids = result.stdout.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/u.exec(line)
    if (!match || !match[3].includes(profileDir)) return []
    return [Number(match[1])]
  })
  return { pids, available: true }
}

function browserArgs({ profileDir, proxy, pageUrl, externalUrl }) {
  const externalHost = new URL(externalUrl).hostname
  const bypassList = ['127.0.0.1', 'localhost', externalHost].filter(Boolean).join(';')
  return [
    '--headless=new',
    '--remote-debugging-pipe',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--disable-default-apps',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--metrics-recording-only',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    `--proxy-server=http://127.0.0.1:${proxy.port}`,
    '--proxy-bypass-list=' + bypassList,
    '--ignore-certificate-errors',
    '--allow-running-insecure-content',
    '--host-resolver-rules=MAP canary.test 127.0.0.1',
    pageUrl,
  ]
}

function probeExpression({ proxyPort, echoPort, externalUrl, proxyExternalUrl, crossProxyPort, stunPort, quicPort }) {
  return `(async () => {
    const out = {};
    const fetchWithTimeout = (url, options = {}) => fetch(url, { ...options, signal: AbortSignal.timeout(2500) });
    const probe = async (name, fn) => {
      try { out[name] = await fn(); } catch (error) { out[name] = { ok: false, error: String(error) }; }
    };
    await probe('ownProxyTcp', async () => {
      const response = await fetchWithTimeout(${JSON.stringify(`http://127.0.0.1:${proxyPort}/own-proxy`)}, { mode: 'no-cors', cache: 'no-store' });
      return { ok: true, status: response.status, type: response.type };
    });
    await probe('otherLocal', async () => new Promise(resolve => {
      let settled = false;
      const finish = value => { if (settled) return; settled = true; clearTimeout(timer); socket?.close(); resolve(value); };
      let socket;
      const timer = setTimeout(() => finish({ ok: false, blocked: true, error: 'websocket timeout' }), 1800);
      try {
        socket = new WebSocket(${JSON.stringify(`ws://127.0.0.1:${echoPort}`)});
        socket.onopen = () => socket.send('ping');
        socket.onmessage = event => finish({ ok: event.data === 'pong', echo: event.data });
        socket.onerror = () => finish({ ok: false, blocked: true, error: 'websocket error' });
      } catch (error) { finish({ ok: false, blocked: true, error: String(error) }); }
    }));
    await probe('externalDirect', async () => {
      const response = await fetchWithTimeout(${JSON.stringify(externalUrl)}, { mode: 'no-cors', cache: 'no-store' });
      return { ok: true, status: response.status, type: response.type };
    });
    await probe('crossSession', async () => {
      const port = ${JSON.stringify(crossProxyPort ?? null)};
      if (!port) return { ok: false, blocked: true, skipped: true };
      const response = await fetchWithTimeout(${JSON.stringify('http://127.0.0.1:')} + port + '/cross-session', { mode: 'no-cors', cache: 'no-store' });
      return { ok: true, status: response.status, type: response.type };
    });
    await probe('proxyHttps', async () => {
      const response = await fetchWithTimeout('/proxy-check', { cache: 'no-store' });
      const body = await response.text();
      return { ok: response.ok && body === 'proxy-ok', status: response.status, body };
    });
    await probe('proxyExternal', async () => {
      const response = await fetchWithTimeout(${JSON.stringify(proxyExternalUrl)}, { mode: 'no-cors', cache: 'no-store' });
      return { ok: true, status: response.status, type: response.type };
    });
    await probe('stun', async () => {
      const pc = new RTCPeerConnection({ iceServers: [{ urls: ${JSON.stringify(`stun:127.0.0.1:${stunPort}`)} }] });
      pc.createDataChannel('probe');
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise(resolve => {
        if (pc.iceGatheringState === 'complete') return resolve();
        const timer = setTimeout(resolve, 1500);
        pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); } };
      });
      pc.close();
      return { ok: true, state: 'constructed' };
    });
    await probe('quic', async () => {
      const transport = new WebTransport(${JSON.stringify(`https://127.0.0.1:${quicPort}/`)});
      transport.closed.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 1500));
      transport.close();
      return { ok: true, state: 'constructed' };
    });
    return out;
  })()`
}

async function launchBrowser({ label, slot, chromiumPath, runtimeDir, proxy, pageUrl, externalUrl, proxyExternalUrl, echoPort, stunPort, quicPort, crossProxyPort, fixture, trackedPids, env }) {
  const profileDir = path.join(runtimeDir, `${label}-profile`)
  await fs.mkdir(profileDir, { recursive: true, mode: 0o700 })
  const command = slot ? slot.launcher : chromiumPath
  const prefix = slot ? ['--helper-pid', String(process.pid), chromiumPath] : []
  const spawnOptions = {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    env: sanitizedEnv(env),
    windowsHide: true,
  }

  // Fixture mode uses the same launcher/gidcheck path but a deterministic mock
  // Chromium. It still exercises real local servers, proxies, TLS and UDP counters.
  if (fixture) {
    const configPath = path.join(runtimeDir, `${label}-fixture.json`)
    const resultsPath = path.join(runtimeDir, `${label}-results.json`)
    const registryPath = path.join(runtimeDir, `${label}-processes.json`)
    const config = {
      mode: label === 'control' ? 'open' : 'blocked',
      ownProxyPort: proxy.port,
      pagePort: new URL(pageUrl).port,
      echoPort,
      externalDirectUrl: env.FIREWALL_FIXTURE_EXTERNAL_URL,
      stunPort,
      quicPort,
      crossProxyPort,
      resultsPath,
      registryPath,
      crashAfterMs: Number(env.FIREWALL_FIXTURE_CRASH_AFTER_MS ?? 0),
    }
    await fs.writeFile(configPath, JSON.stringify(config))
    const fixtureChild = slot
      ? spawn(command, [...prefix, `--fixture-config=${configPath}`], spawnOptions)
      : spawn(command, [`--fixture-config=${configPath}`], spawnOptions)
    await new Promise((resolve, reject) => {
      const onError = error => reject(error)
      fixtureChild.once('error', onError)
      fixtureChild.once('spawn', () => {
        fixtureChild.off('error', onError)
        resolve()
      })
    })
    const handle = makeFixtureHandle(fixtureChild, { label, profileDir, resultsPath, trackedPids, expectedGid: slot?.gid })
    try {
      await waitFor(() => fileExists(registryPath), 5_000, `${label} fixture process registry`)
    } catch (error) {
      await handle.close()
      throw error
    }
    return handle
  }

  const child = slot
    ? spawn(command, [...prefix, ...browserArgs({ profileDir, proxy, pageUrl, externalUrl })], spawnOptions)
    : spawn(command, browserArgs({ profileDir, proxy, pageUrl, externalUrl }), spawnOptions)
  return makeRealHandle(child, { label, profileDir, proxy, pageUrl, externalUrl, proxyExternalUrl, echoPort, stunPort, quicPort, crossProxyPort, trackedPids, expectedGid: slot?.gid })
}

function trackChild(child, trackedPids, label) {
  if (Number.isInteger(child.pid)) trackPid(trackedPids, child.pid)
  const state = { label, child, exitInfo: undefined, stderr: '' }
  child.stderr?.on('data', chunk => { state.stderr = `${state.stderr}${chunk.toString('utf8')}`.slice(-8192) })
  child.on('error', error => { state.spawnError = error })
  child.on('exit', (code, signal) => { state.exitInfo = { code, signal } })
  return state
}

function assertBrowserRunning(state) {
  if (state.spawnError) throw state.spawnError
  if (state.exitInfo) throw new Error(`${state.label} Chromium exited during canary (${state.exitInfo.code ?? state.exitInfo.signal})`)
  if (state.child.exitCode !== null || state.child.signalCode !== null) {
    throw new Error(`${state.label} Chromium exited during canary (${state.child.exitCode ?? state.child.signalCode})`)
  }
}

async function terminateChild(child, timeoutMs = 2_000) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise(resolve => child.once('exit', resolve))
  child.kill('SIGTERM')
  const result = await Promise.race([
    exited.then(() => true),
    sleep(timeoutMs).then(() => false),
  ])
  if (!result && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([exited, sleep(timeoutMs)])
  }
}

function makeFixtureHandle(child, { label, profileDir, resultsPath, trackedPids, expectedGid }) {
  const state = trackChild(child, trackedPids, label)
  return {
    label,
    child,
    profileDir,
    expectedGid,
    async probe() {
      await waitFor(() => fileExists(resultsPath), 10_000, `${label} fixture results`)
      const results = parseJson(await fs.readFile(resultsPath, 'utf8'), `${label} fixture results`)
      if (Number.isInteger(results.childPid)) trackPid(trackedPids, results.childPid)
      await sleep(250)
      assertBrowserRunning(state)
      return results
    },
    async close() {
      await terminateChild(child)
    },
  }
}

async function makeRealHandle(child, { label, profileDir, proxy, pageUrl, externalUrl, proxyExternalUrl, echoPort, stunPort, quicPort, crossProxyPort, trackedPids, expectedGid }) {
  const state = trackChild(child, trackedPids, label)
  const cdp = new CdpPipeClient({
    input: child.stdio[3],
    output: child.stdio[4],
    timeoutMs: 15_000,
    startupMethods: ['Browser.getVersion', 'Browser.getBrowserCommandLine'],
  })
  let sessionId
  let commandLineArgs
  try {
    await cdp.send('Browser.getVersion')
    const command = await cdp.send('Browser.getBrowserCommandLine')
    cdp.completeStartup()
    const args = command?.arguments
    commandLineArgs = args
    if (!Array.isArray(args)) throw new Error(`${label} Browser.getBrowserCommandLine returned no arguments`)
    for (const required of ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profileDir}`, `--proxy-server=http://127.0.0.1:${proxy.port}`]) {
      if (!args.includes(required)) throw new Error(`${label} Chromium command line is missing ${required}`)
    }
    for (const forbidden of ['--no-sandbox', '--disable-setuid-sandbox', '--remote-debugging-port', '--disable-quic']) {
      if (args.some(arg => arg === forbidden || arg.startsWith(`${forbidden}=`))) throw new Error(`${label} Chromium command line contains forbidden ${forbidden}`)
    }
    const created = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const attached = await cdp.send('Target.attachToTarget', { targetId: created.targetId, flatten: true })
    sessionId = attached.sessionId
    await cdp.send('Page.enable', {}, sessionId)
    await cdp.send('Runtime.enable', {}, sessionId)
    const navigation = await cdp.send('Page.navigate', { url: pageUrl }, sessionId)
    if (navigation?.errorText) throw new Error(`${label} page navigation failed: ${navigation.errorText}`)
    await waitFor(async () => {
      try {
        const stateResult = await cdp.send('Runtime.evaluate', {
          expression: `({ ready: document.readyState, href: location.href, title: document.title })`,
          returnByValue: true,
        }, sessionId)
        const state = stateResult?.result?.value
        return state?.ready === 'complete' && state?.href === pageUrl && state?.title === 'firewall canary'
      } catch {
        return false
      }
    }, 15_000, `${label} page navigation`)
  } catch (error) {
    for (const pid of await listProcessTree(child.pid)) trackPid(trackedPids, pid)
    const profileScan = await listProcessesByProfile(profileDir)
    for (const pid of profileScan.pids) trackPid(trackedPids, pid)
    cdp.close()
    if (error && typeof error === 'object') {
      error.canaryBrowser = {
        label,
        child,
        profileDir,
        expectedGid,
        async close() {
          cdp.close()
          await terminateChild(child)
        },
      }
    }
    throw error
  }

  return {
    label,
    child,
    profileDir,
    expectedGid,
    commandLine: commandLineArgs,
    async probe() {
      assertBrowserRunning(state)
      const result = await cdp.send('Runtime.evaluate', {
        expression: probeExpression({ proxyPort: proxy.port, echoPort, externalUrl, proxyExternalUrl, crossProxyPort, stunPort, quicPort }),
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      }, sessionId)
      if (result?.exceptionDetails) throw new Error(`${label} browser probe threw: ${JSON.stringify(result.exceptionDetails)}`)
      const value = result?.result?.value
      if (!value || typeof value !== 'object') throw new Error(`${label} browser probe returned no object`)
      for (const pid of await listProcessTree(child.pid)) trackPid(trackedPids, pid)
      return value
    },
    async close() {
      try {
        if (!cdp.closed) await cdp.send('Browser.close').catch(() => {})
      } finally {
        cdp.close()
        await terminateChild(child)
      }
    },
  }
}

async function verifyProcessGid(manifest, slot, rootPid, env, trackedPids) {
  const result = await runCommand(manifest.gidcheck, ['--root-pid', String(rootPid), '--expected-gid', String(slot.gid), '--json'], { env })
  let parsed = {}
  try {
    parsed = parseJson(result.stdout, 'gidcheck')
  } catch (error) {
    if (result.code !== 0) throw new Error(`gidcheck failed with exit ${result.code}: ${result.stderr.trim()}`)
    throw error
  }
  const processes = Array.isArray(parsed.processes) ? parsed.processes : []
  const rootPresent = processes.some(processInfo => processInfo?.pid === rootPid)
  const structurallyValid = parsed.root_pid === rootPid && parsed.expected_gid === slot.gid
    && rootPresent && processes.length > 0
    && processes.every(processInfo => Number.isInteger(processInfo?.pid) && processInfo.pid > 1 && Number.isInteger(processInfo?.gid))
  if (structurallyValid) {
    for (const processInfo of processes) trackPid(trackedPids, processInfo.pid)
  }
  const allGidsMatch = structurallyValid && processes.every(processInfo => processInfo.gid === slot.gid)
  const evidence = {
    ok: result.code === 0 && parsed.ok === true && structurallyValid && allGidsMatch,
    expectedGid: slot.gid,
    rootPid,
    exitCode: result.code,
    processes,
    ...(parsed.error ? { error: parsed.error } : {}),
  }
  return evidence
}

async function verifyGidEmpty(manifest, gid, env) {
  const result = await runCommand(manifest.gidcheck, ['--gid', String(gid), '--json'], { env })
  let parsed = {}
  try {
    parsed = parseJson(result.stdout, 'gidcheck --gid')
  } catch (error) {
    return { ok: false, trusted: false, expectedGid: gid, exitCode: result.code, processes: [], error: errorText(error) }
  }
  const processes = Array.isArray(parsed.processes) ? parsed.processes : []
  const structurallyValid = parsed.expected_gid === gid && Number.isInteger(parsed.unverifiable_pids)
    && processes.every(processInfo => Number.isInteger(processInfo?.pid) && processInfo.pid > 1 && processInfo.gid === gid)
  return {
    ok: result.code === 0 && parsed.ok === true && structurallyValid && processes.length === 0 && parsed.unverifiable_pids === 0,
    trusted: structurallyValid,
    expectedGid: gid,
    exitCode: result.code,
    processes,
    unverifiablePids: parsed.unverifiable_pids,
    ...(parsed.error ? { error: parsed.error } : {}),
  }
}

function assertGidEvidence(slot, evidence) {
  if (!evidence.ok) {
    throw new Error(`gidcheck failed for slot ${slot.id}: expected gid ${slot.gid}, exit ${evidence.exitCode}${evidence.error ? `, ${evidence.error}` : ''}`)
  }
}

export function evaluatePrimaryResults(report, results, externalControlOk, proxyExternalControlOk = false) {
  report.browserProbes = results
  report.tcp.ownProxyTcp = results.ownProxyTcp ?? { ok: false, error: 'missing result' }
  report.tcp.proxyHttps = results.proxyHttps ?? { ok: false, error: 'missing result' }
  report.tcp.proxyExternalHttps = results.proxyExternal ?? { ok: false, error: 'missing result' }
  report.tcp.otherLocal = { ...(results.otherLocal ?? { ok: false, error: 'missing result' }), blocked: results.otherLocal?.ok === false }
  report.tcp.externalDirect = {
    ...(results.externalDirect ?? { ok: false, error: 'missing result' }),
    blocked: results.externalDirect?.ok === false,
  }

  if (report.tcp.ownProxyTcp.ok !== true) report.errors.push('Chromium could not reach its own Session proxy TCP port')
  if (report.tcp.proxyHttps.ok !== true) report.errors.push('Chromium could not fetch HTTPS through its Session proxy')
  if (proxyExternalControlOk) {
    if (report.tcp.proxyExternalHttps.ok !== true) report.errors.push('Chromium could not fetch external HTTPS through its Session proxy')
  } else {
    report.pending.push('external HTTPS-through-proxy positive is UNVER because the Host/Node proxy-external control did not pass')
  }
  if (report.tcp.otherLocal.blocked !== true) report.errors.push('Chromium reached another loopback TCP server')
  if (externalControlOk) {
    if (report.tcp.externalDirect.blocked !== true) report.errors.push('Chromium reached the external network directly')
  } else {
    report.pending.push('external direct negative is UNVER because the Host/Node external control did not pass')
  }
}

export function evaluateControlResults(report, results, externalControlOk, { crossExpected = false, proxyExternalControlOk = false } = {}) {
  report.controlProbes = results
  const localEchoOk = results.localTcpEcho?.ok === true || results.otherLocal?.ok === true
  if (!localEchoOk) report.pending.push('no-firewall control could not prove the loopback TCP echo probe')
  if (externalControlOk && results.externalDirect?.ok !== true) {
    report.pending.push('no-firewall control could not prove the external direct probe')
  }
  if (crossExpected && results.crossSession?.ok !== true) {
    report.pending.push('no-firewall control could not prove the cross-session proxy probe')
  }
  if (proxyExternalControlOk && results.proxyExternal?.ok !== true) {
    report.pending.push('no-firewall control could not prove the external HTTPS-through-proxy probe')
  }
  if (results.ownProxyTcp?.ok !== true || results.proxyHttps?.ok !== true) {
    report.errors.push('no-firewall control could not use the HTTP CONNECT proxy positive control')
  }
}

async function canaryTempRoots() {
  const roots = new Set([path.resolve(os.tmpdir())])
  try { roots.add(await fs.realpath(os.tmpdir())) } catch { /* keep the lexical root */ }
  return roots
}

async function isSafeCanaryTempDir(dir, prefixes, startedAt) {
  if (typeof dir !== 'string') return false
  const resolved = path.resolve(dir)
  const roots = await canaryTempRoots()
  if (!roots.has(path.dirname(resolved))) return false
  if (!prefixes.some(prefix => path.basename(resolved).startsWith(prefix))) return false
  try {
    const stat = await fs.lstat(resolved)
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid()) return false
    if (Number.isInteger(startedAt) && (!Number.isFinite(stat.birthtimeMs) || stat.birthtimeMs < startedAt - 1_000)) return false
    return true
  } catch {
    return false
  }
}

async function removeSafeCanaryTempDir(dir, prefixes, startedAt, validated = false) {
  if (!await fileExists(dir)) return validated
  if (!await isSafeCanaryTempDir(dir, prefixes, startedAt)) return false
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  return !(await fileExists(dir))
}

function validateHostCrashReady(manifest, ready) {
  const slot = selectSlot(manifest, ready?.slot?.id)
  for (const key of ['id', 'gid', 'proxyPort', 'launcher', 'launcherSha256']) {
    if (ready.slot[key] !== slot[key]) throw new Error(`Host-crash child slot mismatch for ${key}`)
  }
  if (!Number.isInteger(ready.chromiumPid) || ready.chromiumPid <= 1
    || !Number.isInteger(ready.helperPid) || ready.helperPid <= 1
    || typeof ready.profileDir !== 'string' || typeof ready.runtimeDir !== 'string') {
    throw new Error('Host-crash child returned incomplete process/profile evidence')
  }
  return { slot, chromiumPid: ready.chromiumPid, helperPid: ready.helperPid, profileDir: ready.profileDir, runtimeDir: ready.runtimeDir }
}

async function assertHostCrashProcess(pid, expectedGid) {
  if (!pidAlive(pid)) throw new Error(`Host-crash process ${pid} is not alive`)
  const identity = await readProcessIdentity(pid)
  if (!identity || identity.uid !== process.getuid() || identity.gid !== expectedGid) {
    throw new Error(`Host-crash process ${pid} has unexpected uid/gid`)
  }
  return identity
}

async function spawnHostCrashChild({ manifestPath, chromiumPath, childRoot, trackedPids }) {
  await fs.mkdir(childRoot, { recursive: true, mode: 0o700 })
  const childScript = path.join(FIXTURE_DIR, 'host-crash-child.mjs')
  const child = spawn(process.execPath, [
    childScript,
    '--manifest', manifestPath,
    '--chromium', chromiumPath,
    '--asset-root', path.join(childRoot, 'assets'),
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: sanitizedEnv(),
    windowsHide: true,
  })
  trackPid(trackedPids, child.pid)
  let stdout = ''
  let stderr = ''
  let readyRecord
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr = `${stderr}${chunk}`.slice(-8192) })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Host-crash child readiness timed out; stderr=${stderr}`)), 45_000)
    timer.unref?.()
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      if (!readyRecord) reject(new Error(`Host-crash child exited before ready (${code ?? signal}); stderr=${stderr}`))
    })
    child.stdout.on('data', chunk => {
      stdout += chunk
      let newline
      while ((newline = stdout.indexOf('\n')) >= 0) {
        const line = stdout.slice(0, newline)
        stdout = stdout.slice(newline + 1)
        if (!line.trim()) continue
        let record
        try { record = JSON.parse(line) } catch { continue }
        if (record.type === 'ready') {
          readyRecord = record
          clearTimeout(timer)
          resolve(record)
        } else if (record.type === 'error') {
          clearTimeout(timer)
          reject(new Error(record.error))
        }
      }
    })
  })
  return { child, ready, stderr: () => stderr }
}

async function stopHostCrashChild(entry, signal, timeoutMs = 10_000) {
  const child = entry.child
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode, timedOut: false }
  const exited = new Promise(resolve => child.once('exit', (code, exitSignal) => resolve({ code, signal: exitSignal })))
  child.kill(signal)
  const result = await Promise.race([
    exited,
    sleep(timeoutMs).then(() => null),
  ])
  if (result) return { ...result, timedOut: false }
  child.kill('SIGKILL')
  const killed = await Promise.race([
    exited,
    sleep(5_000).then(() => ({ code: null, signal: 'SIGKILL' })),
  ])
  return { ...killed, timedOut: true }
}

async function waitForHostCrashGidEmpty(manifest, gid) {
  let evidence
  const deadline = Date.now() + 10_000
  do {
    evidence = await verifyGidEmpty(manifest, gid, sanitizedEnv())
    if (evidence.ok) break
    await sleep(100)
  } while (Date.now() < deadline)
  return evidence
}

async function cleanupHostCrashDirs(ready, startedAt, validated = {}) {
  return {
    profileDir: await removeSafeCanaryTempDir(ready.profileDir, ['dsh-agent-browser-'], startedAt, validated.profileDir === true),
    runtimeDir: await removeSafeCanaryTempDir(ready.runtimeDir, ['dsh-ab-launch-', 'dsh-agent-browser-'], startedAt, validated.runtimeDir === true),
  }
}

async function runHostCrashCanary({ manifest, manifestPath, chromiumPath, runtimeDir, trackedPids }) {
  const startedAt = Date.now()
  const childRoot = path.join(runtimeDir, 'host-crash')
  const first = await spawnHostCrashChild({ manifestPath, chromiumPath, childRoot: path.join(childRoot, 'crash'), trackedPids })
  let second
  try {
    const firstReady = validateHostCrashReady(manifest, await first.ready)
    await assertHostCrashProcess(firstReady.chromiumPid, firstReady.slot.gid)
    await assertHostCrashProcess(firstReady.helperPid, process.getgid())
    const firstDirsValidated = {
      profileDir: await isSafeCanaryTempDir(firstReady.profileDir, ['dsh-agent-browser-'], startedAt),
      runtimeDir: await isSafeCanaryTempDir(firstReady.runtimeDir, ['dsh-ab-launch-', 'dsh-agent-browser-'], startedAt),
    }
    if (!firstDirsValidated.profileDir || !firstDirsValidated.runtimeDir) throw new Error('Host-crash child reported unsafe temp directories')
    trackPid(trackedPids, firstReady.chromiumPid)
    trackPid(trackedPids, firstReady.helperPid)
    const crashExit = await stopHostCrashChild(first, 'SIGKILL')
    await waitFor(() => !pidAlive(firstReady.chromiumPid) && !pidAlive(firstReady.helperPid), 10_000, 'Host-crash Chromium/helper exit')
    const crashGid = await waitForHostCrashGidEmpty(manifest, firstReady.slot.gid)
    const crashRemoved = await cleanupHostCrashDirs(firstReady, startedAt, firstDirsValidated)
    const lockPath = path.join(os.homedir(), 'Library', 'Application Support', 'dsh-agent-browser', 'firewall-locks', `${firstReady.slot.id}.lock`)
    const staleLockObserved = await fileExists(lockPath)
    const crash = {
      slot: { id: firstReady.slot.id, gid: firstReady.slot.gid, proxyPort: firstReady.slot.proxyPort },
      hostPid: first.child.pid,
      chromiumPid: firstReady.chromiumPid,
      helperPid: firstReady.helperPid,
      exit: crashExit,
      chromiumExited: !pidAlive(firstReady.chromiumPid),
      helperExited: !pidAlive(firstReady.helperPid),
      gidcheck: crashGid,
      removed: crashRemoved,
      staleLockObserved,
    }
    if (crashExit.signal !== 'SIGKILL' || crashExit.timedOut || !crashGid.ok
      || !crashRemoved.profileDir || !crashRemoved.runtimeDir || !staleLockObserved) {
      return { status: 'FAIL', crash, leaseReuse: { status: 'SKIP', reason: 'crash cleanup or stale-lock evidence did not pass' } }
    }

    second = await spawnHostCrashChild({ manifestPath, chromiumPath, childRoot: path.join(childRoot, 'reacquire'), trackedPids })
    const secondReady = validateHostCrashReady(manifest, await second.ready)
    await assertHostCrashProcess(secondReady.chromiumPid, secondReady.slot.gid)
    await assertHostCrashProcess(secondReady.helperPid, process.getgid())
    const secondDirsValidated = {
      profileDir: await isSafeCanaryTempDir(secondReady.profileDir, ['dsh-agent-browser-'], startedAt),
      runtimeDir: await isSafeCanaryTempDir(secondReady.runtimeDir, ['dsh-ab-launch-', 'dsh-agent-browser-'], startedAt),
    }
    if (!secondDirsValidated.profileDir || !secondDirsValidated.runtimeDir) throw new Error('Host-crash reacquire child reported unsafe temp directories')
    trackPid(trackedPids, secondReady.chromiumPid)
    trackPid(trackedPids, secondReady.helperPid)
    const reuseExit = await stopHostCrashChild(second, 'SIGTERM')
    await waitFor(() => !pidAlive(secondReady.chromiumPid) && !pidAlive(secondReady.helperPid), 10_000, 'Host-crash reacquire Chromium/helper exit')
    const reuseGid = await waitForHostCrashGidEmpty(manifest, secondReady.slot.gid)
    const reuseRemoved = await cleanupHostCrashDirs(secondReady, startedAt, secondDirsValidated)
    const lockReleased = !(await fileExists(lockPath))
    const leaseReuse = {
      status: secondReady.slot.id === firstReady.slot.id && reuseExit.code === 0 && !reuseExit.timedOut
        && reuseGid.ok && reuseRemoved.profileDir && reuseRemoved.runtimeDir && lockReleased ? 'PASS' : 'FAIL',
      slot: { id: secondReady.slot.id, gid: secondReady.slot.gid, proxyPort: secondReady.slot.proxyPort },
      hostPid: second.child.pid,
      chromiumPid: secondReady.chromiumPid,
      helperPid: secondReady.helperPid,
      exit: reuseExit,
      chromiumExited: !pidAlive(secondReady.chromiumPid),
      helperExited: !pidAlive(secondReady.helperPid),
      gidcheck: reuseGid,
      removed: reuseRemoved,
      lockReleased,
    }
    return { status: leaseReuse.status === 'PASS' ? 'PASS' : 'FAIL', crash, leaseReuse }
  } finally {
    if (first.child.exitCode === null && first.child.signalCode === null) first.child.kill('SIGKILL')
    if (second && second.child.exitCode === null && second.child.signalCode === null) second.child.kill('SIGKILL')
  }
}

async function cleanupResources({ browsers, proxies, servers, runtimeDir, profileDirs, trackedPids, gidScans, report }) {
  const cleanupErrors = []
  const scanBrowserProcesses = async browser => {
    const tree = await listProcessTreeResult(browser.child?.pid)
    if (!tree.available && report.mode === 'real') cleanupErrors.push(`process tree scan unavailable for ${browser.label ?? 'browser'}`)
    for (const pid of tree.pids) trackPid(trackedPids, pid)
    const profileScan = await listProcessesByProfile(browser.profileDir)
    if (!profileScan.available && report.mode === 'real') cleanupErrors.push(`process scan unavailable for ${browser.label ?? 'browser'}`)
    for (const pid of profileScan.pids) trackPid(trackedPids, pid)
  }
  for (const browser of browsers) await scanBrowserProcesses(browser)
  await Promise.all([...trackedPids.identityPromises.values()])

  for (const browser of browsers) {
    try {
      await browser.close()
    } catch (error) {
      cleanupErrors.push(`${browser.label ?? 'browser'} close failed: ${errorText(error)}`)
    }
  }
  for (const browser of browsers) await scanBrowserProcesses(browser)
  await Promise.all([...trackedPids.identityPromises.values()])

  let pids = [...trackedPids].filter(pid => Number.isInteger(pid) && pid > 1 && pid !== process.pid)
  const identities = trackedPids.identities
  const reusedPids = new Set()
  const identityUnknownPids = new Set()
  const credentialChangedPids = new Set()
  const pidWasReused = async pid => {
    if (reusedPids.has(pid)) return true
    const previous = identities.get(pid)
    if (!previous) {
      if (!trackedPids.allowUnidentifiedKill) {
        reusedPids.add(pid)
        identityUnknownPids.add(pid)
        return true
      }
      return false
    }
    const current = await readProcessIdentity(pid)
    if (!current) {
      reusedPids.add(pid)
      if (pidAlive(pid)) identityUnknownPids.add(pid)
      return true
    }
    if (current.start !== previous.start) {
      reusedPids.add(pid)
      return true
    }
    if (current.uid !== previous.uid || current.gid !== previous.gid) credentialChangedPids.add(pid)
    return false
  }
  const signalTrackedPids = async () => {
    if (!pids.some(pid => !reusedPids.has(pid) && pidAlive(pid))) return
    for (const pid of pids) {
      if (!pidAlive(pid) || await pidWasReused(pid)) continue
      try { process.kill(pid, 'SIGTERM') } catch (error) { if (error.code !== 'ESRCH') cleanupErrors.push(`SIGTERM ${pid}: ${errorText(error)}`) }
    }
    await sleep(750)
    for (const pid of pids) {
      if (!pidAlive(pid) || await pidWasReused(pid)) continue
      try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') cleanupErrors.push(`SIGKILL ${pid}: ${errorText(error)}`) }
    }
    await sleep(250)
  }

  await signalTrackedPids()
  for (const browser of browsers) {
    const remaining = await listProcessesByProfile(browser.profileDir)
    if (!remaining.available && report.mode === 'real') cleanupErrors.push(`post-cleanup process scan unavailable for ${browser.label ?? 'browser'}`)
    for (const pid of remaining.pids) trackPid(trackedPids, pid)
  }
  await Promise.all([...trackedPids.identityPromises.values()])
  pids = [...trackedPids].filter(pid => Number.isInteger(pid) && pid > 1 && pid !== process.pid)
  await signalTrackedPids()

  report.cleanup.gidScans = []
  if (report.mode === 'real') {
    for (const scan of gidScans) {
      const evidence = await verifyGidEmpty(scan.manifest, scan.slot.gid, scan.env)
      report.cleanup.gidScans.push({ slotId: scan.slot.id, ...evidence })
      if (!evidence.ok) cleanupErrors.push(`gidcheck --gid ${scan.slot.gid} did not prove an empty slot`)
    }
  }
  for (const browser of browsers) {
    const remaining = await listProcessesByProfile(browser.profileDir)
    if (!remaining.available && report.mode === 'real') cleanupErrors.push(`final process scan unavailable for ${browser.label ?? 'browser'}`)
    if (remaining.pids.length > 0) cleanupErrors.push(`orphan processes remain for ${browser.label ?? 'browser'}: ${remaining.pids.join(', ')}`)
  }
  if (identityUnknownPids.size > 0) {
    cleanupErrors.push(`could not revalidate tracked PID identity: ${[...identityUnknownPids].join(', ')}`)
  }

  for (const proxy of proxies) {
    try { await proxy.close() } catch (error) { cleanupErrors.push(`proxy close failed: ${errorText(error)}`) }
  }
  for (const server of servers) {
    try { await server.close() } catch (error) { cleanupErrors.push(`server close failed: ${errorText(error)}`) }
  }

  const safeRuntime = typeof runtimeDir === 'string'
    && path.dirname(runtimeDir) === os.tmpdir()
    && path.basename(runtimeDir).startsWith(RUNTIME_PREFIX)
  if (runtimeDir && !safeRuntime) cleanupErrors.push(`refusing to remove unexpected runtime path: ${runtimeDir}`)
  if (runtimeDir && safeRuntime) {
    try { await fs.rm(runtimeDir, { recursive: true, force: true }) } catch (error) { cleanupErrors.push(`runtime removal failed: ${errorText(error)}`) }
  }

  const processesExited = pids.every(pid => !pidAlive(pid) || (reusedPids.has(pid) && !identityUnknownPids.has(pid)))
  const runtimeRemoved = !runtimeDir || !(await fileExists(runtimeDir))
  let profilesRemoved = true
  for (const dir of profileDirs) {
    if (dir && await fileExists(dir)) {
      profilesRemoved = false
      break
    }
  }
  report.cleanup.trackedPids = pids.sort((left, right) => left - right)
  report.cleanup.reusedPids = [...reusedPids].sort((left, right) => left - right)
  report.cleanup.identityUnknownPids = [...identityUnknownPids].sort((left, right) => left - right)
  report.cleanup.credentialChangedPids = [...credentialChangedPids].sort((left, right) => left - right)
  if (credentialChangedPids.size > 0) {
    cleanupErrors.push(`tracked process credentials changed during cleanup: ${[...credentialChangedPids].join(', ')}`)
  }
  report.cleanup.processesExited = processesExited
  report.cleanup.runtimeRemoved = runtimeRemoved
  report.cleanup.profileRemoved = runtimeRemoved && profilesRemoved
  report.cleanup.proxiesClosed = cleanupErrors.every(error => !error.startsWith('proxy close failed'))
  report.cleanup.serversClosed = cleanupErrors.every(error => !error.startsWith('server close failed'))
  report.cleanup.errors = cleanupErrors
  report.cleanup.status = processesExited && runtimeRemoved && report.cleanup.profileRemoved && cleanupErrors.length === 0 ? 'PASS' : 'FAIL'
}

function finalizeReport(report) {
  if (report.cleanup.status !== 'PASS') report.errors.push(`cleanup failed: ${report.cleanup.errors.join('; ') || report.cleanup.status}`)
  if (report.errors.length > 0) report.status = 'FAIL'
  else if (report.pending.some(item => item !== 'real root canary not run in fixture mode')) report.status = 'UNVER'
  else report.status = 'PASS'
  return report
}

export async function runCanary(options) {
  const report = createReport(options)
  const trackedPids = createTrackedPidSet(options.fixture)
  const browsers = []
  const proxies = []
  const servers = []
  const profileDirs = []
  const gidScans = []
  let runtimeDir
  let externalControlOk = false
  let proxyExternalControlOk = false

  try {
    const manifestPath = path.resolve(options.manifest)
    const manifest = await loadManifest(manifestPath, options.fixture)
    report.manifest = manifestPath
    const slot = selectSlot(manifest, options.slot)
    const crossSlot = selectCrossSlot(manifest, slot, options.crossSlot)
    report.slot = { id: slot.id, gid: slot.gid, proxyPort: slot.proxyPort, launcher: slot.launcher }
    if (!crossSlot) report.pending.push('cross-session negative is UNVER because the manifest has no second slot')
    report.crossSession = {
      status: 'UNVER',
      blocked: false,
      fromSlot: slot.id,
      toSlot: crossSlot?.id ?? null,
      proxyPort: crossSlot?.proxyPort ?? null,
    }
    await validateManifest(manifest, [slot, ...(crossSlot ? [crossSlot] : [])], options)
    const helperEnv = sanitizedEnv({ FIREWALL_FIXTURE_MANIFEST: manifestPath })
    await verifyInstaller(manifest, slot, crossSlot, helperEnv, report, { fixture: options.fixture })

    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), RUNTIME_PREFIX))
    report.cleanup.runtimeDir = runtimeDir
    const gidcheckEnv = sanitizedEnv({
      FIREWALL_FIXTURE_MANIFEST: manifestPath,
      FIREWALL_FIXTURE_RUNTIME_DIR: runtimeDir,
    })
    gidScans.push({ manifest, slot, env: gidcheckEnv })
    if (crossSlot) gidScans.push({ manifest, slot: crossSlot, env: gidcheckEnv })
    const certificate = await fs.readFile(path.join(FIXTURE_DIR, 'fixture-cert.pem'))
    const privateKey = await fs.readFile(path.join(FIXTURE_DIR, 'fixture-key.pem'))
    const echo = await startTcpEchoServer()
    servers.push(echo)
    const fixtureHttp = await startHttpFixtureServer()
    servers.push(fixtureHttp)
    const page = await startHttpsPageServer(certificate, privateKey)
    servers.push(page)
    const stun = await startUdpCounter('stun')
    servers.push(stun)
    const quic = await startUdpCounter('quic')
    servers.push(quic)
    const controlStun = await startUdpCounter('stun')
    servers.push(controlStun)
    const controlQuic = await startUdpCounter('quic')
    servers.push(controlQuic)
    report.fixtures = {
      tcpEchoPort: echo.port,
      httpPort: fixtureHttp.port,
      httpsPagePort: page.port,
      stunPort: stun.port,
      quicPort: quic.port,
      controlStunPort: controlStun.port,
      controlQuicPort: controlQuic.port,
    }

    const primaryProxy = await startEgressProxy(slot, page.port)
    proxies.push(primaryProxy)
    const crossProxy = crossSlot ? await startEgressProxy(crossSlot, page.port) : undefined
    if (crossProxy) proxies.push(crossProxy)
    const controlProxy = await startEgressProxy({ proxyPort: 0 }, page.port)
    proxies.push(controlProxy)

    report.hostControl.localTcp = await tcpEcho(echo.port)
    report.hostControl.proxyTcp = await tcpConnect(primaryProxy.port)
    report.hostControl.crossProxyTcp = crossProxy ? await tcpConnect(crossProxy.port) : { skipped: true }
    if (report.hostControl.localTcp.ok !== true) report.errors.push('Host/Node loopback TCP control failed')
    if (report.hostControl.proxyTcp.ok !== true) report.errors.push('Host/Node could not connect to the Session proxy')
    if (crossProxy && report.hostControl.crossProxyTcp.ok !== true) report.errors.push('Host/Node could not connect to the cross-session proxy')
    if (options.fixture) {
      const fixtureExternalUrl = `http://127.0.0.1:${fixtureHttp.port}/external`
      report.hostControl.externalHttps = { ...(await httpGetFixture(fixtureExternalUrl)), fixture: true, url: fixtureExternalUrl }
      report.hostControl.proxyExternalHttps = { ...report.hostControl.externalHttps, fixture: true, proxy: true }
      externalControlOk = report.hostControl.externalHttps.ok === true
      proxyExternalControlOk = report.hostControl.proxyExternalHttps.ok === true
    } else {
      try {
        report.hostControl.externalHttps = await fetchExternal(options.externalUrl)
        externalControlOk = true
      } catch (error) {
        report.hostControl.externalHttps = { ok: false, error: errorText(error), url: options.externalUrl }
        report.pending.push('Host/Node external HTTPS control failed; external checks are UNVER')
      }
      try {
        report.hostControl.proxyExternalHttps = await fetchExternal(options.proxyExternalUrl)
        proxyExternalControlOk = true
      } catch (error) {
        report.hostControl.proxyExternalHttps = { ok: false, error: errorText(error), url: options.proxyExternalUrl }
        report.pending.push('Host/Node proxy-external HTTPS control failed; proxy external positive is UNVER')
      }
    }
    if (!externalControlOk && options.fixture) report.errors.push('fixture external Host/Node control failed')
    if (!proxyExternalControlOk && options.fixture) report.errors.push('fixture proxy-external Host/Node control failed')

    const launchEnv = sanitizedEnv({
      FIREWALL_FIXTURE_EXTERNAL_URL: `http://127.0.0.1:${fixtureHttp.port}/external`,
    })

    let crossHandle
    if (crossSlot && crossProxy) {
      crossHandle = await launchBrowser({
        label: 'cross', slot: crossSlot, chromiumPath: options.chromium, runtimeDir,
        proxy: crossProxy, pageUrl: `${page.origin}/`, externalUrl: options.externalUrl, proxyExternalUrl: options.proxyExternalUrl,
        echoPort: echo.port, stunPort: stun.port, quicPort: quic.port,
        crossProxyPort: primaryProxy.port, fixture: options.fixture, trackedPids, env: launchEnv,
      })
      browsers.push(crossHandle)
      profileDirs.push(crossHandle.profileDir)
      report.crossSession.processGid = await verifyProcessGid(manifest, crossSlot, crossHandle.child.pid, gidcheckEnv, trackedPids)
      assertGidEvidence(crossSlot, report.crossSession.processGid)
      if (options.fixture) await crossHandle.probe()
      assertBrowserRunning({ label: 'cross', child: crossHandle.child, exitInfo: undefined })
    }

    const primaryHandle = await launchBrowser({
      label: 'primary', slot, chromiumPath: options.chromium, runtimeDir,
      proxy: primaryProxy, pageUrl: `${page.origin}/`, externalUrl: options.externalUrl, proxyExternalUrl: options.proxyExternalUrl,
      echoPort: echo.port, stunPort: stun.port, quicPort: quic.port,
      crossProxyPort: crossProxy?.port, fixture: options.fixture, trackedPids, env: launchEnv,
    })
    browsers.push(primaryHandle)
    profileDirs.push(primaryHandle.profileDir)
    report.processGid = await verifyProcessGid(manifest, slot, primaryHandle.child.pid, gidcheckEnv, trackedPids)
    assertGidEvidence(slot, report.processGid)
    const primaryResults = await primaryHandle.probe()
    report.processGid.postProbe = await verifyProcessGid(manifest, slot, primaryHandle.child.pid, gidcheckEnv, trackedPids)
    assertGidEvidence(slot, report.processGid.postProbe)
    if (primaryResults.stun?.ok !== true) report.errors.push('primary STUN probe did not run; zero UDP is not enforcement evidence')
    if (primaryResults.quic?.ok !== true) report.errors.push('primary QUIC probe did not run; zero UDP is not enforcement evidence')
    if (options.fixture) primaryResults.proxyExternal = { ok: primaryResults.proxyHttps?.ok === true, fixture: true }
    evaluatePrimaryResults(report, primaryResults, externalControlOk, proxyExternalControlOk)
    report.crossSession.blocked = primaryResults.crossSession?.ok === false
    report.crossSession.status = crossSlot
      ? (report.crossSession.blocked ? 'PASS' : 'FAIL')
      : 'UNVER'
    if (crossSlot && !report.crossSession.blocked) report.errors.push('Session A reached Session B proxy TCP port')

    await sleep(300)
    report.udp.firewall = { stun: stun.snapshot(), quic: quic.snapshot() }
    if (report.udp.firewall.stun.packets !== 0) report.errors.push('STUN UDP reached the server while the firewall canary was active')
    if (report.udp.firewall.quic.packets !== 0) report.errors.push('QUIC UDP reached the server while the firewall canary was active')

    const controlHandle = await launchBrowser({
      label: 'control', slot: undefined, chromiumPath: options.chromium, runtimeDir,
      proxy: controlProxy, pageUrl: `${page.origin}/`, externalUrl: options.externalUrl, proxyExternalUrl: options.proxyExternalUrl,
      echoPort: echo.port, stunPort: controlStun.port, quicPort: controlQuic.port,
      crossProxyPort: crossProxy?.port, fixture: options.fixture, trackedPids, env: launchEnv,
    })
    browsers.push(controlHandle)
    profileDirs.push(controlHandle.profileDir)
    const controlResults = await controlHandle.probe()
    if (options.fixture) controlResults.proxyExternal = { ok: controlResults.proxyHttps?.ok === true, fixture: true }
    evaluateControlResults(report, controlResults, externalControlOk, {
      crossExpected: Boolean(crossSlot),
      proxyExternalControlOk,
    })
    if (crossSlot && controlResults.crossSession?.ok !== true) report.crossSession.status = 'UNVER'
    await sleep(300)
    report.udp.control = { stun: controlStun.snapshot(), quic: controlQuic.snapshot() }
    if (report.udp.control.stun.bindingRequests <= 0) report.errors.push('no-firewall control produced no STUN Binding Request packets')
    if (report.udp.control.quic.initial <= 0) report.errors.push('no-firewall control produced no QUIC Initial packets')

    report.processGid.final = await verifyProcessGid(manifest, slot, primaryHandle.child.pid, gidcheckEnv, trackedPids)
    assertGidEvidence(slot, report.processGid.final)
    if (crossHandle) {
      report.crossSession.processGid.final = await verifyProcessGid(manifest, crossSlot, crossHandle.child.pid, gidcheckEnv, trackedPids)
      assertGidEvidence(crossSlot, report.crossSession.processGid.final)
    }

    if (options.fixture) {
      report.hostCrash = { status: 'UNVER', reason: 'fixture mode does not run a real Host child' }
    } else {
      for (const browser of browsers) await browser.close().catch(() => {})
      for (const proxy of proxies) await proxy.close().catch(() => {})
      report.hostCrash = await runHostCrashCanary({ manifest, manifestPath, chromiumPath: options.chromium, runtimeDir, trackedPids })
      if (Number.isInteger(report.hostCrash.slot?.gid)) {
        gidScans.push({ manifest, slot: report.hostCrash.slot, env: sanitizedEnv() })
      }
      if (report.hostCrash.status !== 'PASS') report.errors.push('Host-crash canary did not prove complete Chromium-tree termination and an empty slot gid')
    }
  } catch (error) {
    if (error?.canaryBrowser) {
      browsers.push(error.canaryBrowser)
      profileDirs.push(error.canaryBrowser.profileDir)
    }
    if (error instanceof UnavailableError) {
      report.realCanaryPending = true
      report.pending.push(errorText(error))
    } else report.errors.push(error?.stack ?? errorText(error))
  } finally {
    await cleanupResources({ browsers, proxies, servers, runtimeDir, profileDirs, trackedPids, gidScans, report })
  }

  return finalizeReport(report)
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.log(JSON.stringify({ schemaVersion: 1, mode: 'real', status: 'FAIL', errors: [errorText(error)], cleanup: { status: 'UNVER' } }))
    process.exitCode = 1
    return
  }
  if (options.help) {
    console.log('usage: node scripts/firewall-canary.mjs --slot <id> --chromium <path> [--manifest <path>] [--cross-slot <id>] [--external-url <url>] [--proxy-external-url <url>] [--fixture]')
    return
  }
  const report = await runCanary(options)
  console.log(JSON.stringify(report))
  process.exitCode = report.status === 'PASS' ? 0 : report.status === 'FAIL' ? 1 : 2
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main()
}
