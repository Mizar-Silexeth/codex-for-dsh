/** Playwright MCP provider with lazy per-Session startup and the local sandbox workaround. */
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { mountLazySessionMcp } from './lazy-mcp.js'

export const name = 'codex-cu-playwright'
export const inject = ['browserUse', 'agents', 'tools', 'systemPrompt', 'workingDirectory']

function dshRequire() {
  return createRequire(join(process.env.DSH_INSTALL_DIR ?? process.cwd(), 'package.json'))
}

function runtimePackage() {
  return dshRequire().resolve('@deepseek-ai/dsh-experimental-browser-use-runtime/package.json')
}

function playwrightPackage() {
  try {
    return fileURLToPath(import.meta.resolve('@playwright/mcp/package.json'))
  } catch {
    const stockProviderPackage = resolve(dirname(runtimePackage()), '../browser-use-playwright-mcp/package.json')
    const stockRequire = createRequire(stockProviderPackage)
    return stockRequire.resolve('@playwright/mcp/package.json')
  }
}

export function staticToolCatalog() {
  const require = createRequire(playwrightPackage())
  const { tools } = require('playwright-core/lib/coreBundle')
  return tools.filteredTools({ capabilities: [] }).map(tool => ({
    name: tool.schema.name,
    description: tool.schema.description ?? '',
    // Playwright's Zod conversion keeps a non-enumerable `~standard` field on
    // the generated root. DSH accepts only lossless plain JSON schemas, so
    // project it through JSON before registering it on an agent scope.
    inputSchema: JSON.parse(JSON.stringify(tool.schema.inputSchema.toJSONSchema())),
  }))
}

function validateLazyConfig(config) {
  for (const [key, minimum] of [
    ['idleTimeoutMs', 1_000],
    ['maxConcurrent', 1],
    ['startupTimeoutMs', 1_000],
    ['closeTimeoutMs', 1_000],
    ['toolCallTimeoutMs', 1],
  ]) {
    if (config[key] !== undefined && (!Number.isSafeInteger(config[key]) || config[key] < minimum)) {
      throw new Error(`${key} must be an integer >= ${minimum}`)
    }
  }
}

/** Mount static browser tools now; start each Session's MCP server on first use. */
export async function apply(ctx, config) {
  const runtimeEntry = dshRequire().resolve('@deepseek-ai/dsh-experimental-browser-use-runtime/mcp')
  const { validateBrowserMcpConfig } = await import(pathToFileURL(runtimeEntry).href)
  validateBrowserMcpConfig(config)
  validateLazyConfig(config)

  const cli = join(dirname(playwrightPackage()), 'cli.js')
  const env = Object.fromEntries(Object.keys(process.env)
    .filter(key => key.toUpperCase().startsWith('PLAYWRIGHT_MCP_'))
    .map(key => [key, '']))
  const args = [cli, '--browser', 'chromium', '--no-sandbox']
  if (config.mode === 'attach') {
    args.push('--cdp-endpoint', config.endpoint)
  } else {
    args.push('--isolated')
    if (config.headless) args.push('--headless')
    if (config.executablePath !== undefined) args.push('--executable-path', config.executablePath)
  }

  await mountLazySessionMcp(ctx, {
    name: 'playwright-mcp',
    command: process.execPath,
    args,
    env,
    idleTimeoutMs: config.idleTimeoutMs,
    maxConcurrent: config.maxConcurrent,
    startupTimeoutMs: config.startupTimeoutMs,
    closeTimeoutMs: config.closeTimeoutMs,
    toolCallTimeoutMs: config.toolCallTimeoutMs,
    tools: staticToolCatalog(),
  })
}
