/** Safety guard for the opt-in computer-use bundle. */
export const name = 'codex-computer-use-guard'
export const inject = ['tools']

const DENIED = new Set([
  'mcp__playwright-mcp__browser_run_code_unsafe',
  'mcp__playwright-mcp__browser_file_upload',
])

/** Deny server-side arbitrary code execution and local file upload by default. */
export function apply(ctx) {
  ctx.effect(() => ctx.tools.guard((execution) => {
    if (DENIED.has(execution.name) || /browser_run_code.*unsafe/i.test(execution.name)) {
      return {
        reason: 'This computer-use bundle denies browser_run_code_unsafe and browser_file_upload. Use the structured browser tools instead.',
        info: { name: 'ComputerUsePolicyError', code: 'COMPUTER_USE_TOOL_DENIED' },
      }
    }
    return undefined
  }), 'codex-cu.tool-guard')
}
