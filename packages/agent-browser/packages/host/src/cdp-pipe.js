import { HostError, ERROR_CODES } from './errors.js'

export const CDP_METHOD_ALLOWLIST = new Set([
  'Target.createTarget',
  'Target.createBrowserContext',
  'Target.disposeBrowserContext',
  'Target.attachToTarget',
  'Target.detachFromTarget',
  'Target.closeTarget',
  'Target.getTargetInfo',
  'Target.setAutoAttach',
  'Fetch.enable',
  'Fetch.continueRequest',
  'Fetch.continueResponse',
  'Fetch.failRequest',
  'Runtime.runIfWaitingForDebugger',
  'Runtime.evaluate',
  'Page.enable',
  'Page.disable',
  'Page.addScriptToEvaluateOnNewDocument',
  'Page.bringToFront',
  'Page.navigate',
  'Page.reload',
  'Page.getFrameTree',
  'Page.getNavigationHistory',
  'Page.navigateToHistoryEntry',
  'Page.captureScreenshot',
  'Page.startScreencast',
  'Page.stopScreencast',
  'Page.screencastFrameAck',
  'Page.setDownloadBehavior',
  'Page.setInterceptFileChooserDialog',
  'Page.handleJavaScriptDialog',
  'Runtime.enable',
  'DOM.enable',
  'DOM.getDocument',
  'DOM.querySelectorAll',
  'DOM.describeNode',
  'DOM.getBoxModel',
  'DOM.focus',
  'DOM.scrollIntoViewIfNeeded',
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.setFocusEmulationEnabled',
  'Browser.close',
])

function cdpError(method, error) {
  return new HostError(
    ERROR_CODES.CDP_ERROR,
    'The browser command failed',
    { method, cdpCode: error?.code, cdpData: error?.data, cause: error },
  )
}

function cancelledError(method) {
  return new HostError(ERROR_CODES.CANCELLED, 'Operation cancelled', { method })
}

export class CdpPipeClient {
  constructor({ input, output, onEvent, timeoutMs = 10_000, maxMessageBytes = 16 * 1024 * 1024, startupMethods = [], closeDetails = null }) {
    if (!input || !output || typeof input.write !== 'function' || typeof output.on !== 'function') {
      throw new TypeError('CdpPipeClient requires readable and writable streams')
    }
    this.input = input
    this.output = output
    this.onEvent = onEvent
    this.timeoutMs = timeoutMs
    this.maxMessageBytes = maxMessageBytes
    this.startupMethods = new Set(startupMethods)
    this.startup = true
    this.sequence = 0
    this.pending = new Map()
    this.buffer = Buffer.alloc(0)
    this.closed = false
    // R2 附着世代。事实面：`send(method, params, sessionId)` 原本只校验 closed/aborted/allowlist，
    // 不校验"这个 sessionId 还是不是当初附着的那个 target"⇒ await 期间被 detach 之后，
    // 字节仍会被写出去；而 CDP 的 sessionId 是**可回收的小整数**，写到一个已换主的 id 上
    // 就是打到别的 target。这里由管道自己在事件流上记世代，**不需要任何新调用点**（不是死代码）。
    this.attachmentGeneration = new Map()
    this.detachedSessions = new Set()
    // Who the browser was, as the launcher saw it. Attached to every transport
    // death below, because 'CDP pipe closed' with no cause cannot be triaged.
    this.closeDetails = closeDetails
    this.onData = chunk => this.handleChunk(chunk)
    this.onError = error => this.closeWithError(error)
    this.onClose = () => this.closeWithError(new HostError(ERROR_CODES.CONNECTION_LOST, 'CDP pipe closed'))
    output.on('data', this.onData)
    output.on('error', this.onError)
    output.on('close', this.onClose)
    input.on('error', this.onError)
  }

  /** 记下一次附着：同一 sessionId 再次附着 ⇒ 世代 +1（旧世代当场失效）。 */
  markSessionAttached(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null
    this.attachmentGeneration.set(sessionId, (this.attachmentGeneration.get(sessionId) ?? 0) + 1)
    this.detachedSessions.delete(sessionId)
    return this.attachmentGeneration.get(sessionId)
  }

  /** 记下一次 detach：此后打到该 sessionId 的命令一律 fail fast，不落字节。 */
  markSessionDetached(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return
    this.detachedSessions.add(sessionId)
    if (!this.attachmentGeneration.has(sessionId)) this.attachmentGeneration.set(sessionId, 0)
    for (const entry of this.pending.values()) {
      if (entry.sessionId === sessionId) {
        this.pending.delete(entry.id)
        entry.reject(new HostError(ERROR_CODES.CDP_ERROR, 'CDP session is no longer attached', { method: entry.method, sessionId }))
      }
    }
  }

  /** 世代是否仍是当初那一次附着（附着身份在异步 hop 之后的重验尺）。 */
  assertAttachmentCurrent(sessionId, generation) {
    if (typeof sessionId !== 'string' || !sessionId) return true
    if (this.detachedSessions.has(sessionId)) return false
    return generation === undefined || generation === null || this.attachmentGeneration.get(sessionId) === generation
  }

  send(method, params = {}, sessionId, signal, { attachmentGeneration } = {}) {
    if (this.closed) return Promise.reject(this.withLaunchCause(new HostError(ERROR_CODES.CONNECTION_LOST, 'CDP pipe is closed')))
    if (signal?.aborted) return Promise.reject(cancelledError(method))
    const startupAllowed = this.startup && this.startupMethods.has(method)
    if (!CDP_METHOD_ALLOWLIST.has(method) && !startupAllowed) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, 'CDP method is not allowlisted', { method }))
    }
    // R2：附着身份必须在**落字节之前**再判一次。detach 之后仍往外写 = 打到已换身份的 session。
    if (typeof sessionId === 'string' && sessionId && this.detachedSessions.has(sessionId)) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, 'CDP session is no longer attached', { method, sessionId }))
    }
    if (attachmentGeneration !== undefined && attachmentGeneration !== null
      && this.attachmentGeneration.get(sessionId) !== attachmentGeneration) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, 'CDP session attachment changed', {
        method, sessionId, expected: attachmentGeneration, actual: this.attachmentGeneration.get(sessionId) ?? null,
      }))
    }
    const id = ++this.sequence
    const message = { id, method, params, ...(sessionId ? { sessionId } : {}) }
    const payload = Buffer.from(`${JSON.stringify(message)}\0`, 'utf8')
    if (payload.length > this.maxMessageBytes) {
      return Promise.reject(new HostError(ERROR_CODES.CDP_ERROR, 'CDP request exceeds the pipe budget', { method }))
    }
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const settle = (callback, value) => {
        if (settled) return
        settled = true
        cleanup()
        callback(value)
      }
      const onAbort = () => settle(reject, cancelledError(method))
      const entry = {
        resolve: value => settle(resolve, value),
        reject: error => settle(reject, error),
        method,
        sessionId,
      }
      timer = setTimeout(() => {
        this.pending.delete(id)
        entry.reject(this.withLaunchCause(new HostError(ERROR_CODES.CDP_ERROR, 'CDP command timed out', { method })))
      }, this.timeoutMs)
      // The timeout timer must stay REF'd while a request is in flight: an
      // unref'd timer is the sole resolution source for this promise, so a
      // process that is otherwise idle would drain the event loop and either
      // exit (Node <=22) or leave the caller hanging with the command never
      // honestly reporting CDP_ERROR. The timer is cleared on every settle
      // path (resolve/reject/abort/close), so it can never outlive the call.
      this.pending.set(id, entry)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      try {
        this.input.write(payload, error => {
          if (error) {
            this.pending.delete(id)
            entry.reject(this.withLaunchCause(cdpError(method, error)))
          }
        })
      } catch (error) {
        this.pending.delete(id)
        entry.reject(this.withLaunchCause(cdpError(method, error)))
      }
    })
  }

  handleChunk(chunk) {
    if (this.closed) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (this.buffer.length + bytes.length > this.maxMessageBytes + 4) {
      this.closeWithError(new HostError(ERROR_CODES.CDP_ERROR, 'CDP pipe message exceeds the pipe budget'))
      return
    }
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes])
    while (!this.closed) {
      const index = this.buffer.indexOf(0)
      if (index < 0) break
      if (index > this.maxMessageBytes) {
        this.closeWithError(new HostError(ERROR_CODES.CDP_ERROR, 'CDP pipe message exceeds the pipe budget'))
        return
      }
      const body = this.buffer.subarray(0, index)
      this.buffer = this.buffer.subarray(index + 1)
      if (body.length === 0) continue
      let message
      try {
        message = JSON.parse(body.toString('utf8'))
      } catch (error) {
        this.closeWithError(new HostError(ERROR_CODES.CDP_ERROR, 'CDP pipe returned invalid JSON', { cause: error }))
        return
      }
      this.handleMessage(message)
    }
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object') return
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) entry.reject(cdpError(entry.method, message.error))
      else {
        // 显式 attach 的 sessionId 走的是**响应**而非事件（自附着 child target 才走 attachedToTarget 事件），
        // 两条都要记账，否则世代表只覆盖一半的附着。
        if (entry.method === 'Target.attachToTarget' && typeof message.result?.sessionId === 'string') {
          this.markSessionAttached(message.result.sessionId)
        }
        entry.resolve(message.result)
      }
      return
    }
    if (typeof message.method === 'string') {
      // R2 的世代由事件流自己喂：管道看见 attach/detach 就记账，不需要任何调用方配合。
      // 只观察**入站的 target 级事件**，不改任何行为、不拦任何事件，`onEvent` 照常收到全部。
      if (message.method === 'Target.detachedFromTarget') {
        this.markSessionDetached(message.params?.sessionId)
      } else if (message.method === 'Target.attachedToTarget') {
        this.markSessionAttached(message.params?.sessionId)
      }
      try {
        this.onEvent?.(message)
      } catch (error) {
        this.closeWithError(error)
      }
    }
  }

  /** Attach the launch snapshot to a transport error. Never throws, never
   *  replaces what is already there, and stays silent when no launcher context
   *  was supplied (so a plain pipe keeps its original error shape). */
  withLaunchCause(error) {
    if (!error || !this.closeDetails) return error
    let startup
    try {
      startup = typeof this.closeDetails === 'function' ? this.closeDetails() : this.closeDetails
    } catch {
      return error
    }
    if (!startup) return error
    if (error.details && error.details.startup === undefined) {
      try {
        error.details = { ...error.details, startup }
      } catch { /* a frozen error object is not worth failing the read for */ }
    } else if (!error.details) {
      try {
        error.details = { startup }
      } catch { /* ignore */ }
    }
    return error
  }

  closeWithError(error) {
    if (this.closed) return
    error = this.withLaunchCause(error)
    this.closed = true
    this.output.off('data', this.onData)
    this.output.off('error', this.onError)
    this.output.off('close', this.onClose)
    this.input.off('error', this.onError)
    for (const entry of this.pending.values()) entry.reject(error)
    this.pending.clear()
    this.buffer = Buffer.alloc(0)
  }

  completeStartup() {
    this.startup = false
    this.startupMethods.clear()
  }

  close() {
    this.closeWithError(new HostError(ERROR_CODES.CONNECTION_LOST, 'CDP pipe closed'))
  }
}
