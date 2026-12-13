import { BridgeError, asBridgeError } from './errors.js'
import { EXTENSION_VERSION, LIMITS, NATIVE_HOST_NAME, PROTOCOL_VERSION } from './constants.js'
import { HeartbeatTracker, nextBackoff } from './heartbeat.js'
import { makeErrorResponse, makeNotification, makeRequest, makeResponse, parseEnvelope } from './protocol.js'
import { getMethodDefinition, validateMethodRequest, validateMethodResponse } from './vendor/contracts/browser.js'
import { randomId, randomToken } from './util.js'

export class NativeMessagingClient {
  constructor({ identity, onState = () => {}, onReady = () => {}, onDisconnect = () => {}, onNotification = () => {}, onHeartbeat = () => {}, onRequest = async () => ({}) }) {
    this.identity = identity
    this.onState = onState
    this.onReady = onReady
    this.onDisconnect = onDisconnect
    this.onNotification = onNotification
    this.onHeartbeat = onHeartbeat
    this.onRequest = onRequest
    this.port = null
    this.state = 'closed'
    this.connectionId = 'pending'
    this.limits = { ...LIMITS }
    this.pending = new Map()
    this.deferred = []
    this.heartbeat = new HeartbeatTracker()
    this.heartbeatTimer = null
    this.reconnectTimer = null
    this.reconnectAttempt = 0
    this.intentionalClose = false
    this.clientNonce = randomToken(32)
  }

  setIdentity(identity) {
    this.identity = { ...this.identity, ...identity }
  }

  connect() {
    if (this.port) return
    this.intentionalClose = false
    this.setState('connecting')
    let port
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME)
    } catch (error) {
      this.setState('failed')
      this.scheduleReconnect()
      return
    }
    this.port = port
    this.connectionId = 'pending'
    port.onMessage.addListener(message => this.handleMessage(message))
    port.onDisconnect.addListener(() => {
      const lastError = chrome.runtime.lastError
      this.handleDisconnect(lastError ? new BridgeError('CONNECTION_LOST', lastError.message, { retryable: true }) : undefined)
    })
    this.setState('authenticating')
    const hello = makeRequest({
      id: randomId('hello'),
      method: 'system.hello',
      connectionId: 'pending',
      deadlineMs: 10_000,
      data: {
        role: 'chromium',
        clientNonce: this.clientNonce,
        extensionId: chrome.runtime.id,
        browser: this.identity.browser,
        browserBootId: this.identity.browserBootId,
        extensionInstanceId: this.identity.extensionInstanceId,
        protocolVersions: [PROTOCOL_VERSION],
        clientVersion: EXTENSION_VERSION,
      },
    })
    try {
      port.postMessage(hello)
    } catch (error) {
      this.handleDisconnect()
    }
  }

  setState(state) {
    if (this.state === state) return
    this.state = state
    this.onState(state, { connectionId: this.connectionId })
  }

  handleMessage(message) {
    let parsed
    try {
      parsed = parseEnvelope(message)
    } catch (error) {
      this.failPending(asBridgeError(error))
      this.handleDisconnect(asBridgeError(error))
      return
    }
    if (parsed.kind === 'response') {
      const response = parsed.value
      if (response.id.startsWith('hello-')) {
        if (response.error) {
          this.handleDisconnect(new BridgeError(response.error.code, response.error.message, {
            retryable: response.error.retryable,
            details: response.error.details,
          }))
          return
        }
        try {
          this.finishHello(validateMethodResponse('system.hello', response).result.data)
        } catch (error) {
          this.handleDisconnect(asBridgeError(error))
        }
        return
      }
      const pending = this.pending.get(response.id)
      if (!pending) return
      this.pending.delete(response.id)
      clearTimeout(pending.timer)
      if (response.error) {
        pending.reject(new BridgeError(response.error.code, response.error.message, {
          retryable: response.error.retryable,
          details: response.error.details,
        }))
      } else {
        pending.resolve(response.result.data)
      }
      return
    }
    if (parsed.kind === 'request') {
      if (this.state !== 'ready') {
        this.deferred.push(message)
        return
      }
      const request = parsed.value
      if (request.method === 'system.ping' || request.method === 'system.pong') {
        this.respond(request.id, {}, request.method)
        return
      }
      Promise.resolve()
        .then(() => this.onRequest(request))
        .then(data => this.respond(request.id, data, request.method))
        .catch(error => this.respondError(request.id, error))
      return
    }
    const notification = parsed.value
    if (notification.method === 'system.ping') {
      this.heartbeat.markPong()
      this.onHeartbeat('pong')
      this.sendNotification('system.pong', { at: Date.now() })
      return
    }
    if (notification.method === 'system.pong') {
      this.heartbeat.markPong()
      this.onHeartbeat('pong')
      return
    }
    this.onNotification(notification)
  }

  finishHello(data) {
    if (!data || typeof data.connectionId !== 'string' || data.connectionId.length === 0) {
      this.handleDisconnect()
      return
    }
    this.connectionId = data.connectionId
    if (data.limits && typeof data.limits === 'object') this.limits = { ...LIMITS, ...data.limits }
    this.reconnectAttempt = 0
    this.heartbeat.reset()
    this.setState('ready')
    this.startHeartbeat()
    this.onReady({ connectionId: this.connectionId, limits: this.limits, daemonInstanceId: data.daemonInstanceId })
    const deferred = this.deferred
    this.deferred = []
    for (const message of deferred) this.handleMessage(message)
  }

  startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      if (this.state !== 'ready') return
      const now = Date.now()
      if (this.heartbeat.hasTimedOut(now)) {
        this.handleDisconnect(new BridgeError('HEARTBEAT_TIMEOUT', 'Native host heartbeat timed out', { retryable: true }))
        return
      }
      if (this.heartbeat.shouldPing(now)) {
        this.heartbeat.markPing(now)
        this.sendNotification('system.ping', { at: now })
      }
    }, Math.min(1_000, this.limits.heartbeatIntervalMs))
  }

  stopHeartbeat() {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  sendNotification(method, data) {
    if (!this.port) return
    try {
      this.port.postMessage(makeNotification({ method, connectionId: this.connectionId, data }))
    } catch (error) {
      this.handleDisconnect(asBridgeError(error))
    }
  }

  request(method, data, options = {}) {
    if (this.state !== 'ready') {
      return Promise.reject(new BridgeError('HOST_UNAVAILABLE', 'Native host is not connected', { retryable: true }))
    }
    const id = options.id || randomId('req')
    const deadlineMs = options.deadlineMs ?? 30_000
    let envelope = makeRequest({
      id,
      method,
      connectionId: this.connectionId,
      sessionId: options.sessionId,
      turnId: options.turnId,
      callId: options.callId,
      deadlineMs,
      data,
    })
    if (getMethodDefinition(method)) envelope = validateMethodRequest(method, envelope)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BridgeError('INTERNAL', 'Native host request timed out', { retryable: false, details: { method } }))
      }, deadlineMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.port.postMessage(envelope)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(asBridgeError(error, 'CONNECTION_LOST'))
      }
    })
  }

  respond(id, data, method) {
    if (!this.port) return
    try {
      let response = makeResponse(id, data)
      if (method && getMethodDefinition(method)) response = validateMethodResponse(method, response)
      this.port.postMessage(response)
    } catch (error) {
      this.respondError(id, asBridgeError(error))
    }
  }

  respondError(id, error) {
    if (!this.port) return
    try {
      this.port.postMessage(makeErrorResponse(id, asBridgeError(error)))
    } catch (sendError) {
      this.handleDisconnect(asBridgeError(sendError))
    }
  }

  failPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  handleDisconnect(cause) {
    if (!this.port && this.state === 'closed') return
    const port = this.port
    this.port = null
    this.stopHeartbeat()
    if (port) {
      try {
        void chrome.runtime.lastError
      } catch {
        // Chrome exposes lastError only inside API callbacks; reading it is best-effort.
      }
    }
    const error = cause || new BridgeError('CONNECTION_LOST', 'Native host connection was lost', { retryable: true })
    this.failPending(error)
    this.setState('reconnecting')
    this.onDisconnect(error)
    if (!this.intentionalClose) this.scheduleReconnect()
  }

  scheduleReconnect() {
    if (this.reconnectTimer !== null || this.intentionalClose) return
    const delayMs = nextBackoff(this.reconnectAttempt)
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delayMs)
  }

  async goodbye() {
    if (this.state === 'ready') {
      try {
        this.sendNotification('system.goodbye', { at: Date.now() })
      } catch {
        // Best effort only.
      }
    }
    this.intentionalClose = true
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.stopHeartbeat()
    this.failPending(new BridgeError('CONNECTION_LOST', 'Native host client is closing'))
    const port = this.port
    this.port = null
    if (port) port.disconnect()
    this.setState('closed')
  }
}
