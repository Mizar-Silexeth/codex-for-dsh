import { lookup } from 'node:dns/promises'
import net from 'node:net'
import { isPrivateAddress } from './protocol.js'

const MAX_HEADER_BYTES = 64 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 30_000
const DEFAULT_MAX_CONNECTIONS = 256
const DEFAULT_PORTS = Object.freeze({ 'http:': 80, 'https:': 443, 'ws:': 80, 'wss:': 443 })
const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.google',
  'instance-data',
  'metadata.azure.internal',
])

export function isMetadataHostname(hostname) {
  return METADATA_HOSTNAMES.has(canonicalHostname(hostname))
}

const STATUS_TEXT = new Map([
  [400, 'Bad Request'],
  [403, 'Forbidden'],
  [431, 'Request Header Fields Too Large'],
  [502, 'Bad Gateway'],
  [503, 'Service Unavailable'],
])

class ProxyRequestError extends Error {
  constructor(status, message) {
    super(message)
    this.name = 'ProxyRequestError'
    this.status = status
  }
}

function canonicalHostname(hostname) {
  return String(hostname ?? '').toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.$/u, '')
}

function formatHostname(hostname) {
  return hostname.includes(':') ? `[${hostname}]` : hostname
}

function policyProtocol(protocol) {
  if (protocol === 'ws:') return 'http:'
  if (protocol === 'wss:') return 'https:'
  return protocol
}

function originFor(protocol, hostname, port) {
  const normalizedProtocol = policyProtocol(protocol)
  const effectivePort = port ?? DEFAULT_PORTS[protocol]
  const defaultPort = DEFAULT_PORTS[normalizedProtocol]
  const suffix = effectivePort === defaultPort ? '' : `:${effectivePort}`
  return `${normalizedProtocol}//${formatHostname(hostname)}${suffix}`
}

function normalizeConfiguredOrigins(values) {
  const entries = typeof values === 'function' ? values() : values
  if (!Array.isArray(entries)) return []
  const origins = new Set()
  for (const entry of entries) {
    try {
      const url = new URL(entry)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue
      const hostname = canonicalHostname(url.hostname)
      if (!hostname) continue
      const port = url.port ? Number(url.port) : DEFAULT_PORTS[url.protocol]
      origins.add(originFor(url.protocol, hostname, port))
    } catch {
      // Invalid configured origins are ignored here; Host config validation owns diagnostics.
    }
  }
  return origins
}

function parseAbsoluteTarget(target) {
  let url
  try {
    url = new URL(target)
  } catch {
    throw new ProxyRequestError(400, 'Invalid absolute-form request target')
  }
  if (!Object.hasOwn(DEFAULT_PORTS, url.protocol)) {
    throw new ProxyRequestError(400, 'Only HTTP(S) and WS(S) targets are supported')
  }
  if (url.username || url.password) throw new ProxyRequestError(403, 'URL credentials are not allowed')
  const hostname = canonicalHostname(url.hostname)
  if (!hostname) throw new ProxyRequestError(400, 'Request target has no hostname')
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[url.protocol]
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ProxyRequestError(400, 'Request target port is invalid')
  }
  const origin = originFor(url.protocol, hostname, port)
  return {
    hostname,
    port,
    origin,
    origins: [origin],
    connect: false,
    protocol: url.protocol,
    policyProtocol: policyProtocol(url.protocol),
    policyUrl: `${origin}/`,
    requestPath: `${url.pathname}${url.search}`,
  }
}

function parseConnectAuthority(authority) {
  if (!authority || /[\s/?#@]/u.test(authority)) {
    throw new ProxyRequestError(400, 'Invalid CONNECT authority')
  }
  let url
  try {
    url = new URL(`https://${authority}`)
  } catch {
    throw new ProxyRequestError(400, 'Invalid CONNECT authority')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ProxyRequestError(400, 'Invalid CONNECT authority')
  }
  const hostname = canonicalHostname(url.hostname)
  if (!hostname) throw new ProxyRequestError(400, 'CONNECT authority has no hostname')
  const port = url.port ? Number(url.port) : 443
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ProxyRequestError(400, 'CONNECT port is invalid')
  }
  const origin = originFor('https:', hostname, port)
  // Chromium uses CONNECT for WebSocket targets too. CONNECT carries no scheme, so
  // policy matches the exact normalized authority against both HTTP(S) origins;
  // no hostname, port, path, or wildcard broadening is introduced.
  return {
    hostname,
    port,
    origin,
    origins: [origin, originFor('http:', hostname, port)],
    connect: true,
    protocol: 'https:',
    policyProtocol: 'https:',
    policyUrl: `${origin}/`,
    requestPath: undefined,
  }
}

function parseHead(head) {
  const text = head.subarray(0, head.length - 4).toString('latin1')
  const lines = text.split('\r\n')
  const requestLine = lines.shift()
  if (!requestLine || requestLine.length > 8_192) throw new ProxyRequestError(400, 'Invalid request line')
  const headers = []
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) throw new ProxyRequestError(400, 'Invalid request header')
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/u.test(name)) throw new ProxyRequestError(400, 'Invalid request header')
    headers.push({ name, value, raw: line })
  }
  return { requestLine, headers }
}

function headerValues(headers, name) {
  return headers.filter(header => header.name === name).map(header => header.value)
}

function assertHostHeader(headers, target) {
  const hosts = headerValues(headers, 'host')
  if (target.protocol === 'https:' && hosts.length === 0) return
  if (hosts.length !== 1) throw new ProxyRequestError(400, 'Exactly one Host header is required')
  let url
  try {
    url = new URL(`${target.policyProtocol}//${hosts[0]}`)
  } catch {
    throw new ProxyRequestError(400, 'Invalid Host header')
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new ProxyRequestError(400, 'Invalid Host header')
  }
  const hostname = canonicalHostname(url.hostname)
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[target.policyProtocol]
  if (hostname !== target.hostname || port !== target.port) {
    throw new ProxyRequestError(400, 'Host header does not match the request target')
  }
}

function isUpgradeRequest(headers) {
  const upgrade = headerValues(headers, 'upgrade').some(value => value.toLowerCase().includes('websocket'))
  const connection = headerValues(headers, 'connection').some(value =>
    value.split(',').some(token => token.trim().toLowerCase() === 'upgrade'))
  return upgrade && connection
}

function rewriteHttpHead(head, target, upgrade) {
  const { requestLine, headers } = parseHead(head)
  const match = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) (\S+) HTTP\/(1\.[01])$/u.exec(requestLine)
  if (!match) throw new ProxyRequestError(400, 'Invalid HTTP request line')
  const [, method, , version] = match
  const lines = [`${method} ${target.requestPath} HTTP/${version}`]
  for (const header of headers) {
    if (header.name === 'proxy-authorization' || header.name === 'proxy-connection') continue
    if (!upgrade && (header.name === 'connection' || header.name === 'keep-alive')) continue
    lines.push(header.raw)
  }
  if (!upgrade) lines.push('Connection: close')
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1')
}

function normalizeAddresses(records) {
  const entries = Array.isArray(records) ? records : [records]
  const addresses = []
  const seen = new Set()
  for (const record of entries) {
    const address = typeof record === 'string' ? record : record?.address
    if (typeof address !== 'string') continue
    const family = typeof record === 'object' && Number.isInteger(record?.family) ? record.family : net.isIP(address)
    if (!family) throw new Error('DNS lookup returned an invalid address')
    if (seen.has(address)) continue
    seen.add(address)
    addresses.push({ address, family })
  }
  if (addresses.length === 0) throw new Error('DNS lookup returned no addresses')
  return addresses
}

export class EgressProxy {
  constructor(options = {}) {
    this.allowedPrivateOrigins = options.allowedPrivateOrigins ?? []
    this.blockedOrigins = options.blockedOrigins ?? []
    this.blockPrivateNetwork = options.blockPrivateNetwork !== false
    this.dnsLookup = options.dnsLookup ?? lookup
    this.resolveTarget = options.resolveTarget
    this.onClose = options.onClose
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS
    this.logger = options.logger ?? console
    this.requestedPort = options.port ?? 0
    if (!Number.isInteger(this.idleTimeoutMs) || this.idleTimeoutMs < 1 || this.idleTimeoutMs > 600_000) {
      throw new TypeError('idleTimeoutMs must be an integer in [1, 600000]')
    }
    if (!Number.isInteger(this.maxConnections) || this.maxConnections < 1 || this.maxConnections > 65_536) {
      throw new TypeError('maxConnections must be an integer in [1, 65536]')
    }
    this.server = net.createServer(socket => this.handleConnection(socket))
    this.server.on('error', error => this.handleServerError(error))
    this.sockets = new Set()
    this.states = new Set()
    this.closing = false
    this.failed = false
    this.closePromise = undefined
    this.stats = {
      connections: 0,
      activeConnections: 0,
      closedConnections: 0,
      rejections: 0,
      errors: 0,
      timeouts: 0,
    }
  }

  get listening() {
    return Boolean(this.server?.listening)
  }

  get port() {
    const address = this.server?.address()
    return address && typeof address === 'object' ? address.port : undefined
  }

  get proxyServer() {
    return this.listening ? `127.0.0.1:${this.port}` : undefined
  }

  get rejectionCount() {
    return this.stats.rejections
  }

  get errorCount() {
    return this.stats.errors
  }

  handleServerError(error) {
    this.failed = true
    this.stats.errors += 1
    this.logger.warn?.('agent-browser: egress proxy server error', error)
    if (!this.closePromise) void this.close().catch(() => {})
  }

  async start() {
    if (this.listening) return this
    if (this.closing) throw new Error('EgressProxy is closed')
    await new Promise((resolve, reject) => {
      const onError = error => {
        this.server.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        this.server.off('error', onError)
        resolve()
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.requestedPort, '127.0.0.1')
    })
    return this
  }

  close() {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.closePromise = (async () => {
      try {
        for (const state of [...this.states]) this.destroyState(state)
        if (!this.server.listening) return
        await new Promise((resolve, reject) => {
          this.server.close(error => error ? reject(error) : resolve())
        })
      } finally {
        try {
          this.onClose?.()
        } catch (error) {
          this.logger.warn?.('agent-browser: egress proxy close callback failed', error)
        }
      }
    })()
    return this.closePromise
  }

  touch(state) {
    if (state.released || this.closing) return
    clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      if (state.released) return
      state.timedOut = true
      this.stats.timeouts += 1
      this.destroyState(state)
    }, this.idleTimeoutMs)
    state.timer.unref?.()
  }

  destroyState(state) {
    if (state.released) return
    clearTimeout(state.timer)
    state.client.destroy()
    state.upstream?.destroy()
    this.releaseState(state)
  }

  releaseState(state) {
    if (state.released) return
    state.released = true
    clearTimeout(state.timer)
    this.states.delete(state)
    this.sockets.delete(state.client)
    if (state.upstream) {
      this.sockets.delete(state.upstream)
      state.upstream.destroy()
    }
    this.stats.activeConnections = Math.max(0, this.stats.activeConnections - 1)
    this.stats.closedConnections += 1
  }

  sendError(socket, status, message = '') {
    if (socket.destroyed) return
    const reason = STATUS_TEXT.get(status) ?? 'Bad Request'
    const body = message ? `${message}\n` : ''
    socket.resume()
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Connection: close\r\n'
      + `Content-Length: ${Buffer.byteLength(body)}\r\n`
      + '\r\n'
      + body,
    )
  }

  readHead(client, state) {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0)
      let settled = false
      const cleanup = () => {
        client.off('data', onData)
        client.off('error', onError)
        client.off('end', onEnd)
        client.off('close', onClose)
      }
      const finish = (error, value) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve(value)
      }
      const onData = chunk => {
        this.touch(state)
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])
        const index = buffer.indexOf('\r\n\r\n')
        if (index >= 0) {
          client.pause()
          finish(undefined, { head: buffer.subarray(0, index + 4), remainder: buffer.subarray(index + 4) })
          return
        }
        if (buffer.length > MAX_HEADER_BYTES) finish(new ProxyRequestError(431, 'Request headers are too large'))
      }
      const onError = error => finish(error)
      const onEnd = () => finish(new ProxyRequestError(400, 'Request ended before headers were complete'))
      const onClose = () => finish(new Error('ERR_CLOSED'))
      client.on('data', onData)
      client.once('error', onError)
      client.once('end', onEnd)
      client.once('close', onClose)
    })
  }

  async resolveForTarget(target) {
    if (this.resolveTarget) {
      const result = await this.resolveTarget(target)
      if (result?.denial) return result
      return { addresses: normalizeAddresses(result?.addresses) }
    }
    const origins = target.origins ?? [target.origin]
    if (origins.some(origin => normalizeConfiguredOrigins(this.blockedOrigins).has(origin))) {
      return { denial: { status: 403, message: 'Blocked origin' } }
    }
    const allowed = origins.some(origin => normalizeConfiguredOrigins(this.allowedPrivateOrigins).has(origin))
    if (!allowed && isMetadataHostname(target.hostname)) {
      return { denial: { status: 403, message: 'Metadata origin is blocked' } }
    }
    const family = net.isIP(target.hostname)
    const records = family
      ? [{ address: target.hostname, family }]
      : await this.dnsLookup(target.hostname, { all: true })
    const addresses = normalizeAddresses(records)
    if (this.blockPrivateNetwork && !allowed && addresses.some(record => isPrivateAddress(record.address))) {
      return { denial: { status: 403, message: 'Private origin is blocked' } }
    }
    return { addresses }
  }

  async connectPinned(addresses, port, state) {
    let lastError
    for (const record of addresses) {
      if (state.released || this.closing) throw new Error('ERR_CLOSED')
      const socket = net.createConnection({ host: record.address, port, family: record.family })
      state.upstream = socket
      this.sockets.add(socket)
      socket.setNoDelay(true)
      try {
        await new Promise((resolve, reject) => {
          const onConnect = () => {
            socket.off('error', onError)
            resolve()
          }
          const onError = error => {
            socket.off('connect', onConnect)
            reject(error)
          }
          socket.once('connect', onConnect)
          socket.once('error', onError)
        })
        this.touch(state)
        return socket
      } catch (error) {
        lastError = error
        this.sockets.delete(socket)
        socket.destroy()
        if (state.upstream === socket) state.upstream = undefined
      }
    }
    throw lastError ?? new Error('No verified upstream address is available')
  }

  setupTunnel(client, upstream, state) {
    const touch = () => this.touch(state)
    client.on('data', touch)
    upstream.on('data', touch)
    upstream.on('error', () => this.destroyState(state))
    upstream.once('close', () => {
      if (!state.released) client.destroy()
    })
    client.resume()
    client.pipe(upstream)
    upstream.pipe(client)
  }

  async handleConnection(client) {
    if (this.closing) {
      client.destroy()
      return
    }
    if (this.stats.activeConnections >= this.maxConnections) {
      this.stats.rejections += 1
      this.sendError(client, 503, 'Too many active connections')
      return
    }
    const state = { client, upstream: undefined, timer: undefined, released: false, timedOut: false }
    this.states.add(state)
    this.sockets.add(client)
    this.stats.connections += 1
    this.stats.activeConnections += 1
    client.on('error', () => this.destroyState(state))
    client.once('close', () => this.releaseState(state))
    this.touch(state)
    try {
      const { head, remainder } = await this.readHead(client, state)
      if (state.released || this.closing) return
      const { requestLine, headers } = parseHead(head)
      const connectMatch = /^CONNECT (\S+) HTTP\/1\.[01]$/u.exec(requestLine)
      if (connectMatch) {
        const target = parseConnectAuthority(connectMatch[1])
        assertHostHeader(headers, target)
        const resolved = await this.resolveForTarget(target)
        if (state.released || this.closing) return
        if (resolved.denial) {
          this.stats.rejections += 1
          this.sendError(client, resolved.denial.status ?? 403, resolved.denial.message)
          return
        }
        const upstream = await this.connectPinned(resolved.addresses, target.port, state)
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (remainder.length > 0) upstream.write(remainder)
        this.setupTunnel(client, upstream, state)
        return
      }

      const requestMatch = /^([!#$%&'*+\-.^_`|~0-9A-Za-z]+) (\S+) HTTP\/1\.[01]$/u.exec(requestLine)
      if (!requestMatch) throw new ProxyRequestError(400, 'Invalid HTTP request line')
      const target = parseAbsoluteTarget(requestMatch[2])
      assertHostHeader(headers, target)
      const upgrade = isUpgradeRequest(headers)
      const resolved = await this.resolveForTarget(target)
      if (state.released || this.closing) return
      if (resolved.denial) {
        this.stats.rejections += 1
        this.sendError(client, resolved.denial.status ?? 403, resolved.denial.message)
        return
      }
      const upstream = await this.connectPinned(resolved.addresses, target.port, state)
      upstream.write(rewriteHttpHead(head, target, upgrade))
      if (remainder.length > 0) upstream.write(remainder)
      this.setupTunnel(client, upstream, state)
    } catch (error) {
      if (state.released || state.timedOut || error?.message === 'ERR_CLOSED' || this.closing) return
      if (error instanceof ProxyRequestError) {
        this.stats.rejections += 1
        this.sendError(client, error.status, error.message)
        return
      }
      this.stats.errors += 1
      this.logger.warn?.('agent-browser: egress proxy connection failed', error)
      this.sendError(client, 502, 'Upstream connection failed')
    }
  }
}
