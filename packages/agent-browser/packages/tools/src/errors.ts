import { HarnessError } from '@deepseek-ai/dsh-llm'

export const AGENT_BROWSER_ERROR_CODES = {
  UNAVAILABLE: 'AGENT_BROWSER_UNAVAILABLE',
  INVALID: 'AGENT_BROWSER_INVALID',
  STALE: 'AGENT_BROWSER_STALE',
  DENIED: 'AGENT_BROWSER_DENIED',
  APPROVAL_REQUIRED: 'AGENT_BROWSER_APPROVAL_REQUIRED',
  APPROVAL_DENIED: 'AGENT_BROWSER_APPROVAL_DENIED',
  ATTACHMENT_FAILED: 'AGENT_BROWSER_ATTACHMENT_FAILED',
  HOST_FAILED: 'AGENT_BROWSER_HOST_FAILED',
} as const

export class AgentBrowserError extends HarnessError {
  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'AgentBrowserError'
  }
}

export function toAgentBrowserError(error: unknown): AgentBrowserError {
  if (error instanceof AgentBrowserError) return error
  if (error instanceof Error && typeof (error as Error & { code?: unknown }).code === 'string') {
    const code = (error as Error & { code: string }).code
    return new AgentBrowserError(code, `Agent browser operation failed (${code})`, { cause: error })
  }
  return new AgentBrowserError(AGENT_BROWSER_ERROR_CODES.HOST_FAILED, 'Agent browser internal error', { cause: error })
}
