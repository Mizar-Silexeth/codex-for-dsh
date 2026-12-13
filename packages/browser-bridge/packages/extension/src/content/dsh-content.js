;(() => {
  'use strict'

  const MARKER = '__dshBrowserBridgeContentInstance'
  const OVERLAY_ID = 'dsh-browser-bridge-overlay'
  const MAX_NODES = 200
  const MAX_CHARS = 20_000
  const MAX_TEXT = 160
  const previous = globalThis[MARKER]
  if (previous && typeof previous.destroy === 'function') previous.destroy()

  const state = {
    leaseId: null,
    fence: null,
    snapshotId: null,
    refs: new Map(),
    focusToken: null,
    focusElement: null,
    observer: null,
    overlayHost: null,
    destroyed: false,
  }

  const credentialPattern = /(password|passwd|passphrase|otp|one[- ]?time|token|secret|credential|username|user[- ]?name|email|e[- ]?mail|phone|mobile|sms|login)/i
  const interactiveTags = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'option'])
  const semanticTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'label', 'img', 'li', 'td', 'th', 'p'])
  const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'EMBED'])

  function normalizeText(value, max = MAX_TEXT) {
    if (typeof value !== 'string') return ''
    const text = value.replace(/\s+/g, ' ').trim()
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
  }

  function secureToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  }

  function isCredential(element) {
    const type = String(element.getAttribute('type') || '').toLowerCase()
    if (type === 'password' || type === 'hidden') return true
    const autocomplete = String(element.getAttribute('autocomplete') || '').toLowerCase()
    if (autocomplete && autocomplete !== 'off' && credentialPattern.test(autocomplete)) return true
    const haystack = [
      element.getAttribute('name'),
      element.getAttribute('id'),
      element.getAttribute('placeholder'),
      element.getAttribute('aria-label'),
      element.getAttribute('label'),
    ].filter(Boolean).join(' ')
    return credentialPattern.test(haystack)
  }

  function isVisible(element) {
    if (!(element instanceof Element)) return false
    if (element.id === OVERLAY_ID || element.closest(`#${OVERLAY_ID}`)) return false
    if (element.getAttribute('aria-hidden') === 'true' || element.hasAttribute('hidden')) return false
    if (element.tagName === 'INPUT' && String(element.getAttribute('type') || '').toLowerCase() === 'hidden') return false
    const style = getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false
    if (Number(style.opacity) <= 0.01 || style.pointerEvents === 'none') return false
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
  }

  function roleFor(element) {
    const explicit = element.getAttribute('role')
    if (explicit) return normalizeText(explicit, 80)
    const tag = element.tagName.toLowerCase()
    if (tag === 'a' && element.hasAttribute('href')) return 'link'
    if (tag === 'button') return 'button'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'select') return 'combobox'
    if (tag === 'option') return 'option'
    if (tag === 'summary') return 'button'
    if (tag === 'input') {
      const type = String(element.getAttribute('type') || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'submit' || type === 'button' || type === 'reset') return 'button'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    if (element.isContentEditable) return 'textbox'
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'img') return 'img'
    if (tag === 'li') return 'listitem'
    if (tag === 'td' || tag === 'th') return 'cell'
    if (tag === 'p') return 'paragraph'
    return 'generic'
  }

  function accessibleName(element, credential) {
    if (credential) return '<redacted>'
    const labelledBy = element.getAttribute('aria-labelledby')
    if (labelledBy) {
      const label = labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ')
      if (normalizeText(label)) return normalizeText(label)
    }
    const ariaLabel = normalizeText(element.getAttribute('aria-label'))
    if (ariaLabel) return ariaLabel
    const alt = normalizeText(element.getAttribute('alt'))
    if (alt) return alt
    const placeholder = normalizeText(element.getAttribute('placeholder'))
    if (placeholder) return placeholder
    const title = normalizeText(element.getAttribute('title'))
    if (title) return title
    if (element.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(String(element.getAttribute('type') || '').toLowerCase())) {
      return normalizeText(element.value)
    }
    return normalizeText(element.innerText || element.textContent || '')
  }

  function attributesFor(element, credential) {
    const attributes = {}
    const allowed = ['role', 'type', 'disabled', 'checked', 'readonly', 'required', 'selected', 'expanded', 'aria-disabled']
    for (const key of allowed) {
      if (credential && /type|name|id|placeholder|aria-label|label|autocomplete/i.test(key)) continue
      const value = element.getAttribute(key)
      if (value !== null) attributes[key] = normalizeText(value)
    }
    return attributes
  }

  function shouldInclude(element, role) {
    if (interactiveTags.has(element.tagName.toLowerCase()) || element.hasAttribute('role') || element.isContentEditable) return true
    if (semanticTags.has(element.tagName.toLowerCase()) && role !== 'generic') return true
    return false
  }

  function snapshot() {
    const nodes = []
    const refs = new Map()
    let chars = 0
    let sequence = 0
    const visit = root => {
      for (const element of root.children || []) {
        if (state.destroyed || nodes.length >= MAX_NODES || chars >= MAX_CHARS) return
        if (!(element instanceof Element) || skipTags.has(element.tagName) || !isVisible(element)) continue
        const role = roleFor(element)
        if (shouldInclude(element, role)) {
          const credential = isCredential(element)
          const name = accessibleName(element, credential)
          const rect = element.getBoundingClientRect()
          const nodeId = `dom-${++sequence}`
          const node = {
            nodeId,
            role,
            name,
            attributes: attributesFor(element, credential),
            bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            frameId: '0',
            credential,
          }
          const cost = nodeId.length + role.length + name.length + 48
          if (chars + cost <= MAX_CHARS) {
            nodes.push(node)
            refs.set(nodeId, element)
            chars += cost
          }
        }
        if (element.shadowRoot) visit(element.shadowRoot)
        visit(element)
      }
    }
    if (document.documentElement) visit(document.documentElement)
    state.refs = refs
    state.snapshotId = secureToken()
    return { snapshotId: state.snapshotId, nodes, truncated: nodes.length >= MAX_NODES || chars >= MAX_CHARS }
  }

  function resolveNode(nodeId) {
    const element = state.refs.get(nodeId)
    if (!element || !element.isConnected) return { found: false }
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const rect = element.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    const hit = document.elementFromPoint(x, y)
    const rootHost = element.getRootNode?.()?.host
    const hitOk = hit === element || element.contains(hit) || hit === rootHost || Boolean(element.shadowRoot && element.shadowRoot.contains(hit))
    return {
      found: true,
      bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      center: { x, y },
      hitOk,
      focusable: element.matches('input, textarea, select, button, a[href], [tabindex], [contenteditable="true"]'),
    }
  }

  function invalidateFocus(reason) {
    if (!state.focusToken) return
    const token = state.focusToken
    state.focusToken = null
    state.focusElement = null
    if (state.observer) state.observer.disconnect()
    state.observer = null
    chrome.runtime.sendMessage({ type: 'dsh.content.focusLost', leaseId: state.leaseId, fence: state.fence, token, reason }).catch(() => {})
  }

  function watchFocus(element) {
    invalidateFocus('replaced')
    state.focusElement = element
    state.focusToken = secureToken()
    element.addEventListener('blur', () => invalidateFocus('blur'), { once: true })
    window.addEventListener('pagehide', () => invalidateFocus('pagehide'), { once: true })
    state.observer = new MutationObserver(() => {
      if (!element.isConnected) invalidateFocus('removed')
    })
    state.observer.observe(document.documentElement, { childList: true, subtree: true })
    return state.focusToken
  }

  function focusNode(nodeId) {
    const resolved = resolveNode(nodeId)
    if (!resolved.found || !resolved.focusable) return { found: resolved.found, focusable: false }
    const element = state.refs.get(nodeId)
    element.focus({ preventScroll: true })
    const focused = document.activeElement === element || element.contains(document.activeElement)
    if (!focused) return { found: true, focusable: true, focused: false }
    return { found: true, focusable: true, focused: true, token: watchFocus(element) }
  }

  function createOverlay() {
    if (state.overlayHost) return
    const host = document.createElement('div')
    host.id = OVERLAY_ID
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;all:initial;'
    const shadow = host.attachShadow({ mode: 'closed' })
    const style = document.createElement('style')
    style.textContent = ':host{all:initial}.wrap{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:#151a18;color:#f4f1e8;border:1px solid #d8ff72;border-radius:10px;padding:10px 12px;box-shadow:0 12px 40px rgba(0,0,0,.28);display:flex;gap:12px;align-items:center}.dot{width:7px;height:7px;border-radius:50%;background:#d8ff72;box-shadow:0 0 12px #d8ff72}button{all:unset;cursor:pointer;color:#151a18;background:#d8ff72;padding:5px 8px;border-radius:6px;font:inherit}'
    const wrap = document.createElement('div')
    wrap.className = 'wrap'
    const dot = document.createElement('span')
    dot.className = 'dot'
    const label = document.createElement('span')
    label.textContent = 'DSH 正在控制此标签'
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '停止'
    button.addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'dsh.content.stopControl', leaseId: state.leaseId, fence: state.fence }).catch(() => {})
      destroy()
    })
    wrap.append(dot, label, button)
    shadow.append(style, wrap)
    document.documentElement.append(host)
    state.overlayHost = host
  }

  function destroy() {
    if (state.destroyed) return
    state.destroyed = true
    invalidateFocus('destroyed')
    state.refs.clear()
    if (state.overlayHost) state.overlayHost.remove()
    state.overlayHost = null
    if (globalThis[MARKER] === api) delete globalThis[MARKER]
  }

  function authorized(message) {
    return message && typeof message === 'object'
      && typeof message.leaseId === 'string'
      && Number.isSafeInteger(message.fence)
      && message.leaseId === state.leaseId
      && message.fence === state.fence
  }

  function result(requestId, ok, data, error) {
    return { type: 'dsh.content.result', requestId, ok, ...(ok ? { data } : { error }) }
  }

  const api = {
    destroy,
    snapshot: () => snapshot(),
  }
  globalThis[MARKER] = api

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object' || sender.id !== chrome.runtime.id) return false
    if (message.type === 'dsh.content.ping') {
      if (typeof message.leaseId !== 'string' || !Number.isSafeInteger(message.fence)) return false
      if (state.leaseId !== message.leaseId || state.fence !== message.fence) {
        invalidateFocus('lease-changed')
        state.leaseId = message.leaseId
        state.fence = message.fence
        state.refs.clear()
        state.snapshotId = null
      }
      createOverlay()
      sendResponse(result(message.requestId, true, { pong: true, snapshotId: state.snapshotId }))
      return false
    }
    if (!authorized(message)) {
      sendResponse(result(message.requestId, false, undefined, { code: 'LEASE_EXPIRED', message: 'Content instance is stale', retryable: false }))
      return false
    }
    if (message.type === 'dsh.content.snapshot') {
      sendResponse(result(message.requestId, true, snapshot()))
      return false
    }
    if (message.type === 'dsh.content.resolveNode') {
      sendResponse(result(message.requestId, true, resolveNode(String(message.nodeId || ''))))
      return false
    }
    if (message.type === 'dsh.content.focusNode') {
      sendResponse(result(message.requestId, true, focusNode(String(message.nodeId || ''))))
      return false
    }
    if (message.type === 'dsh.content.focusStatus') {
      sendResponse(result(message.requestId, true, {
        focused: Boolean(state.focusElement && document.activeElement === state.focusElement),
        token: state.focusToken,
      }))
      return false
    }
    if (message.type === 'dsh.content.viewport') {
      sendResponse(result(message.requestId, true, { width: innerWidth, height: innerHeight }))
      return false
    }
    if (message.type === 'dsh.content.captureSelection') {
      const selection = String(window.getSelection()?.toString() || '')
      const text = normalizeText(selection, 20_000)
      sendResponse(result(message.requestId, true, { text, truncated: selection.length > text.length }))
      return false
    }
    if (message.type === 'dsh.content.stopControl') {
      sendResponse(result(message.requestId, true, { stopped: true }))
      destroy()
      return false
    }
    return false
  })
})()
