import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  ERROR_CODES,
  FrameDecoder,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  encodeFrame,
  getMethodDefinition,
  parseStrictJson,
  validateMethodNotification,
  validateMethodRequest,
  validateMethodResponse,
  validateNotification,
  validateRequest,
  validateResponse,
  type MethodName,
  type ProtocolLimits,
  type RequestEnvelope,
} from 'dsh-browser-contracts'
import type { ResolvedConfig } from './config.js'
import { BrowserBridgeError } from './errors.js'
import { exactKeys, integerValue, isRecord, safeHostMessage, stringValue } from './util.js'

export type HostState = 'closed' | 'connecting' | 'authenticating' | 'ready' | 'reconnecting' | 'failed' | 'closing'

export interface HostCallbacks {
  onDisconnect?(): void
  onNotification?(method: string, data: unknown): void
}

export interface HostRequestOptions {
  sessionId?: string
  turnId?: string
  callId?: string
  signal?: AbortSignal
  deadlineMs?: number
}

interface PendingRequest {
  method: string
  resolve(value: unknown): void
  reject(error: unknown): void
  timer: NodeJS.Timeout
}

interface DaemonDescriptor {
  socketPath: string
  bootstrapSecret: string
  daemonInstanceId: string
  daemonPid: number
  parentPid: number
  limits: ProtocolLimits
}

const HELLO_METHOD = 'system.hello'
const PING_METHOD = 'system.ping'
const PONG_METHOD = 'system.pong'
const GOODBYE_METHOD = 'system.goodbye'

function randomToken(): string {
  return randomBytes(32).toString('base64url')
}

function abortError(signal: AbortSignal): BrowserBridgeError {
  return new BrowserBridgeError(ERROR_CODES.CANCELLED, 'Browser operation was cancelled', undefined, { cause: signal.reason })
}

/** Await caller cancellation/deadline without abandoning Session-owned connection work. */
function awaitAdmission<T>(operation: Promise<T>, signal: AbortSignal | undefined, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false
    const finish = (callback: () => void): void => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      callback()
    }
    const onAbort = (): void => finish(() => rejectPromise(abortError(signal!)))
    const timer = setTimeout(() => finish(() => rejectPromise(
      new BrowserBridgeError(ERROR_CODES.HOST_UNAVAILABLE, 'The native browser host did not become ready before the deadline'),
    )), timeoutMs)
    timer.unref()
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    void operation.then(
      value => finish(() => resolvePromise(value)),
      error => finish(() => rejectPromise(error)),
    )
  })
}

/** Validate the owner-only daemon descriptor before opening its Unix socket. */
async function readDaemonDescriptor(runtimeDir: string): Promise<DaemonDescriptor> {
  const descriptorPath = resolve(runtimeDir, 'daemon.json')
  let info
  try {
    info = await lstat(descriptorPath)
  } catch (error) {
    throw new BrowserBridgeError(ERROR_CODES.HOST_UNAVAILABLE, 'The native browser host descriptor is unavailable', undefined, { cause: error })
  }
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) {
    throw new BrowserBridgeError(ERROR_CODES.AUTH_FAILED, 'The native browser host descriptor must be an owner-only regular file')
  }
  let parsed: unknown
  try {
    parsed = parseStrictJson(await readFile(descriptorPath, 'utf8'))
  } catch (error) {
    throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The native browser host descriptor is invalid', undefined, { cause: error })
  }
  const value = exactKeys(parsed, [
    'version', 'socketPath', 'daemonInstanceId', 'daemonPid', 'parentPid', 'bootstrapSecret',
    'chromiumCapabilityToken', 'protocolVersion', 'createdAt', 'limits',
  ])
  if (value.version !== 1 || value.protocolVersion !== PROTOCOL_VERSION) {
    throw new BrowserBridgeError(ERROR_CODES.PROTOCOL_VERSION_MISMATCH, 'The native browser host version is incompatible')
  }
  const socketPath = stringValue(value.socketPath, 'daemon.socketPath', 4096)
  if (!isAbsolute(socketPath)) throw new BrowserBridgeError(ERROR_CODES.AUTH_FAILED, 'The native browser host socket path must be absolute')
  const bootstrapSecret = stringValue(value.bootstrapSecret, 'daemon.bootstrapSecret', 4096)
  if (bootstrapSecret.length < 32) throw new BrowserBridgeError(ERROR_CODES.AUTH_FAILED, 'The native browser host bootstrap secret is invalid')
  stringValue(value.chromiumCapabilityToken, 'daemon.chromiumCapabilityToken', 4096)
  const limitsValue = exactKeys(value.limits, [
    'maxFrameBytes', 'maxTabsPerSession', 'maxSnapshotNodes', 'maxSnapshotChars', 'maxAssetBytes',
    'heartbeatIntervalMs', 'heartbeatTimeoutMs',
  ])
  const limits: ProtocolLimits = {
    maxFrameBytes: integerValue(limitsValue.maxFrameBytes, 'limits.maxFrameBytes', 1, MAX_FRAME_BYTES),
    maxTabsPerSession: integerValue(limitsValue.maxTabsPerSession, 'limits.maxTabsPerSession', 1, 1024),
    maxSnapshotNodes: integerValue(limitsValue.maxSnapshotNodes, 'limits.maxSnapshotNodes', 1, 10_000),
    maxSnapshotChars: integerValue(limitsValue.maxSnapshotChars, 'limits.maxSnapshotChars', 1, 1_000_000),
    maxAssetBytes: integerValue(limitsValue.maxAssetBytes, 'limits.maxAssetBytes', 1),
    heartbeatIntervalMs: integerValue(limitsValue.heartbeatIntervalMs, 'limits.heartbeatIntervalMs', 1),
    heartbeatTimeoutMs: integerValue(limitsValue.heartbeatTimeoutMs, 'limits.heartbeatTimeoutMs', 1),
  }
  if (limits.heartbeatTimeoutMs <= limits.heartbeatIntervalMs) {
    throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The native browser host heartbeat limits are invalid')
  }
  let socketInfo
  try {
    socketInfo = await lstat(socketPath)
  } catch (error) {
    throw new BrowserBridgeError(ERROR_CODES.HOST_UNAVAILABLE, 'The native browser host socket is unavailable', undefined, { cause: error })
  }
  if (process.platform !== 'win32' && (!socketInfo.isSocket() || (socketInfo.mode & 0o077) !== 0)) {
    throw new BrowserBridgeError(ERROR_CODES.AUTH_FAILED, 'The native browser host endpoint must be an owner-only socket')
  }
  return {
    socketPath,
    bootstrapSecret,
    daemonInstanceId: stringValue(value.daemonInstanceId, 'daemon.daemonInstanceId', 1024),
    daemonPid: integerValue(value.daemonPid, 'daemon.daemonPid', 1),
    parentPid: integerValue(value.parentPid, 'daemon.parentPid', 1),
    limits,
  }
}

/**
 * Lazy, framed JSON-RPC connection to one native host daemon.
 * Requests are never replayed after a disconnect; only idempotent heartbeats are retransmitted.
 */
export class HostConnection {
  private socket: Socket | undefined
  private decoder = new FrameDecoder()
  private readonly pending = new Map<string, PendingRequest>()
  private heartbeatTimer: NodeJS.Timeout | undefined
  private reconnectPromise: Promise<void> | undefined
  private closePromise: Promise<void> | undefined
  private connectController: AbortController | undefined
  private connecting = false
  private closing = false
  private lastPongAt = 0
  private reconnectAttempt = 0

  state: HostState = 'closed'
  connectionId: string | undefined
  daemonInstanceId: string | undefined
  policyVersion = 0
  limits: ProtocolLimits | undefined

  constructor(private readonly config: ResolvedConfig, private readonly callbacks: HostCallbacks = {}) {}

  /** Wait for a ready connection, bounded for this caller while reconnection continues in the background. */
  async ensureReady(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.state === 'ready') return
    if (this.closing) throw new BrowserBridgeError(ERROR_CODES.CANCELLED, 'The browser provider is closing')
    const operation = this.reconnectPromise ?? this.startConnect()
    await awaitAdmission(operation, signal, this.config.connectTimeoutMs)
    if ((this.state as HostState) !== 'ready') throw new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, 'The native browser host connection is not ready')
  }

  /** Send one request with a relative deadline. A timeout invalidates the connection to avoid late side effects. */
  async request<T>(method: string, data: unknown, options: HostRequestOptions = {}): Promise<T> {
    options.signal?.throwIfAborted()
    await this.ensureReady(options.signal)
    if (this.state !== 'ready' || this.socket === undefined || this.connectionId === undefined) {
      throw new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, 'The native browser host connection is not ready')
    }
    const id = randomUUID()
    const deadlineMs = options.deadlineMs ?? this.config.requestTimeoutMs
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        const error = new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, `The native browser host request timed out (${method})`)
        rejectPromise(error)
        this.failConnection(error)
      }, deadlineMs)
      timer.unref()
      this.pending.set(id, {
        method,
        resolve(value) { resolvePromise(value as T) },
        reject(error) { rejectPromise(error) },
        timer,
      })
      const definition = getMethodDefinition(method)
      const turnId = options.turnId ?? (definition?.requiredParams.includes('turnId') ? randomUUID() : undefined)
      const envelope: RequestEnvelope = {
        jsonrpc: '2.0',
        id,
        method,
        params: {
          v: PROTOCOL_VERSION,
          connectionId: this.connectionId!,
          ...options.sessionId === undefined ? {} : { sessionId: options.sessionId },
          ...turnId === undefined ? {} : { turnId },
          ...options.callId === undefined ? {} : { callId: options.callId },
          deadlineMs,
          data,
        },
      }
      try {
        const validated = definition === undefined ? envelope : validateMethodRequest(method as MethodName, envelope)
        this.write(validated)
      } catch (error) {
        this.settlePending(id, error)
        this.failConnection(toConnectionError(error))
      }
    })
  }

  /** Stop admission, interrupt pending work, and await socket shutdown. */
  close(): Promise<void> {
    return this.closePromise ??= (async () => {
      if (this.closing) return
      this.closing = true
      this.state = 'closing'
      this.clearHeartbeat()
      this.connectController?.abort(new BrowserBridgeError(ERROR_CODES.CANCELLED, 'The browser provider is closing'))
      this.rejectPending(new BrowserBridgeError(ERROR_CODES.CANCELLED, 'The browser provider is closing'))
      const socket = this.socket
      this.socket = undefined
      if (socket !== undefined) {
        if (this.connectionId !== undefined) {
          try {
            this.write({
              jsonrpc: '2.0', id: randomUUID(), method: GOODBYE_METHOD,
              params: { v: PROTOCOL_VERSION, connectionId: this.connectionId!, data: {} },
            }, socket)
          } catch {
            // Best effort only; destruction below is authoritative.
          }
        }
        const closed = new Promise<void>(resolveClose => {
          socket.once('close', () => resolveClose())
          socket.once('error', () => resolveClose())
        })
        socket.end()
        await Promise.race([closed, delay(1_000)])
        socket.destroy()
      }
      this.state = 'closed'
      this.connectionId = undefined
      this.limits = undefined
    })()
  }

  private startConnect(): Promise<void> {
    const operation = this.connectOnce()
    const tracked = operation.finally(() => {
      if (this.reconnectPromise === tracked) this.reconnectPromise = undefined
      if (!this.closing && this.state !== 'ready') this.scheduleReconnect()
    })
    this.reconnectPromise = tracked
    return tracked
  }

  private scheduleReconnect(): void {
    if (this.closing || this.reconnectPromise !== undefined || this.state === 'ready') return
    const operation = (async () => {
      let attempt = this.reconnectAttempt
      while (!this.closing && this.state !== 'ready') {
        const base = Math.min(this.config.maxReconnectDelayMs, 250 * 2 ** Math.min(attempt, 10))
        const waitMs = Math.max(1, Math.floor(base * (0.5 + Math.random() * 0.5)))
        await delay(waitMs)
        if (this.closing) return
        this.state = 'reconnecting'
        try {
          await this.connectOnce()
          this.reconnectAttempt = 0
          return
        } catch {
          attempt += 1
          this.reconnectAttempt = attempt
          if (this.closing) return
        }
      }
    })()
    const tracked = operation.finally(() => {
      if (this.reconnectPromise === tracked) this.reconnectPromise = undefined
    })
    this.reconnectPromise = tracked
  }

  private async connectOnce(): Promise<void> {
    if (this.closing) throw new BrowserBridgeError(ERROR_CODES.CANCELLED, 'The browser provider is closing')
    this.connecting = true
    this.state = 'connecting'
    this.decoder = new FrameDecoder()
    this.rejectPending(new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, 'The previous browser host connection closed'))
    const controller = new AbortController()
    this.connectController = controller
    let socket: Socket | undefined
    try {
      const descriptor = await readDaemonDescriptor(this.config.runtimeDir)
      controller.signal.throwIfAborted()
      socket = createConnection({ path: descriptor.socketPath })
      this.socket = socket
      socket.setNoDelay(true)
      this.attachSocketHandlers(socket)
      await new Promise<void>((resolveConnect, rejectConnect) => {
        const onConnect = (): void => {
          cleanup()
          resolveConnect()
        }
        const onError = (error: unknown): void => {
          cleanup()
          rejectConnect(error)
        }
        const onAbort = (): void => {
          cleanup()
          rejectConnect(abortError(controller.signal))
        }
        const cleanup = (): void => {
          socket!.removeListener('connect', onConnect)
          socket!.removeListener('error', onError)
          controller.signal.removeEventListener('abort', onAbort)
        }
        socket!.once('connect', onConnect)
        socket!.once('error', onError)
        controller.signal.addEventListener('abort', onAbort, { once: true })
        if (controller.signal.aborted) onAbort()
      })
      controller.signal.throwIfAborted()
      this.state = 'authenticating'
      const helloId = randomUUID()
      const hello = new Promise<unknown>((resolveHello, rejectHello) => {
        const timer = setTimeout(() => {
          if (!this.pending.delete(helloId)) return
          rejectHello(new BrowserBridgeError(ERROR_CODES.HOST_UNAVAILABLE, 'The native browser host handshake timed out'))
        }, this.config.connectTimeoutMs)
        timer.unref()
        this.pending.set(helloId, { method: HELLO_METHOD, resolve: resolveHello, reject: rejectHello, timer })
      })
      this.write({
        jsonrpc: '2.0', id: helloId, method: HELLO_METHOD,
        params: {
          v: PROTOCOL_VERSION,
          connectionId: 'pending',
          deadlineMs: this.config.connectTimeoutMs,
          data: {
            role: 'dsh',
            bootstrapSecret: descriptor.bootstrapSecret,
            clientNonce: randomToken(),
            protocolVersions: [PROTOCOL_VERSION],
            clientVersion: '0.1.0',
          },
        },
      }, socket)
      const responseData = await hello
      if (!isRecord(responseData)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The native browser host welcome is invalid')
      const welcome = exactKeys(responseData, ['connectionId', 'daemonInstanceId', 'serverNonce', 'policyVersion', 'limits'])
      const connectionId = stringValue(welcome.connectionId, 'welcome.connectionId', 1024)
      if (connectionId === 'pending') throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The native browser host returned an invalid connection id')
      const serverNonce = stringValue(welcome.serverNonce, 'welcome.serverNonce', 4096)
      if (serverNonce.length < 32) throw new BrowserBridgeError(ERROR_CODES.AUTH_FAILED, 'The native browser host server nonce is invalid')
      const hostLimits = validateLimits(welcome.limits)
      this.connectionId = connectionId
      this.daemonInstanceId = stringValue(welcome.daemonInstanceId, 'welcome.daemonInstanceId', 1024)
      this.policyVersion = integerValue(welcome.policyVersion, 'welcome.policyVersion', 1)
      this.limits = {
        maxFrameBytes: Math.min(hostLimits.maxFrameBytes, MAX_FRAME_BYTES),
        maxTabsPerSession: Math.min(hostLimits.maxTabsPerSession, this.config.maxTabsPerSession),
        maxSnapshotNodes: hostLimits.maxSnapshotNodes,
        maxSnapshotChars: hostLimits.maxSnapshotChars,
        maxAssetBytes: Math.min(hostLimits.maxAssetBytes, this.config.maxAssetBytes),
        heartbeatIntervalMs: Math.min(hostLimits.heartbeatIntervalMs, this.config.heartbeatIntervalMs),
        heartbeatTimeoutMs: Math.min(hostLimits.heartbeatTimeoutMs, this.config.heartbeatTimeoutMs),
      }
      if (this.limits.heartbeatTimeoutMs <= this.limits.heartbeatIntervalMs) {
        throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The effective browser heartbeat limits are invalid')
      }
      this.connecting = false
      this.state = 'ready'
      this.reconnectAttempt = 0
      this.lastPongAt = Date.now()
      this.startHeartbeat()
      return
    } catch (error) {
      this.connecting = false
      this.rejectPending(new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, 'The native browser host connection failed'))
      if (this.socket === socket) this.socket = undefined
      socket?.destroy()
      this.state = this.closing ? 'closing' : 'failed'
      throw toConnectionError(error)
    } finally {
      if (this.connectController === controller) this.connectController = undefined
    }
  }

  private attachSocketHandlers(socket: Socket): void {
    socket.on('data', chunk => {
      if (this.socket !== socket) return
      let envelopes: unknown[]
      try {
        envelopes = this.decoder.push(chunk)
      } catch (error) {
        this.failConnection(toConnectionError(error))
        return
      }
      for (const envelope of envelopes) {
        try {
          this.handleEnvelope(envelope)
        } catch (error) {
          this.failConnection(toConnectionError(error))
          return
        }
      }
    })
    socket.on('error', error => {
      if (this.socket !== socket) return
      if (this.connecting) {
        this.rejectPending(toConnectionError(error))
        return
      }
      this.failConnection(toConnectionError(error))
    })
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.socket = undefined
      if (this.connecting) return
      this.unexpectedClose()
    })
  }

  private handleEnvelope(value: unknown): void {
    if (!isRecord(value)) throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'Browser host frame must be an object')
    if (Object.hasOwn(value, 'method')) {
      if (Object.hasOwn(value, 'id')) {
        const rawRequest = validateRequest(value)
        const request = getMethodDefinition(rawRequest.method) === undefined
          ? rawRequest
          : validateMethodRequest(rawRequest.method as MethodName, value)
        if (request.method === 'policy.revoke') {
          this.callbacks.onNotification?.(request.method, request.params.data)
          this.write({
            jsonrpc: '2.0', id: request.id,
            result: { v: PROTOCOL_VERSION, data: { policyVersion: this.policyVersion } },
          })
          return
        }
        this.write({
          jsonrpc: '2.0', id: request.id,
          error: { code: ERROR_CODES.POLICY_DENIED, message: safeHostMessage(ERROR_CODES.POLICY_DENIED), retryable: false },
        })
        return
      }
      const rawNotification = validateNotification(value)
      const notification = getMethodDefinition(rawNotification.method) === undefined
        ? rawNotification
        : validateMethodNotification(rawNotification.method as MethodName, value)
      if (notification.params.connectionId !== this.connectionId) {
        throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'Browser host notification connection id does not match')
      }
      if (notification.method === PING_METHOD) {
        this.lastPongAt = Date.now()
        this.write({
          jsonrpc: '2.0', method: PONG_METHOD,
          params: { v: PROTOCOL_VERSION, connectionId: notification.params.connectionId, data: {} },
        })
        return
      }
      if (notification.method === PONG_METHOD) {
        this.lastPongAt = Date.now()
        return
      }
      this.callbacks.onNotification?.(notification.method, notification.params.data)
      return
    }
    const rawResponse = validateResponse(value)
    const pending = this.pending.get(rawResponse.id)
    if (pending === undefined) return
    const response = getMethodDefinition(pending.method) === undefined
      ? rawResponse
      : validateMethodResponse(pending.method as MethodName, value)
    if (response.error !== undefined) {
      this.settlePending(response.id, new BrowserBridgeError(response.error.code, safeHostMessage(response.error.code), response.error.details))
      return
    }
    if (pending.method === PING_METHOD || pending.method === PONG_METHOD) this.lastPongAt = Date.now()
    this.settlePending(response.id, undefined, response.result?.data)
  }

  private startHeartbeat(): void {
    this.clearHeartbeat()
    const interval = this.limits?.heartbeatIntervalMs ?? this.config.heartbeatIntervalMs
    const timeout = this.limits?.heartbeatTimeoutMs ?? this.config.heartbeatTimeoutMs
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'ready') return
      if (Date.now() - this.lastPongAt > timeout) {
        this.failConnection(new BrowserBridgeError(ERROR_CODES.HEARTBEAT_TIMEOUT, safeHostMessage(ERROR_CODES.HEARTBEAT_TIMEOUT)))
        return
      }
      void this.request(PING_METHOD, {}, { deadlineMs: timeout }).catch(error => {
        this.failConnection(toConnectionError(error))
      })
    }, interval)
    this.heartbeatTimer.unref()
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = undefined
  }

  private unexpectedClose(): void {
    if (this.closing) return
    const error = new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, safeHostMessage(ERROR_CODES.CONNECTION_LOST))
    this.state = 'reconnecting'
    this.connectionId = undefined
    this.limits = undefined
    this.clearHeartbeat()
    this.rejectPending(error)
    this.callbacks.onDisconnect?.()
    this.scheduleReconnect()
  }

  private failConnection(error: BrowserBridgeError): void {
    if (this.closing || (this.state === 'reconnecting' && this.socket === undefined)) return
    const socket = this.socket
    this.socket = undefined
    this.clearHeartbeat()
    this.rejectPending(error)
    socket?.destroy()
    if (!this.connecting) {
      this.state = 'reconnecting'
      this.connectionId = undefined
      this.limits = undefined
      this.callbacks.onDisconnect?.()
      this.scheduleReconnect()
    }
  }

  private settlePending(id: string, error?: unknown, value?: unknown): void {
    const pending = this.pending.get(id)
    if (pending === undefined) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (error !== undefined) pending.reject(error)
    else pending.resolve(value)
  }

  private rejectPending(error: unknown): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  private write(value: unknown, socket = this.socket): void {
    if (socket === undefined || socket.destroyed) throw new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, 'The native browser host socket is closed')
    socket.write(encodeFrame(value))
  }
}

function validateLimits(value: unknown): ProtocolLimits {
  const limits = exactKeys(value, [
    'maxFrameBytes', 'maxTabsPerSession', 'maxSnapshotNodes', 'maxSnapshotChars', 'maxAssetBytes',
    'heartbeatIntervalMs', 'heartbeatTimeoutMs',
  ])
  const result: ProtocolLimits = {
    maxFrameBytes: integerValue(limits.maxFrameBytes, 'limits.maxFrameBytes', 1, MAX_FRAME_BYTES),
    maxTabsPerSession: integerValue(limits.maxTabsPerSession, 'limits.maxTabsPerSession', 1, 1024),
    maxSnapshotNodes: integerValue(limits.maxSnapshotNodes, 'limits.maxSnapshotNodes', 1, 10_000),
    maxSnapshotChars: integerValue(limits.maxSnapshotChars, 'limits.maxSnapshotChars', 1, 1_000_000),
    maxAssetBytes: integerValue(limits.maxAssetBytes, 'limits.maxAssetBytes', 1),
    heartbeatIntervalMs: integerValue(limits.heartbeatIntervalMs, 'limits.heartbeatIntervalMs', 1),
    heartbeatTimeoutMs: integerValue(limits.heartbeatTimeoutMs, 'limits.heartbeatTimeoutMs', 1),
  }
  if (result.heartbeatTimeoutMs <= result.heartbeatIntervalMs) {
    throw new BrowserBridgeError(ERROR_CODES.INVALID_MESSAGE, 'The native browser host heartbeat limits are invalid')
  }
  return result
}

function toConnectionError(error: unknown): BrowserBridgeError {
  if (error instanceof BrowserBridgeError) return error
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
      return new BrowserBridgeError(ERROR_CODES.HOST_UNAVAILABLE, safeHostMessage(ERROR_CODES.HOST_UNAVAILABLE), undefined, { cause: error })
    }
    return new BrowserBridgeError(error.code, safeHostMessage(error.code), undefined, { cause: error })
  }
  return new BrowserBridgeError(ERROR_CODES.CONNECTION_LOST, 'The native browser host connection failed', undefined, { cause: error })
}
