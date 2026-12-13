import test from 'node:test'
import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import { CdpPipeClient } from '../src/cdp-pipe.js'
import { ERROR_CODES } from '../src/errors.js'

function fixture() {
  const input = new PassThrough()
  const output = new PassThrough()
  const events = []
  const client = new CdpPipeClient({ input, output, onEvent: event => events.push(event), timeoutMs: 100 })
  return { input, output, events, client }
}

test('CDP pipe sends null-terminated JSON and resolves matching responses', async () => {
  const { input, output, client } = fixture()
  const pending = client.send('Target.createTarget', { url: 'about:blank' })
  const raw = input.read().toString('utf8')
  assert.ok(raw.endsWith('\0'))
  const request = JSON.parse(raw.slice(0, -1))
  assert.equal(request.method, 'Target.createTarget')
  output.write(`${JSON.stringify({ id: request.id, result: { targetId: 't1' } })}\0`)
  assert.deepEqual(await pending, { targetId: 't1' })
  client.close()
})

test('CDP pipe handles sticky and fragmented messages plus events', async () => {
  const { input, output, events, client } = fixture()
  const pending = client.send('Page.enable', {}, 'cdp-1')
  const raw = input.read()
  const request = JSON.parse(raw.subarray(0, raw.length - 1).toString('utf8'))
  const frame = Buffer.from(`${JSON.stringify({ id: request.id, result: {} })}\0${JSON.stringify({ method: 'Page.loadEventFired', params: { timestamp: 1 } })}\0`)
  output.write(frame.subarray(0, 5))
  output.write(frame.subarray(5))
  await pending
  assert.equal(events[0].method, 'Page.loadEventFired')
  client.close()
})

test('CDP pipe rejects non-allowlisted methods and times out', async () => {
  const { client } = fixture()
  await assert.rejects(client.send('Runtime.evaluate', { expression: '1' }), { code: ERROR_CODES.CDP_ERROR })
  await assert.rejects(client.send('Page.enable'), { code: ERROR_CODES.CDP_ERROR })
  client.close()
})

test('CDP pipe rejects all pending calls after close', async () => {
  const { client } = fixture()
  const pending = client.send('Page.enable')
  client.close()
  await assert.rejects(pending, { code: ERROR_CODES.CONNECTION_LOST })
})

test('CDP pipe startup-only methods are rejected after startup completes', async () => {
  const input = new PassThrough()
  const output = new PassThrough()
  const client = new CdpPipeClient({
    input,
    output,
    timeoutMs: 100,
    startupMethods: ['Browser.getVersion', 'Browser.getBrowserCommandLine'],
  })
  const pending = client.send('Browser.getVersion')
  const raw = input.read().toString('utf8')
  const request = JSON.parse(raw.slice(0, -1))
  output.write(`${JSON.stringify({ id: request.id, result: { product: 'Chrome' } })}\0`)
  assert.deepEqual(await pending, { product: 'Chrome' })
  client.completeStartup()
  await assert.rejects(client.send('Browser.getVersion'), { code: ERROR_CODES.CDP_ERROR })
  client.close()
})
