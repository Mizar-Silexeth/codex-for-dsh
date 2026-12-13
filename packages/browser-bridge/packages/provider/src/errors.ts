import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ERROR_CODES, type ErrorCode } from 'dsh-browser-contracts'

/** Stable provider error carrying a protocol-safe code and optional cause. */
export class BrowserBridgeError extends HarnessError {
  readonly details?: Record<string, unknown>

  constructor(code: ErrorCode | string, message: string, details?: Record<string, unknown>, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'BrowserBridgeError'
    if (details !== undefined) this.details = details
  }
}

/** Normalize unknown failures without echoing untrusted host text into model context. */
export function toBridgeError(error: unknown): BrowserBridgeError {
  if (error instanceof BrowserBridgeError) return error
  if (error instanceof Error && error.name === 'AbortError') {
    return new BrowserBridgeError(ERROR_CODES.CANCELLED, 'Browser operation was cancelled', undefined, { cause: error })
  }
  if (error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string') {
    const code = (error as Error & { code: string }).code
    return new BrowserBridgeError(code, `Browser operation failed (${code})`, undefined, { cause: error })
  }
  return new BrowserBridgeError(ERROR_CODES.INTERNAL, 'Browser provider internal error', undefined, { cause: error })
}
