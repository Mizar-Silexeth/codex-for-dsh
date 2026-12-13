export class BridgeError extends Error {
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
    this.retryable = Boolean(options.retryable)
    if (options.details !== undefined) this.details = options.details
  }

  toProtocolError() {
    const error = { code: this.code, message: this.message, retryable: this.retryable }
    if (this.details !== undefined) error.details = this.details
    return error
  }
}

export function asBridgeError(error, fallbackCode = 'INTERNAL') {
  if (error instanceof BridgeError) return error
  if (error && typeof error.code === 'string' && typeof error.message === 'string') {
    return new BridgeError(error.code, error.message, { retryable: Boolean(error.retryable), details: error.details })
  }
  return new BridgeError(fallbackCode, error instanceof Error ? error.message : 'Unexpected browser bridge error')
}
