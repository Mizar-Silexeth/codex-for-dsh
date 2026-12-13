import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { EgressProxy } from '../src/network-proxy.js'
import { AgentBrowserHost } from '../src/service.js'
import { discoverChromium } from '../src/chromium.js'
import { budget, createRealChromiumGate } from './helpers/environment.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// FIX-3: the three `real Chromium` tests below drive a real browser through
// the Host service; on contended CI runners cold LaunchServices registration
// plus first-CDP latency exceeds author-machine budgets (run 48992440469).
// One measured preflight scales every dependent timeout; a machine without a
// usable browser skips with a printed reason instead of failing.
const chromiumGate = createRealChromiumGate({
  name: 'network-proxy real Chromium',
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

async function waitFor(predicate, timeoutMs = budget(5_000)) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(10)
  }
  assert.fail('condition did not become true before the deadline')
}

async function listen(server, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  const address = server.address()
  return `${host === '::1' ? '[::1]' : host}:${address.port}`
}

async function closeServer(server) {
  if (!server.listening) return
  server.closeAllConnections?.()
  await new Promise(resolve => server.close(resolve))
}

async function listenUdp() {
  const socket = dgram.createSocket('udp4')
  await new Promise((resolve, reject) => {
    socket.once('error', reject)
    socket.bind(0, '127.0.0.1', resolve)
  })
  return socket
}

async function startProxy(t, options = {}) {
  const proxy = new EgressProxy(options)
  await proxy.start()
  t.after(() => proxy.close())
  return proxy
}

async function unusedPort() {
  const server = net.createServer()
  await listen(server)
  const { port } = server.address()
  await closeServer(server)
  return port
}

function exchange(port, request, timeoutMs = 3_000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const chunks = []
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (error) reject(error)
      else resolve(value)
    }
    socket.setTimeout(timeoutMs, () => finish(new Error('proxy exchange timed out')))
    socket.on('connect', () => socket.write(request))
    socket.on('data', chunk => chunks.push(chunk))
    socket.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    socket.on('error', error => finish(error))
    socket.on('close', () => finish(null, Buffer.concat(chunks).toString('utf8')))
  })
}

function httpRequest(url, extraHeaders = '') {
  return `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n${extraHeaders}\r\n`
}

function websocketUpgradeServer(onUpgrade) {
  const sockets = new Set()
  const server = http.createServer()
  server.on('upgrade', (request, socket) => {
    onUpgrade()
    const key = request.headers['sec-websocket-key']
    const accept = crypto.createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return { server, sockets }
}

function closeWebSocketServer(server) {
  for (const socket of server.sockets) socket.destroy()
  server.sockets.clear()
  return closeServer(server.server)
}

test('EgressProxy binds the explicit port and reports the actual listening port', async t => {
  const port = await unusedPort()
  const proxy = await startProxy(t, { port })

  assert.equal(proxy.port, port)
  assert.equal(proxy.proxyServer, `127.0.0.1:${port}`)
  const socket = net.createConnection({ host: '127.0.0.1', port })
  socket.on('error', () => {})
  await once(socket, 'connect')
  socket.destroy()
})

test('EgressProxy rejects an occupied explicit port without falling back to a random port', async t => {
  const blocker = net.createServer()
  await listen(blocker)
  t.after(() => closeServer(blocker))
  const port = blocker.address().port
  const proxy = new EgressProxy({ port, logger: { warn() {} } })
  t.after(() => proxy.close())

  await assert.rejects(proxy.start(), error => error?.code === 'EADDRINUSE')
  assert.equal(proxy.listening, false)
  assert.equal(proxy.port, undefined)
  assert.equal(proxy.proxyServer, undefined)
})

test('EgressProxy keeps ephemeral-port behavior when port is omitted', async t => {
  const first = await startProxy(t)
  const second = await startProxy(t)

  assert.ok(Number.isInteger(first.port) && first.port >= 1 && first.port <= 65_535)
  assert.ok(Number.isInteger(second.port) && second.port >= 1 && second.port <= 65_535)
  assert.notEqual(first.port, second.port)
})

test('EgressProxy rejects HTTP absolute-form private targets before the upstream sees a connection', async t => {
  let hits = 0
  const server = http.createServer((_request, response) => {
    hits += 1
    response.end('private')
  })
  const authority = await listen(server)
  t.after(() => closeServer(server))
  const proxy = await startProxy(t)

  const raw = await exchange(proxy.port, httpRequest(`http://${authority}/secret`))
  assert.match(raw, /^HTTP\/1\.1 403 /u)
  assert.equal(hits, 0)
  assert.ok(proxy.rejectionCount >= 1)
})

test('EgressProxy rejects CONNECT to private targets before the upstream sees a connection', async t => {
  let hits = 0
  const server = http.createServer((_request, response) => {
    hits += 1
    response.end('private')
  })
  const authority = await listen(server)
  t.after(() => closeServer(server))
  const proxy = await startProxy(t)

  const raw = await exchange(proxy.port, `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
  assert.match(raw, /^HTTP\/1\.1 403 /u)
  assert.equal(hits, 0)
  assert.ok(proxy.rejectionCount >= 1)
})

test('EgressProxy allows only an exact allowedPrivateOrigins origin', async t => {
  const allowedServer = http.createServer((_request, response) => response.end('allowed'))
  const otherServer = http.createServer((_request, response) => response.end('other'))
  const allowedAuthority = await listen(allowedServer)
  const otherAuthority = await listen(otherServer)
  t.after(async () => {
    await closeServer(allowedServer)
    await closeServer(otherServer)
  })
  const allowedOrigin = `http://${allowedAuthority}`
  const proxy = await startProxy(t, { allowedPrivateOrigins: [allowedOrigin] })

  const allowed = await exchange(proxy.port, httpRequest(`${allowedOrigin}/ok`))
  assert.match(allowed, /^HTTP\/1\.1 200 /u)
  assert.match(allowed, /allowed$/u)

  const other = await exchange(proxy.port, httpRequest(`http://${otherAuthority}/ok`))
  assert.match(other, /^HTTP\/1\.1 403 /u)
})

test('EgressProxy rejects a DNS rebinding answer when any resolved address is private', async t => {
  let lookups = 0
  const proxy = await startProxy(t, {
    dnsLookup: async (hostname, options) => {
      lookups += 1
      assert.equal(hostname, 'rebind.test')
      assert.equal(options.all, true)
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ]
    },
  })

  const raw = await exchange(proxy.port, httpRequest('http://rebind.test/private'))
  assert.match(raw, /^HTTP\/1\.1 403 /u)
  assert.equal(lookups, 1)
  assert.ok(proxy.rejectionCount >= 1)
})

test('EgressProxy pins the upstream connection to the verified DNS address', async t => {
  const server = http.createServer((_request, response) => response.end('pinned'))
  const authority = await listen(server)
  t.after(() => closeServer(server))
  const port = Number(new URL(`http://${authority}`).port)
  let lookups = 0
  const proxy = await startProxy(t, {
    allowedPrivateOrigins: [`http://pinned.test:${port}`],
    dnsLookup: async (hostname, options) => {
      lookups += 1
      assert.equal(hostname, 'pinned.test')
      assert.equal(options.all, true)
      return [{ address: '127.0.0.1', family: 4 }]
    },
  })

  const raw = await exchange(proxy.port, httpRequest(`http://pinned.test:${port}/ok`))
  assert.match(raw, /^HTTP\/1\.1 200 /u)
  assert.match(raw, /pinned$/u)
  assert.equal(lookups, 1)
})

test('EgressProxy close is idempotent and destroys tracked sockets', async t => {
  const proxy = await startProxy(t, { idleTimeoutMs: 5_000 })
  const socket = net.createConnection({ host: '127.0.0.1', port: proxy.port })
  socket.on('error', () => {})
  await once(socket, 'connect')
  await waitFor(() => proxy.stats.activeConnections === 1)

  await Promise.all([proxy.close(), proxy.close()])
  await waitFor(() => socket.destroyed)
  assert.equal(proxy.server.listening, false)
  assert.equal(proxy.stats.activeConnections, 0)
  assert.equal(proxy.failed, false)
})

test('EgressProxy handles server errors without an unhandled error and fails closed', async t => {
  const proxy = await startProxy(t, { logger: { warn() {} } })
  assert.doesNotThrow(() => proxy.server.emit('error', new Error('synthetic server error')))
  await waitFor(() => !proxy.listening)
  assert.ok(proxy.errorCount >= 1)
  assert.equal(proxy.failed, true)
})

test('EgressProxy closes idle connections and counts the timeout', async t => {
  const proxy = await startProxy(t, { idleTimeoutMs: 50 })
  const socket = net.createConnection({ host: '127.0.0.1', port: proxy.port })
  socket.on('error', () => {})
  await once(socket, 'connect')
  const closed = once(socket, 'close')
  await Promise.race([
    closed,
    sleep(1_000).then(() => assert.fail('idle connection was not closed')),
  ])
  assert.ok(proxy.stats.timeouts >= 1)
})

test('EgressProxy enforces maxConnections before reading another request', async t => {
  const proxy = await startProxy(t, { maxConnections: 1, idleTimeoutMs: 2_000 })
  const first = net.createConnection({ host: '127.0.0.1', port: proxy.port })
  first.on('error', () => {})
  await once(first, 'connect')
  await waitFor(() => proxy.stats.activeConnections === 1)

  const raw = await exchange(proxy.port, httpRequest('http://example.com/'))
  assert.match(raw, /^HTTP\/1\.1 503 /u)
  assert.ok(proxy.rejectionCount >= 1)
  first.destroy()
})

test('EgressProxy destroys the upstream tunnel when the client closes', async t => {
  const upstreamSockets = new Set()
  const server = net.createServer(socket => {
    upstreamSockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => upstreamSockets.delete(socket))
  })
  const authority = await listen(server)
  t.after(async () => {
    for (const socket of upstreamSockets) socket.destroy()
    await closeServer(server)
  })
  const proxy = await startProxy(t, { allowedPrivateOrigins: [`http://${authority}`] })
  const client = net.createConnection({ host: '127.0.0.1', port: proxy.port })
  client.on('error', () => {})
  await once(client, 'connect')
  const response = new Promise((resolve, reject) => {
    let data = ''
    const onData = chunk => {
      data += chunk.toString('latin1')
      if (data.includes('\r\n\r\n')) {
        client.off('data', onData)
        resolve(data)
      }
    }
    client.on('data', onData)
    client.once('error', reject)
  })
  client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`)
  assert.match(await response, /^HTTP\/1\.1 200 Connection Established/u)
  await waitFor(() => upstreamSockets.size === 1)
  const upstream = [...upstreamSockets][0]
  const closed = once(upstream, 'close')
  client.destroy()
  await Promise.race([
    closed,
    sleep(1_000).then(() => assert.fail('upstream tunnel remained open after client close')),
  ])
  assert.equal(upstream.destroyed, true)
})

test('EgressProxy blocks the DSH origin before DNS and rejects credentials/non-HTTP targets', async t => {
  let lookups = 0
  const proxy = await startProxy(t, {
    blockedOrigins: ['https://dsh.local'],
    dnsLookup: async () => {
      lookups += 1
      return [{ address: '93.184.216.34', family: 4 }]
    },
  })

  assert.match(await exchange(proxy.port, httpRequest('https://dsh.local/')), /^HTTP\/1\.1 403 /u)
  assert.match(await exchange(proxy.port, httpRequest('http://user:pass@example.com/')), /^HTTP\/1\.1 403 /u)
  assert.match(await exchange(proxy.port, 'GET ftp://example.com/file HTTP/1.1\r\nHost: example.com\r\n\r\n'), /^HTTP\/1\.1 400 /u)
  assert.equal(lookups, 0)
})

test('EgressProxy blocks metadata hostnames even when private-network filtering is disabled', async t => {
  let lookups = 0
  const proxy = await startProxy(t, {
    blockPrivateNetwork: false,
    dnsLookup: async () => {
      lookups += 1
      return [{ address: '93.184.216.34', family: 4 }]
    },
  })
  assert.match(await exchange(proxy.port, httpRequest('http://metadata.google.internal/latest/meta-data')), /^HTTP\/1\.1 403 /u)
  assert.equal(lookups, 0)
})

realTest('real Chromium enforces private WebSocket egress through the per-Session proxy and the no-proxy control connects', { timeout: 90_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-network-proxy-real-'))
  const reports = []
  const pageHits = []
  const pageServer = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://page.invalid')
    if (url.pathname === '/report') {
      reports.push(url.searchParams.get('state'))
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
      return
    }
    pageHits.push(url.pathname)
    const wsOrigin = url.searchParams.get('ws')
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><meta charset="utf-8"><title>${url.pathname}</title><pre id="result">pending</pre><script>
      const ws = new WebSocket(${JSON.stringify(`${wsOrigin}/socket`)});
      ws.onopen = () => { document.getElementById('result').textContent = 'open'; fetch('/report?state=open'); };
      ws.onerror = () => { document.getElementById('result').textContent = 'error'; fetch('/report?state=error'); };
      ws.onclose = () => fetch('/report?state=close');
    </script>`)
  })
  let blockedProxyConnections = 0
  let blockedControlConnections = 0
  let allowedConnections = 0
  const blockedProxyWs = websocketUpgradeServer(() => { blockedProxyConnections += 1 })
  const blockedControlWs = websocketUpgradeServer(() => { blockedControlConnections += 1 })
  const allowedWs = websocketUpgradeServer(() => { allowedConnections += 1 })
  const pageAuthority = await listen(pageServer)
  const blockedProxyAuthority = await listen(blockedProxyWs.server)
  const blockedControlAuthority = await listen(blockedControlWs.server)
  const allowedAuthority = await listen(allowedWs.server)
  const pageOrigin = `http://${pageAuthority}`
  const blockedProxyOrigin = `ws://${blockedProxyAuthority}`
  const blockedControlOrigin = `ws://${blockedControlAuthority}`
  const allowedOrigin = `ws://${allowedAuthority}`
  const executablePath = await discoverChromium()
  let proxyHost
  let controlHost

  t.after(async () => {
    await proxyHost?.dispose().catch(() => {})
    await controlHost?.dispose().catch(() => {})
    await closeWebSocketServer(blockedProxyWs)
    await closeWebSocketServer(blockedControlWs)
    await closeWebSocketServer(allowedWs)
    await closeServer(pageServer)
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })

  const makeHost = async sessionId => {
    const agent = { id: sessionId }
    const host = new AgentBrowserHost({
      agents: new Map([[agent.id, agent]]),
      webServer: { getOrigin: () => 'https://dsh.invalid' },
      connection: {},
      config: {
        executablePath,
        ephemeralProfile: true,
        assetRootDir: path.join(root, `${sessionId}-assets`),
        navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
        width: 800,
        height: 600,
        allowedPrivateOrigins: [pageOrigin, `http://${allowedAuthority}`],
      },
      logger: { warn() {} },
    })
    await host.init()
    return { host, agent }
  }

  const proxyFixture = await makeHost('network-proxy-real')
  proxyHost = proxyFixture.host
  await proxyHost.navigateUser(proxyFixture.agent, `${pageOrigin}/blocked-proxy?ws=${encodeURIComponent(blockedProxyOrigin)}`)
  await waitFor(() => reports.includes('error') || reports.includes('close'))
  assert.equal(blockedProxyConnections, 0)
  assert.ok(proxyHost.sessions.get(proxyFixture.agent.id).browser.egressProxy.rejectionCount >= 1)

  const proxySession = proxyHost.sessions.get(proxyFixture.agent.id)
  assert.equal(proxySession.status.capabilities.websocketPolicy, 'proxy-enforced')
  assert.equal(proxySession.status.capabilities.webrtcPolicy, 'script-blocked')
  const args = proxySession.browser.browserCommandLine
  assert.ok(args.includes(`--proxy-server=${proxySession.browser.egressProxy.proxyServer}`))
  assert.ok(args.includes('--proxy-bypass-list=<-loopback>'))
  assert.ok(args.includes('--disable-quic'))
  assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.equal(args.some(arg => arg === '--no-sandbox' || arg.startsWith('--no-sandbox=')), false)
  assert.equal(args.some(arg => arg === '--remote-debugging-port' || arg.startsWith('--remote-debugging-port=')), false)

  reports.length = 0
  await proxyHost.navigateUser(proxyFixture.agent, `${pageOrigin}/allowed?ws=${encodeURIComponent(allowedOrigin)}`)
  await waitFor(() => reports.includes('open'))
  assert.equal(allowedConnections, 1)

  const controlFixture = await makeHost('network-proxy-control')
  controlHost = controlFixture.host
  controlHost.config.egressProxy = false
  reports.length = 0
  await controlHost.navigateUser(controlFixture.agent, `${pageOrigin}/blocked-control?ws=${encodeURIComponent(blockedControlOrigin)}`)
  await waitFor(() => reports.includes('open'))
  assert.equal(blockedControlConnections, 1)
  assert.equal(controlHost.sessions.get(controlFixture.agent.id).status.capabilities.websocketPolicy, 'UNVER')
  assert.ok(pageHits.includes('/blocked-proxy'))
  assert.ok(pageHits.includes('/allowed'))
  assert.ok(pageHits.includes('/blocked-control'))

  const failedSession = proxyHost.sessions.get(proxyFixture.agent.id)
  const failedBrowser = failedSession.browser
  const failedProxy = failedBrowser.egressProxy
  const crashed = once(proxyHost, 'crash')
  failedProxy.server.emit('error', new Error('synthetic real proxy server failure'))
  const [crashError] = await crashed
  assert.equal(crashError.code, 'BROWSER_CRASHED')
  await waitFor(() => !proxyHost.sessions.has(proxyFixture.agent.id))
  assert.equal(failedProxy.failed, true)
  assert.equal(proxyHost.sessionBrowsers.has(proxyFixture.agent.id), false)
  assert.equal(proxyHost.browser, undefined)
  const failedStatus = await proxyHost.status(proxyFixture.agent)
  assert.equal(failedStatus.targetId, null)
  assert.equal(failedStatus.ready, false)
  assert.equal(failedStatus.capabilities.websocketPolicy, 'UNVER')
})

realTest('real Chromium WebRTC script guard blocks page/worker STUN and the disabled control emits packets', { timeout: 90_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-webrtc-guard-real-'))
  const stunServer = await listenUdp()
  const stunPort = stunServer.address().port
  let stunPackets = 0
  stunServer.on('message', () => { stunPackets += 1 })
  const reports = []
  const pageServer = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://page.invalid')
    if (url.pathname === '/report') {
      reports.push({ state: url.searchParams.get('state'), blocked: url.searchParams.get('blocked') === '1' })
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
      return
    }
    if (url.pathname === '/worker.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      response.end(`const stunUrl = ${JSON.stringify(`stun:127.0.0.1:${stunPort}`)};
        let reported = false;
        const finish = state => { if (!reported) { reported = true; postMessage(state); } };
        try {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
          pc.createDataChannel('probe');
          pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { pc.close(); finish('worker-constructed'); } };
          pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => finish('worker-threw'));
          setTimeout(() => { pc.close(); finish('worker-constructed'); }, 1200);
        } catch {
          finish('worker-threw');
        }`)
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><meta charset="utf-8"><title>webrtc-guard</title><pre id="result">pending</pre><script>
      const stunUrl = ${JSON.stringify(`stun:127.0.0.1:${stunPort}`)};
      const report = state => fetch('/report?state=' + state + '&blocked=' + (globalThis.__dshAgentBrowserWebRtcBlocked === true));
      const worker = new Worker('/worker.js');
      worker.onmessage = event => report(event.data);
      (async () => {
        let state = 'main-constructed';
        try {
          const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
          pc.createDataChannel('probe');
          await pc.setLocalDescription(await pc.createOffer());
          await new Promise(resolve => {
            if (pc.iceGatheringState === 'complete') return resolve();
            const timer = setTimeout(resolve, 1200);
            pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(timer); resolve(); } };
          });
          pc.close();
        } catch {
          state = 'main-threw';
        }
        document.getElementById('result').textContent = state;
        report(state);
      })();
    </script>`)
  })
  const pageAuthority = await listen(pageServer)
  const pageOrigin = `http://${pageAuthority}`
  const executablePath = await discoverChromium()
  let guardedHost
  let controlHost

  t.after(async () => {
    await guardedHost?.dispose().catch(() => {})
    await controlHost?.dispose().catch(() => {})
    await closeServer(pageServer)
    await new Promise(resolve => stunServer.close(resolve))
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })

  const makeHost = async (sessionId, blockWebRtcScripts) => {
    const agent = { id: sessionId }
    const host = new AgentBrowserHost({
      agents: new Map([[agent.id, agent]]),
      webServer: { getOrigin: () => 'https://dsh.invalid' },
      connection: {},
      config: {
        executablePath,
        ephemeralProfile: true,
        assetRootDir: path.join(root, `${sessionId}-assets`),
        navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
        allowedPrivateOrigins: [pageOrigin],
        ...(blockWebRtcScripts === undefined ? {} : { blockWebRtcScripts }),
      },
      logger: { warn() {} },
    })
    await host.init()
    return { host, agent }
  }

  const guarded = await makeHost('webrtc-guard-real', undefined)
  guardedHost = guarded.host
  await guardedHost.navigateUser(guarded.agent, `${pageOrigin}/`)
  await waitFor(() => reports.some(report => report.state === 'main-threw'))
  await waitFor(() => reports.some(report => report.state === 'worker-threw'))
  const guardedStunPackets = stunPackets
  assert.equal(guardedStunPackets, 0)
  const guardedSession = guardedHost.sessions.get(guarded.agent.id)
  assert.equal(guardedSession.webrtcGuardActive, true)
  assert.equal(guardedSession.status.capabilities.webrtcPolicy, 'script-blocked')

  reports.length = 0
  stunPackets = 0
  const control = await makeHost('webrtc-guard-control', false)
  controlHost = control.host
  await controlHost.navigateUser(control.agent, `${pageOrigin}/`)
  await waitFor(() => reports.some(report => report.state === 'main-constructed'))
  await waitFor(() => reports.some(report => report.state?.startsWith('worker-')))
  await sleep(200)
  assert.ok(stunPackets > 0)
  const controlSession = controlHost.sessions.get(control.agent.id)
  assert.equal(controlSession.webrtcGuardActive, false)
  assert.equal(controlSession.status.capabilities.webrtcPolicy, 'UNVER')
  if (process.env.DSH_WEBRTC_TEST_EVIDENCE) {
    console.log(JSON.stringify({ guardedStunPackets, controlStunPackets: stunPackets }))
  }
})

realTest('real Chromium applies ServiceWorker firewall policy alongside page and worker guards', { timeout: 120_000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-browser-webrtc-targets-real-'))
  const sharedStunServer = await listenUdp()
  const serviceStunServer = await listenUdp()
  const sharedStunPort = sharedStunServer.address().port
  const serviceStunPort = serviceStunServer.address().port
  let sharedStunPackets = 0
  let serviceStunPackets = 0
  sharedStunServer.on('message', () => { sharedStunPackets += 1 })
  serviceStunServer.on('message', () => { serviceStunPackets += 1 })
  let webTransportConnections = 0
  const webTransportServer = net.createServer(socket => {
    webTransportConnections += 1
    socket.destroy()
  })
  const webTransportAuthority = await listen(webTransportServer)
  const webTransportPort = Number(new URL(`http://${webTransportAuthority}`).port)
  const reports = []
  const pageServer = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://page.invalid')
    if (url.pathname === '/report') {
      reports.push({
        target: url.searchParams.get('target'),
        state: url.searchParams.get('state'),
        blocked: url.searchParams.get('blocked') === 'true',
        constructorType: url.searchParams.get('constructorType') ?? '',
        errorName: url.searchParams.get('errorName') ?? '',
        message: url.searchParams.get('message') ?? '',
      })
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
      return
    }
    if (url.pathname === '/shared-worker.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      response.end(`let port;
        const stunUrl = ${JSON.stringify(`stun:127.0.0.1:${sharedStunPort}`)};
        const probe = async () => {
          const result = { state: 'shared-threw', blocked: self.__dshAgentBrowserWebRtcBlocked === true, constructorType: typeof RTCPeerConnection };
          try {
            const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
            result.state = 'shared-constructed';
            pc.createDataChannel('probe');
            pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { pc.close(); port.postMessage(result); } };
            pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(error => { result.state = 'shared-threw'; result.errorName = error.name; result.message = error.message; port.postMessage(result); });
            setTimeout(() => { pc.close(); port.postMessage(result); }, 1200);
          } catch (error) {
            result.errorName = error.name;
            result.message = error.message;
            port.postMessage(result);
          }
        };
        self.onconnect = event => { port = event.ports[0]; probe(); };`)
      return
    }
    if (url.pathname === '/service-worker.js') {
      response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      response.end(`const stunUrl = ${JSON.stringify(`stun:127.0.0.1:${serviceStunPort}`)};
        fetch('/report?target=service-worker-executed&state=executed&blocked=' + (self.__dshAgentBrowserWebRtcBlocked === true));
        self.addEventListener('install', () => self.skipWaiting());
        self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
        self.addEventListener('message', event => {
          event.waitUntil((async () => {
            const result = { state: 'service-threw', blocked: self.__dshAgentBrowserWebRtcBlocked === true, constructorType: typeof RTCPeerConnection };
            try {
              const pc = new RTCPeerConnection({ iceServers: [{ urls: stunUrl }] });
              result.state = 'service-constructed';
              pc.createDataChannel('probe');
              pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') { pc.close(); event.source?.postMessage(result); } };
              pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(error => { result.state = 'service-threw'; result.errorName = error.name; result.message = error.message; event.source?.postMessage(result); });
              setTimeout(() => { pc.close(); event.source?.postMessage(result); }, 1200);
            } catch (error) {
              result.errorName = error.name;
              result.message = error.message;
              event.source?.postMessage(result);
            }
          })());
        });`)
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    response.end(`<!doctype html><meta charset="utf-8"><title>webrtc-targets</title><pre id="result">pending</pre><script>
      const report = (target, result) => {
        const params = new URLSearchParams({
          target,
          state: result.state,
          blocked: String(result.blocked === true),
          constructorType: result.constructorType ?? '',
          errorName: result.errorName ?? '',
          message: result.message ?? '',
        });
        fetch('/report?' + params.toString());
      };
      try {
        const shared = new SharedWorker('/shared-worker.js');
        report('shared', { state: 'shared-created', blocked: self.__dshAgentBrowserWebRtcBlocked === true, constructorType: typeof SharedWorker });
        shared.onerror = error => report('shared', { state: 'shared-error', blocked: self.__dshAgentBrowserWebRtcBlocked === true, errorName: 'ErrorEvent', message: error.message });
        shared.port.onmessage = event => report('shared', event.data);
        shared.port.start();
      } catch (error) {
        report('shared', { state: 'shared-init-threw', blocked: self.__dshAgentBrowserWebRtcBlocked === true, errorName: error.name, message: error.message });
      }
      (async () => {
        try {
          const registration = await Promise.race([
            navigator.serviceWorker.register('/service-worker.js'),
            new Promise(resolve => setTimeout(() => resolve(null), 10000)),
          ]);
          if (!registration) return report('service', { state: 'service-timeout', blocked: self.__dshAgentBrowserWebRtcBlocked === true });
          const ready = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise(resolve => setTimeout(() => resolve(null), 10000)),
          ]);
          if (!ready) return report('service', { state: 'service-timeout', blocked: self.__dshAgentBrowserWebRtcBlocked === true });
          const worker = registration.active ?? navigator.serviceWorker.controller;
          if (!worker) return report('service', { state: 'service-no-worker', blocked: self.__dshAgentBrowserWebRtcBlocked === true });
          const channel = new MessageChannel();
          const result = await new Promise(resolve => {
            const timer = setTimeout(() => resolve({ state: 'service-timeout', blocked: self.__dshAgentBrowserWebRtcBlocked === true }), 10000);
            channel.port1.onmessage = event => { clearTimeout(timer); resolve(event.data); };
            worker.postMessage({ type: 'probe' }, [channel.port2]);
          });
          report('service', result);
        } catch (error) {
          report('service', { state: 'service-init-threw', blocked: self.__dshAgentBrowserWebRtcBlocked === true, errorName: error.name, message: error.message });
        }
      })();
      try {
        new WebTransport(${JSON.stringify(`https://127.0.0.1:${webTransportPort}/`)});
        report('webtransport', { state: 'webtransport-constructed', blocked: self.__dshAgentBrowserWebRtcBlocked === true, constructorType: typeof WebTransport });
      } catch (error) {
        report('webtransport', { state: 'webtransport-threw', blocked: self.__dshAgentBrowserWebRtcBlocked === true, constructorType: typeof WebTransport, errorName: error.name, message: error.message });
      }
    </script>`)
  })
  const pageAuthority = await listen(pageServer)
  const pageOrigin = `http://${pageAuthority}`
  const executablePath = await discoverChromium()
  let guardedHost
  let blockedHost
  let controlHost

  t.after(async () => {
    await guardedHost?.dispose().catch(() => {})
    await blockedHost?.dispose().catch(() => {})
    await controlHost?.dispose().catch(() => {})
    await closeServer(pageServer)
    await new Promise(resolve => webTransportServer.close(resolve))
    await Promise.all([
      new Promise(resolve => sharedStunServer.close(resolve)),
      new Promise(resolve => serviceStunServer.close(resolve)),
    ])
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  })

  const makeHost = async (sessionId, blockWebRtcScripts, serviceWorkerPolicy = 'auto', firewallActive = false) => {
    const agent = { id: sessionId }
    const host = new AgentBrowserHost({
      agents: new Map([[agent.id, agent]]),
      webServer: { getOrigin: () => 'https://dsh.invalid' },
      connection: {},
      config: {
        executablePath,
        ephemeralProfile: true,
        assetRootDir: path.join(root, `${sessionId}-assets`),
        navigationTimeoutMs: chromiumGate.budget(5_000),
      launchTimeoutMs: chromiumGate.budget(10_000),
      handshakeTimeoutMs: chromiumGate.budget(5_000),
      cdpTimeoutMs: chromiumGate.budget(10_000),
        allowedPrivateOrigins: [pageOrigin, `https://127.0.0.1:${webTransportPort}`],
        blockWebRtcScripts,
        serviceWorkerPolicy,
      },
      logger: { warn() {} },
    })
    await host.init()
    await host.open(agent)
    if (firewallActive) {
      const session = host.sessions.get(agent.id)
      // Test-only signal: this proves Host policy wiring, not kernel firewall enforcement.
      session.browser.firewallActive = true
      session.browser.firewallPolicy = 'enforced'
      session.browser.firewallSlot = { id: 'test-slot', gid: 42000 }
      host.updateProxyCapabilities(session)
    }
    return { host, agent }
  }

  const runProbes = async (host, agent) => {
    reports.length = 0
    sharedStunPackets = 0
    serviceStunPackets = 0
    webTransportConnections = 0
    await host.navigateUser(agent, `${pageOrigin}/`)
    await waitFor(() => ['shared', 'service', 'webtransport'].every(target => reports.some(report => report.target === target)), 15_000)
      .catch(error => {
        error.message += `; reports=${JSON.stringify(reports)}`
        throw error
      })
    return Object.fromEntries(reports.map(report => [report.target, report]))
  }

  const readActivatedServiceWorker = async (host, agent) => {
    const session = host.sessions.get(agent.id)
    let debug
    let activeState
    const deadline = Date.now() + 5_000
    do {
      debug = await session.browser.cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          const registrations = await navigator.serviceWorker.getRegistrations();
          return registrations.map(registration => ({
            scope: registration.scope,
            installing: registration.installing?.state ?? null,
            waiting: registration.waiting?.state ?? null,
            active: registration.active?.state ?? null,
            controller: navigator.serviceWorker.controller?.state ?? null,
          }));
        })()`,
        awaitPromise: true,
        returnByValue: true,
      }, session.cdpSessionId)
      activeState = debug.result?.value?.[0]?.active
      if (activeState === 'activated') break
      await sleep(50)
    } while (Date.now() < deadline)
    return { debug, activeState }
  }

  const forceRed = process.env.DSH_WEBRTC_GUARD_RED === '1'
  const firewallBacked = await makeHost('webrtc-targets-firewall-backed', forceRed ? false : true, 'auto', true)
  guardedHost = firewallBacked.host
  const guardedReports = await runProbes(guardedHost, firewallBacked.agent)
  const guardedServiceExecuted = reports.some(report => report.target === 'service-worker-executed')
  const { debug: serviceWorkerDebug, activeState: activeWorkerState } = await readActivatedServiceWorker(guardedHost, firewallBacked.agent)
  assert.equal(guardedReports.shared.blocked, true)
  assert.equal(guardedReports.shared.state, 'shared-threw')
  assert.equal(guardedReports.shared.errorName, 'NotAllowedError')
  assert.match(guardedReports.shared.message, /disabled by Agent Browser script policy/u)
  assert.equal(sharedStunPackets, 0)
  assert.equal(guardedServiceExecuted, true, JSON.stringify({ service: guardedReports.service, debug: serviceWorkerDebug.result?.value }))
  assert.equal(activeWorkerState, 'activated', JSON.stringify(serviceWorkerDebug.result?.value))
  const guardedServiceStunPackets = serviceStunPackets
  const guardedCapabilities = guardedHost.sessions.get(firewallBacked.agent.id).status.capabilities
  assert.equal(guardedCapabilities.firewallPolicy, 'enforced')
  assert.equal(guardedCapabilities.serviceWorkerPolicy, 'firewall-enforced')
  assert.equal(guardedReports.webtransport.blocked, true)
  assert.equal(guardedReports.webtransport.state, 'webtransport-threw')
  assert.equal(guardedReports.webtransport.errorName, 'NotAllowedError')
  assert.match(guardedReports.webtransport.message, /disabled by Agent Browser script policy/u)
  assert.equal(webTransportConnections, 0)

  const autoBlocked = await makeHost('webrtc-targets-auto-blocked', true, 'auto', false)
  blockedHost = autoBlocked.host
  const autoBlockedReports = await runProbes(blockedHost, autoBlocked.agent)
  const autoBlockedServiceExecuted = reports.some(report => report.target === 'service-worker-executed')
  assert.match(autoBlockedReports.service.state, /^service-(timeout|init-threw|no-worker)$/u)
  assert.equal(autoBlockedServiceExecuted, false)
  assert.equal(serviceStunPackets, 0)
  const autoBlockedServiceStunPackets = serviceStunPackets
  const autoBlockedCapabilities = blockedHost.sessions.get(autoBlocked.agent.id).status.capabilities
  assert.equal(autoBlockedCapabilities.firewallPolicy, 'UNVER')
  assert.equal(autoBlockedCapabilities.serviceWorkerPolicy, 'blocked')

  const control = await makeHost('webrtc-targets-control', false, 'allow', false)
  controlHost = control.host
  const controlReports = await runProbes(controlHost, control.agent)
  const controlServiceExecuted = reports.some(report => report.target === 'service-worker-executed')
  const { debug: controlServiceWorkerDebug, activeState: controlActiveWorkerState } = await readActivatedServiceWorker(controlHost, control.agent)
  assert.equal(controlReports.shared.blocked, false)
  assert.doesNotMatch(controlReports.shared.message, /disabled by Agent Browser script policy/u)
  if (controlReports.shared.state === 'shared-constructed') assert.ok(sharedStunPackets > 0)
  assert.equal(controlReports.service.blocked, false)
  assert.doesNotMatch(controlReports.service.message, /disabled by Agent Browser script policy/u)
  assert.equal(controlServiceExecuted, true)
  assert.equal(controlActiveWorkerState, 'activated', JSON.stringify(controlServiceWorkerDebug.result?.value))
  if (controlReports.service.state === 'service-constructed') assert.ok(serviceStunPackets > 0)
  assert.equal(controlReports.webtransport.blocked, false)
  assert.doesNotMatch(controlReports.webtransport.message, /disabled by Agent Browser script policy/u)
  const controlCapabilities = controlHost.sessions.get(control.agent.id).status.capabilities
  assert.equal(controlCapabilities.firewallPolicy, 'UNVER')
  assert.equal(controlCapabilities.serviceWorkerPolicy, 'allowed')

  if (process.env.DSH_WEBRTC_TEST_EVIDENCE) {
    console.log(JSON.stringify({
      guarded: guardedReports,
      autoBlocked: autoBlockedReports,
      control: controlReports,
      guardedStunPackets: { shared: 0, service: guardedServiceStunPackets },
      autoBlockedStunPackets: { service: autoBlockedServiceStunPackets },
      controlStunPackets: { shared: sharedStunPackets, service: serviceStunPackets },
      webTransportConnections: { guarded: 0, control: webTransportConnections },
      serviceWorkerExecuted: { guarded: guardedServiceExecuted, autoBlocked: autoBlockedServiceExecuted, control: controlServiceExecuted },
      serviceWorkerPolicy: { guarded: guardedCapabilities.serviceWorkerPolicy, autoBlocked: autoBlockedCapabilities.serviceWorkerPolicy, control: controlCapabilities.serviceWorkerPolicy },
      firewallPolicy: { guarded: guardedCapabilities.firewallPolicy, autoBlocked: autoBlockedCapabilities.firewallPolicy, control: controlCapabilities.firewallPolicy },
      serviceWorkerRegistration: serviceWorkerDebug.result?.value ?? null,
      controlServiceWorkerRegistration: controlServiceWorkerDebug.result?.value ?? null,
      simulatedFirewall: true,
    }))
  }
})
