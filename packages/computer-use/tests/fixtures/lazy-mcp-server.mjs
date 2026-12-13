/** Minimal stdio MCP server used to prove lazy startup, reuse, and reclamation. */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [root, delayText = '0'] = process.argv.slice(2)
const delayMs = Math.max(0, Number(delayText) || 0)
const record = (event, values = {}) => appendFileSync(join(root, 'events.ndjson'), JSON.stringify({ event, pid: process.pid, ...values }) + '\n')
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
let counter = 0
record('start', { cwd: process.cwd() })
process.once('exit', () => record('exit'))
const lines = createInterface({ input: process.stdin })
lines.once('close', () => process.exit(0))
lines.on('line', line => {
  const request = JSON.parse(line)
  if (request.id === undefined) return
  switch (request.method) {
    case 'server/discover':
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Legacy fixture' } }) + '\n')
      break
    case 'initialize':
      record('initialize')
      setTimeout(() => reply(request.id, {
        protocolVersion: request.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'lazy-fixture', version: '1' },
        instructions: 'LAZY_FIXTURE_INSTRUCTION',
      }), delayMs)
      break
    case 'tools/list':
      record('tools/list')
      reply(request.id, { tools: [
        { name: 'visit', description: 'Visit the fixture page.', inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'], additionalProperties: false } },
        { name: 'disconnect', description: 'Disconnect the fixture.', inputSchema: { type: 'object', properties: {} } },
      ] })
      break
    case 'tools/call':
      record('call', { name: request.params.name, arguments: request.params.arguments })
      if (request.params.name === 'disconnect') process.exit(0)
      counter += 1
      setTimeout(() => reply(request.id, {
        content: [{ type: 'text', text: `Visit ${counter}: ${request.params.arguments.label}` }],
        structuredContent: { counter, pid: process.pid },
      }), delayMs)
      break
    case 'ping':
      reply(request.id, {})
      break
    default:
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: `Unexpected ${request.method}` } }) + '\n')
  }
})
