import { BridgeError, asBridgeError } from './errors.js'
import { assertInternalCdpMethod, validateInternalCdpParams } from './cdp-policy.js'
import { assertSafeInteger } from './util.js'

export class CdpBroker {
  constructor({ onDetach = () => {}, onEvent = () => {} } = {}) {
    this.attached = new Map()
    this.onDetach = onDetach
    this.onEvent = onEvent
    chrome.debugger.onDetach.addListener((source, reason) => {
      const tabId = source?.tabId
      if (tabId === undefined) return
      this.attached.delete(tabId)
      this.onDetach(tabId, reason)
    })
    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source?.tabId
      if (tabId === undefined) return
      this.onEvent(tabId, source, method, params)
    })
  }

  isAttached(tabId) {
    return this.attached.has(tabId)
  }

  async attach(tabId) {
    assertSafeInteger(tabId, 'tabId', { min: 0 })
    if (this.attached.has(tabId)) return
    try {
      await chrome.debugger.attach({ tabId }, '1.3')
      this.attached.set(tabId, { tabId, protocol: '1.3' })
      await this.send(tabId, 'Page.enable', {})
      await this.send(tabId, 'Runtime.enable', {})
      await this.send(tabId, 'DOM.enable', {})
      await this.send(tabId, 'Accessibility.enable', {})
    } catch (error) {
      if (this.attached.has(tabId)) {
        try { await chrome.debugger.detach({ tabId }) } catch { /* best effort */ }
        this.attached.delete(tabId)
      }
      throw asBridgeError(error, 'CDP_COMMAND_FAILED')
    }
  }

  async detach(tabId) {
    if (!this.attached.has(tabId)) return
    try {
      await chrome.debugger.detach({ tabId })
    } catch (error) {
      const code = error?.message || ''
      if (!/not attached|already detached/i.test(code)) throw asBridgeError(error, 'CDP_COMMAND_FAILED')
    } finally {
      this.attached.delete(tabId)
    }
  }

  async detachAll() {
    const tabIds = [...this.attached.keys()]
    await Promise.allSettled(tabIds.map(tabId => this.detach(tabId)))
    this.attached.clear()
  }

  async send(tabId, method, params = {}) {
    assertSafeInteger(tabId, 'tabId', { min: 0 })
    assertInternalCdpMethod(method)
    validateInternalCdpParams(method, params)
    if (!this.attached.has(tabId)) throw new BridgeError('CDP_DENIED', 'Debugger is not attached to this tab')
    try {
      return await chrome.debugger.sendCommand({ tabId }, method, params)
    } catch (error) {
      throw new BridgeError('CDP_COMMAND_FAILED', error?.message || 'CDP command failed', {
        retryable: false,
        details: { method },
      })
    }
  }
}
