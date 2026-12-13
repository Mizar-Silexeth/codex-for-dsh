import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { AgentBrowserHost } from '../src/service.js'
import { discoverChromium } from '../src/chromium.js'
import { budget, createRealChromiumGate } from './helpers/environment.mjs'

const execFileAsync = promisify(execFile)
const fixtureDir = fileURLToPath(new URL('./quic-fixtures/', import.meta.url))
const serverPath = path.join(fixtureDir, 'webtransport_server.py')
const certificatePath = path.join(fixtureDir, 'make_certificate.py')
const lockPath = path.join(fixtureDir, 'requirements-quic.lock.txt')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// FIX-3: the QUIC scenario drives a real Chromium through the Host (helper on
// macOS). See network-proxy.test.mjs for the measured CI starvation. One
// preflight absorbs cold-start; every dependent budget scales from it.
const chromiumGate = createRealChromiumGate({
  name: 'WebTransport QUIC real Chromium',
  AgentBrowserHost,
  discoverChromium,
})

async function waitFor(predicate, timeoutMs = budget(15_000), label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  assert.fail(`${label} did not become true before ${timeoutMs}ms`)
}

async function run(command, args, options = {}) {
  return execFileAsync(command, args, {
    maxBuffer: 4 * 1024 * 1024,
    ...options,
  })
}

function quicEnvError(stage, cause) {
  const error = new Error(`QUIC fixture ${stage} unavailable: ${cause?.stderr ?? cause?.message ?? cause}`)
  error.code = 'QUIC_ENVIRONMENT'
  error.stage = stage
  return error
}

async function ensureQuicPython(t) {
  if (process.env.DSH_QUIC_PYTHON) {
    const python = process.env.DSH_QUIC_PYTHON
    try {
      const { stdout } = await run(python, ['-c', 'import aioquic,sys; print(aioquic.__version__)'])
      assert.equal(stdout.trim(), '1.9.3')
    } catch (error) {
      throw quicEnvError('DSH_QUIC_PYTHON (aioquic 1.9.3)', error)
    }
    return { python, cleanup: async () => {} }
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-quic-test-venv-'))
  const python = path.join(root, 'venv', 'bin', 'python')
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}))
  try {
    await run('python3', ['-m', 'venv', path.join(root, 'venv')])
    await run(python, [
      '-m', 'pip', 'install', '--disable-pip-version-check', '--only-binary=:all:', '-r', lockPath,
    ])
    const { stdout } = await run(python, ['-c', 'import aioquic,sys; print(aioquic.__version__)'])
    assert.equal(stdout.trim(), '1.9.3')
  } catch (error) {
    throw quicEnvError('python3 venv + pinned aioquic wheels (needs python3 and network access to PyPI)', error)
  }
  return { python, cleanup: () => fs.rm(root, { recursive: true, force: true }).catch(() => {}) }
}

async function makeCertificate(root, python) {
  const certificate = path.join(root, 'webtransport-cert.pem')
  const privateKey = path.join(root, 'webtransport-key.pem')
  await run(python, [certificatePath, certificate, privateKey])
  const pem = await fs.readFile(certificate)
  const x509 = new crypto.X509Certificate(pem)
  assert.equal(x509.subject, 'CN=localhost')
  assert.match(x509.subjectAltName, /IP Address:127\.0\.0\.1/u)
  // NOTE: X509Certificate.validToDate (Date getters) landed in Node 22; on
  // Node 20 they are undefined. validTo/validFrom (string) exist since 15.6.
  const validTo = new Date(x509.validTo)
  assert.ok(validTo > new Date(), 'certificate must still be valid')
  assert.ok(validTo - new Date() < 14 * 24 * 60 * 60 * 1000, 'certificate lifetime must stay short')
  const certificateHash = crypto.createHash('sha256').update(x509.raw).digest()
  return { certificate, privateKey, certificateHash }
}

function startWebTransportServer(python, certificate, privateKey) {
  const child = spawn(python, [
    serverPath,
    '--host', '127.0.0.1',
    '--port', '0',
    '--certificate', certificate,
    '--private-key', privateKey,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  const records = []
  let stdout = ''
  let stderr = ''
  let readyRecord
  let readyResolve
  let readyReject
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve
    readyReject = reject
  })
  const readyTimer = setTimeout(() => readyReject(new Error(`WebTransport server readiness timeout; stderr=${stderr}`)), 15_000)
  readyTimer.unref?.()

  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    stdout += chunk
    let newline
    while ((newline = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, newline)
      stdout = stdout.slice(newline + 1)
      if (!line.trim()) continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        stderr += `non-JSON stdout: ${line}\n`
        continue
      }
      records.push(record)
      if (record.type === 'ready') {
        readyRecord = record
        clearTimeout(readyTimer)
        readyResolve(record)
      }
      if (record.type === 'error') {
        clearTimeout(readyTimer)
        readyReject(new Error(record.message))
      }
    }
  })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.on('error', error => {
    clearTimeout(readyTimer)
    readyReject(error)
  })
  child.on('exit', (code, signal) => {
    clearTimeout(readyTimer)
    if (!readyRecord) readyReject(new Error(`WebTransport server exited before ready: code=${code} signal=${signal} stderr=${stderr}`))
  })

  let stopPromise
  const stop = async () => {
    if (stopPromise) return stopPromise
    stopPromise = (async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit')
        child.kill('SIGTERM')
        const [code, signal] = await Promise.race([
          exited,
          sleep(5_000).then(() => { throw new Error(`WebTransport server did not exit; stderr=${stderr}`) }),
        ])
        if (code !== 0) throw new Error(`WebTransport server exited with ${code ?? signal}; stderr=${stderr}`)
      }
      const stats = records.findLast(record => record.type === 'stats')
      assert.ok(stats, `missing WebTransport stats; records=${JSON.stringify(records)} stderr=${stderr}`)
      return stats
    })()
    return stopPromise
  }

  return { child, ready, stop, records, get stderr() { return stderr } }
}

async function listenStun() {
  const socket = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', resolve)
  })
  let packets = 0
  let bindingRequests = 0
  socket.on('message', message => {
    packets += 1
    if (message.length >= 2 && message.readUInt16BE(0) === 0x0001) bindingRequests += 1
  })
  return {
    socket,
    port: socket.address().port,
    snapshot: () => ({ packets, bindingRequests }),
    close: () => new Promise(resolve => socket.close(resolve)),
  }
}

async function startPageServer({ webTransportUrl, certificateHash, stunUrl }) {
  const reports = []
  const pageHits = []
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://page.invalid')
    if (url.pathname === '/report') {
      reports.push(Object.fromEntries(url.searchParams.entries()))
      response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
      response.end('ok')
      return
    }
    pageHits.push(url.pathname)
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><meta charset="utf-8"><title>quic-webtransport-acceptance</title><pre id="result">pending</pre><script>
      const wtUrl = ${JSON.stringify(webTransportUrl)};
      const wtHash = ${JSON.stringify([...certificateHash])};
      const stunUrl = ${JSON.stringify(stunUrl)};
      const report = (probe, result) => {
        const params = new URLSearchParams({ probe, ...result });
        document.getElementById('result').textContent = probe + ':' + (result.state || '');
        return fetch('/report?' + params.toString(), { cache: 'no-store', keepalive: true });
      };
      const withTimeout = (promise, ms, label) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out')), ms)),
      ]);
      (async () => {
        const base = { blocked: String(globalThis.__dshAgentBrowserWebRtcBlocked === true), constructorType: typeof WebTransport };
        let transport;
        try {
          transport = new WebTransport(wtUrl, {
            serverCertificateHashes: [{ algorithm: 'sha-256', value: Uint8Array.from(wtHash) }],
          });
          transport.closed.catch(() => {});
          await withTimeout(transport.ready, 10000, 'WebTransport.ready');
          await report('webtransport', { ...base, state: 'ready' });
          const stream = await withTimeout(transport.createBidirectionalStream(), 5000, 'createBidirectionalStream');
          const writer = stream.writable.getWriter();
          const reader = stream.readable.getReader();
          await writer.write(new TextEncoder().encode('hello-quic'));
          const { value, done } = await withTimeout(reader.read(), 5000, 'stream read');
          if (done) throw new Error('stream closed before echo');
          const echo = new TextDecoder().decode(value);
          await writer.close();
          await report('webtransport', { ...base, state: 'echo', echo });
          transport.close();
        } catch (error) {
          transport?.close();
          await report('webtransport', { ...base, state: 'threw', errorName: error.name, message: error.message });
        }
      })();
      (async () => {
        const base = { blocked: String(globalThis.__dshAgentBrowserWebRtcBlocked === true), constructorType: typeof RTCPeerConnection };
        let pc;
        try {
          pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
          pc.createDataChannel('probe');
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise(resolve => {
            if (pc.iceGatheringState === 'complete') return resolve();
            const timer = setTimeout(resolve, 2000);
            pc.onicegatheringstatechange = () => {
              if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); }
            };
          });
          pc.close();
          await report('stun', { ...base, state: 'constructed' });
        } catch (error) {
          pc?.close();
          await report('stun', { ...base, state: 'threw', errorName: error.name, message: error.message });
        }
      })();
    </script>`)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    server,
    reports,
    pageHits,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function tryStartTcpdump({ webTransportPort, stunPort, pcapPath }) {
  const child = spawn('tcpdump', [
    '-i', 'lo0', '-nn', '-s', '0', '-w', pcapPath,
    `udp port ${webTransportPort} or udp port ${stunPort}`,
  ], { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  const outcome = await Promise.race([
    new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))),
    sleep(1_500).then(() => null),
  ])
  if (outcome) {
    return {
      status: 'UNVER',
      reason: 'tcpdump could not open loopback capture',
      exitCode: outcome.code,
      signal: outcome.signal,
      stderr: stderr.trim(),
      stop: async () => {},
    }
  }
  return {
    status: 'PASS',
    reason: '',
    stderr: stderr.trim(),
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode }
      const exited = once(child, 'exit')
      child.kill('SIGINT')
      const [code, signal] = await exited
      return { code, signal }
    },
  }
}

async function readPcapEvidence(pcapPath) {
  const stat = await fs.stat(pcapPath)
  const { stdout } = await run('tcpdump', ['-nn', '-r', pcapPath])
  const lines = stdout.split('\n').filter(line => /^[0-9]{2}:[0-9]{2}:[0-9]{2}\./u.test(line))
  const bytes = await fs.readFile(pcapPath)
  return {
    status: 'PASS',
    bytes: stat.size,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    packets: lines.length,
    firstLines: lines.slice(0, 5),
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

function firewallInterfacePresent(host) {
  const names = [
    ...Object.keys(host),
    ...Object.getOwnPropertyNames(AgentBrowserHost.prototype),
  ]
  return names.some(name => /firewall/iu.test(name))
}

async function runScenario({ name, python, executablePath, root, certificate, blockWebRtcScripts, forceRed }) {
  const scenarioRoot = path.join(root, name)
  await fs.mkdir(scenarioRoot, { recursive: true })
  const wtServer = startWebTransportServer(python, certificate.certificate, certificate.privateKey)
  const stun = await listenStun()
  const page = await startPageServer({
    webTransportUrl: `https://127.0.0.1:${(await wtServer.ready).port}/`,
    certificateHash: certificate.certificateHash,
    stunUrl: `stun:127.0.0.1:${stun.port}`,
  })
  const pcapPath = path.join(scenarioRoot, 'loopback.pcap')
  const capture = await tryStartTcpdump({ webTransportPort: (await wtServer.ready).port, stunPort: stun.port })
  const agent = { id: `quic-${name}` }
  const host = new AgentBrowserHost({
    agents: new Map([[agent.id, agent]]),
    webServer: { getOrigin: () => 'https://dsh.invalid' },
    connection: {},
    config: {
      executablePath,
      ephemeralProfile: true,
      assetRootDir: path.join(scenarioRoot, 'assets'),
      navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
      allowedPrivateOrigins: [page.origin, `https://127.0.0.1:${(await wtServer.ready).port}`],
      blockWebRtcScripts,
      serviceWorkerPolicy: 'block',
      browserProcessScope: 'session',
      egressProxy: false,
    },
    logger: { warn() {} },
  })
  let chromiumPid
  let sessionStatus
  let browserCommandLine
  let reports
  let serverStats
  let stunStats
  let captureEvidence = { status: capture.status, reason: capture.reason, stderr: capture.stderr }
  try {
    await host.init()
    await host.navigateUser(agent, `${page.origin}/`)
    const expectedWebTransportState = blockWebRtcScripts ? 'threw' : 'echo'
    await waitFor(
      () => page.reports.some(report => report.probe === 'webtransport' && report.state === expectedWebTransportState)
        && page.reports.some(report => report.probe === 'stun'),
      budget(20_000),
      `${name} browser reports`,
    )
    await sleep(250)
    reports = page.reports.map(report => ({ ...report }))
    const session = host.sessions.get(agent.id)
    sessionStatus = structuredClone(session.status)
    browserCommandLine = [...session.browser.browserCommandLine]
    chromiumPid = session.browser.launch?.ready?.chromiumPid
    assert.equal(pidAlive(chromiumPid), true, 'Chromium should be alive before disposal')
  } finally {
    let captureExit
    const cleanup = await Promise.allSettled([
      host.dispose().catch(() => {}),
      wtServer.stop().then(stats => { serverStats = stats }),
      capture.stop().then(result => { captureExit = result }),
      stun.close(),
      page.close(),
    ])
    try {
      if (capture.status === 'PASS') {
        captureEvidence = { ...await readPcapEvidence(pcapPath), exitCode: captureExit.code, signal: captureExit.signal }
      }
    } finally {
      await fs.rm(pcapPath, { force: true }).catch(() => {})
    }
    stunStats = stun.snapshot()
    const failedCleanup = cleanup.find(result => result.status === 'rejected')
    if (failedCleanup) throw failedCleanup.reason
  }

  assert.equal(pidAlive(chromiumPid), false, 'Chromium process should be gone after Host disposal')
  assert.equal(wtServer.child.exitCode, 0, 'WebTransport server should exit naturally')
  const webtransport = reports.findLast(report => report.probe === 'webtransport')
  const stunReport = reports.find(report => report.probe === 'stun')
  assert.ok(webtransport)
  assert.ok(stunReport)

  if (blockWebRtcScripts) {
    assert.equal(webtransport.state, 'threw')
    assert.equal(webtransport.errorName, 'NotAllowedError')
    assert.match(webtransport.message, /disabled by Agent Browser script policy/u)
    assert.equal(webtransport.blocked, 'true')
    assert.equal(stunReport.state, 'threw')
    assert.equal(stunReport.errorName, 'NotAllowedError')
    assert.equal(stunReport.blocked, 'true')
    assert.equal(serverStats.udpDatagrams, 0)
    assert.equal(serverStats.webtransportSessions, 0)
    assert.equal(stunStats.packets, 0)
  } else {
    assert.equal(webtransport.blocked, 'false')
    assert.equal(webtransport.state, 'echo', JSON.stringify({ webtransport, serverStats, serverStderr: wtServer.stderr, stunReport, capture: captureEvidence }))
    assert.equal(webtransport.echo, 'hello-quic')
    assert.equal(stunReport.state, 'constructed')
    assert.equal(stunReport.blocked, 'false')
    assert.ok(serverStats.udpDatagrams > 0)
    assert.ok(serverStats.quicInitial > 0)
    assert.ok(serverStats.quicHandshake > 0)
    assert.ok(serverStats.quicApplication > 0)
    assert.equal(serverStats.webtransportSessions, 1)
    assert.ok(serverStats.webtransportStreamEchoes >= 1)
    assert.ok(stunStats.packets > 0)
    assert.ok(stunStats.bindingRequests > 0)
  }

  assert.equal(sessionStatus.capabilities.webrtcPolicy, blockWebRtcScripts ? 'script-blocked' : 'UNVER')
  assert.equal(browserCommandLine.includes('--disable-quic'), false)
  assert.equal(browserCommandLine.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')), false)
  assert.equal(browserCommandLine.some(arg => arg === '--remote-debugging-port' || arg.startsWith('--remote-debugging-port=')), false)

  return {
    name,
    expected: blockWebRtcScripts ? 'blocked' : 'echo',
    forceRed,
    reports,
    server: serverStats,
    stun: stunStats,
    capture: captureEvidence,
    status: sessionStatus.capabilities,
    browserCommandLine: browserCommandLine.filter(arg => /quic|webrtc|proxy|sandbox|remote-debugging/u.test(arg)),
    chromiumPid,
    chromiumExited: !pidAlive(chromiumPid),
    serverExited: wtServer.child.exitCode === 0,
  }
}

test('real HTTP/3 WebTransport echo and UDP evidence across Agent Browser guard controls', { timeout: 300_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-webtransport-quic-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }).catch(() => {}))
  let quic
  try {
    quic = await ensureQuicPython(t)
  } catch (error) {
    if (error.code === 'QUIC_ENVIRONMENT') {
      t.diagnostic(`SKIP WebTransport QUIC E2E: ${error.message}`)
      t.skip(error.message)
      return
    }
    throw error
  }
  const python = quic.python
  if (!(await chromiumGate.check(t))) return
  const certificate = await makeCertificate(root, python)
  const executablePath = await discoverChromium()
  const forceRed = process.env.DSH_WEBTRANSPORT_FORCE_RED === '1'

  const guarded = await runScenario({
    name: 'guarded', python, executablePath, root, certificate,
    blockWebRtcScripts: forceRed ? false : true, forceRed,
  })
  const control = await runScenario({
    name: 'control', python, executablePath, root, certificate,
    blockWebRtcScripts: false, forceRed: false,
  })

  const firewallPresent = firewallInterfacePresent(new AgentBrowserHost({
    agents: new Map(), webServer: { getOrigin: () => 'https://dsh.invalid' }, connection: {}, config: {},
  }))
  const evidence = {
    test: 'real HTTP/3 WebTransport echo and UDP evidence',
    result: 'PASS',
    f2p: {
      claim: 'guard enabled blocks WebTransport before any UDP leaves Chromium',
      pass: guarded.server.udpDatagrams === 0 && guarded.reports.find(report => report.probe === 'webtransport')?.errorName === 'NotAllowedError',
    },
    p2p: {
      claim: 'unguarded page still performs real WebTransport ready + bidirectional echo and STUN UDP',
      pass: control.server.webtransportSessions === 1 && control.server.webtransportStreamEchoes >= 1 && control.stun.packets > 0,
    },
    reverseControl: {
      claim: 'the same page with guard disabled is the positive network control',
      pass: control.reports.findLast(report => report.probe === 'webtransport')?.state === 'echo' && control.server.udpDatagrams > 0,
    },
    firewall: firewallPresent
      ? { status: 'UNVER', reason: 'firewallEnforced policy hook exists, but no browser/process firewall implementation is available to enable' }
      : { status: 'UNVER', reason: 'no process-level firewall interface exists in Host source' },
    guarded,
    control,
    cleanup: {
      guardedChromiumExited: guarded.chromiumExited,
      controlChromiumExited: control.chromiumExited,
      guardedServerExited: guarded.serverExited,
      controlServerExited: control.serverExited,
    },
  }
  assert.equal(evidence.f2p.pass, true)
  assert.equal(evidence.p2p.pass, true)
  assert.equal(evidence.reverseControl.pass, true)
  assert.deepEqual(evidence.cleanup, {
    guardedChromiumExited: true,
    controlChromiumExited: true,
    guardedServerExited: true,
    controlServerExited: true,
  })
  console.log(`QUIC_EVIDENCE ${JSON.stringify(evidence)}`)
})
