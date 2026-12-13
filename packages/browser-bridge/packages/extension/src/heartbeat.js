import { LIMITS } from './constants.js'

export function nextBackoff(attempt, random = Math.random) {
  const base = Math.min(30_000, 500 * 2 ** Math.max(0, attempt))
  const jitter = base * 0.2 * (random() * 2 - 1)
  return Math.max(100, Math.round(base + jitter))
}

export class HeartbeatTracker {
  constructor({ intervalMs = LIMITS.heartbeatIntervalMs, timeoutMs = LIMITS.heartbeatTimeoutMs, now = Date.now } = {}) {
    this.intervalMs = intervalMs
    this.timeoutMs = timeoutMs
    this.now = now
    this.lastPongAt = 0
    this.lastPingAt = 0
    this.pending = false
  }

  reset(now = this.now()) {
    this.lastPongAt = now
    this.lastPingAt = now
    this.pending = false
  }

  shouldPing(now = this.now()) {
    return !this.pending && now - this.lastPingAt >= this.intervalMs
  }

  markPing(now = this.now()) {
    this.lastPingAt = now
    this.pending = true
  }

  markPong(now = this.now()) {
    this.lastPongAt = now
    this.pending = false
  }

  hasTimedOut(now = this.now()) {
    return this.pending && now - this.lastPingAt >= this.timeoutMs
  }
}
