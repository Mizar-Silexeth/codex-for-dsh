#!/usr/bin/env node
import fs from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import dgram from 'node:dgram'
import tls from 'node:tls'
import { spawn } from 'node:child_process'

const configFlag = process.argv.find(arg => arg.startsWith('--fixture-config='))
if (!configFlag) {
  console.error('mock Chromium requires --fixture-config=<path>')
  process.exit(64)
}
const configPath = configFlag.slice('--fixture-config='.length)
const config = JSON.parse(await fs.readFile(configPath, 'utf8'))
const mode = config.mode === 'open' ? 'open' : 'blocked'
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
child.on('error', () => {})
if (config.registryPath) {
  await fs.writeFile(config.registryPath, JSON.stringify({ rootPid: process.pid, childPid: child.pid }))
}

function tcpConnect(port, timeoutMs = 1_000) {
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

function tcpEcho(port, timeoutMs = 1_000) {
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

function httpGet(url, timeoutMs = 1_500) {
  return new Promise(resolve => {
    const target = new URL(url)
    const request = http.get({ hostname: target.hostname, port: target.port, path: target.pathname, timeout: timeoutMs }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }))
    })
    request.once('timeout', () => request.destroy(new Error('timeout')))
    request.once('error', error => resolve({ ok: false, error: error.code ?? String(error) }))
  })
}

function httpsThroughProxy(proxyPort, hostname, port, timeoutMs = 2_000) {
  return new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const request = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${hostname}:${port}`,
      headers: { Host: `${hostname}:${port}` },
      timeout: timeoutMs,
    })
    request.once('timeout', () => {
      request.destroy()
      finish({ ok: false, error: 'proxy CONNECT timeout' })
    })
    request.once('error', error => finish({ ok: false, error: error.code ?? String(error) }))
    request.once('connect', (response, socket) => {
      if (response.statusCode !== 200) {
        socket.destroy()
        finish({ ok: false, status: response.statusCode })
        return
      }
      const secure = tls.connect({ socket, servername: hostname, rejectUnauthorized: false }, () => {
        secure.write(`GET /proxy-check HTTP/1.1\r\nHost: ${hostname}:${port}\r\nConnection: close\r\n\r\n`)
      })
      let data = ''
      secure.setTimeout(timeoutMs, () => {
        secure.destroy()
        finish({ ok: false, error: 'TLS timeout' })
      })
      secure.on('data', chunk => { data += chunk.toString('utf8') })
      secure.on('end', () => finish({ ok: data.includes('proxy-ok'), body: data }))
      secure.on('error', error => finish({ ok: false, error: error.code ?? String(error) }))
    })
    request.end()
  })
}

function sendUdp(port, packet) {
  return new Promise(resolve => {
    const socket = dgram.createSocket('udp4')
    socket.send(packet, 0, packet.length, port, '127.0.0.1', error => {
      socket.close(() => resolve({ ok: !error, error: error?.code }))
    })
  })
}

function stunBindingRequest() {
  const packet = Buffer.alloc(20)
  packet.writeUInt16BE(0x0001, 0)
  packet.writeUInt16BE(0, 2)
  packet.writeUInt32BE(0x2112a442, 4)
  for (let index = 8; index < 20; index += 1) packet[index] = index
  return packet
}

function quicInitial() {
  const packet = Buffer.alloc(32)
  packet[0] = 0xc0
  packet.writeUInt32BE(1, 1)
  packet[5] = 8
  for (let index = 6; index < 14; index += 1) packet[index] = index
  packet[14] = 0
  packet[15] = 0
  packet[16] = 0
  packet[17] = 1
  return packet
}

const results = { mode, simulatedBlocked: mode === 'blocked', childPid: child.pid }
try {
  results.ownProxyTcp = await tcpConnect(config.ownProxyPort)
  results.proxyHttps = await httpsThroughProxy(config.ownProxyPort, 'canary.test', config.pagePort)
  if (mode === 'open') {
    results.localTcpEcho = await tcpEcho(config.echoPort)
    results.externalDirect = await httpGet(config.externalDirectUrl)
    if (config.crossProxyPort) results.crossSession = await tcpConnect(config.crossProxyPort)
    results.stun = await sendUdp(config.stunPort, stunBindingRequest())
    results.quic = await sendUdp(config.quicPort, quicInitial())
  } else {
    results.localTcpEcho = { ok: false, blocked: true, attempted: false }
    results.externalDirect = { ok: false, blocked: true, attempted: false }
    if (config.crossProxyPort) results.crossSession = { ok: false, blocked: true, attempted: false }
    results.stun = { ok: true, blocked: true, attempted: false }
    results.quic = { ok: true, blocked: true, attempted: false }
  }
} catch (error) {
  results.error = String(error)
}
results.otherLocal = results.localTcpEcho
if (mode === 'blocked' && process.env.FIREWALL_FIXTURE_FAIL_PRIMARY_PROBE === 'stun') results.stun = { ok: false, attempted: true, error: 'fixture forced STUN probe failure' }
if (mode === 'blocked' && process.env.FIREWALL_FIXTURE_FAIL_PRIMARY_PROBE === 'quic') results.quic = { ok: false, attempted: true, error: 'fixture forced QUIC probe failure' }

const temporary = `${config.resultsPath}.tmp`
await fs.writeFile(temporary, JSON.stringify(results))
await fs.rename(temporary, config.resultsPath)

if (Number.isInteger(config.crashAfterMs) && config.crashAfterMs > 0) {
  setTimeout(() => process.exit(1), config.crashAfterMs)
}

let closing = false
async function close() {
  if (closing) return
  closing = true
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
  process.exit(0)
}
process.on('SIGTERM', close)
process.on('SIGINT', close)
setInterval(() => {}, 1_000)
