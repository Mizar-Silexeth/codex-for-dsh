import test from 'node:test'
import assert from 'node:assert/strict'
import { createHostContract } from '../src/proxy.js'

test('Host contract forwards URL-detail options for status and snapshot', () => {
  const calls = []
  const host = {
    status(...args) { calls.push(['status', args]); return 'status' },
    snapshot(...args) { calls.push(['snapshot', args]); return 'snapshot' },
  }
  const contract = createHostContract(host)
  const agent = { id: 'session-1' }
  const signal = new AbortController().signal
  const options = { includeUrlDetails: true }
  assert.equal(contract.status(agent, signal, options), 'status')
  assert.equal(contract.snapshot(agent, signal, options), 'snapshot')
  assert.deepEqual(calls, [
    ['status', [agent, signal, options]],
    ['snapshot', [agent, signal, options]],
  ])
})

test('Host contract exposes every method used by tools', () => {
  const calls = []
  const result = {}
  const host = {}
  for (const name of ['status', 'open', 'navigateUser', 'reveal', 'navigate', 'snapshot', 'click', 'type', 'scroll', 'press', 'screenshot', 'readAsset', 'requestUserTakeover', 'resumeAgent', 'disposeSession']) {
    host[name] = (...args) => { calls.push({ name, args }); return result }
  }
  const contract = createHostContract(host)
  const agent = { id: 'session-1' }
  const signal = new AbortController().signal
  const options = { url: 'https://example.com' }
  const args = { snapshotId: 'snapshot-1', revision: 1, fence: 1 }
  assert.equal(contract.status(agent, signal), result)
  assert.equal(contract.open(agent, options, signal), result)
  assert.equal(contract.navigateUser(agent, options.url, signal), result)
  assert.equal(contract.reveal(agent, signal), result)
  assert.equal(contract.navigate(agent, options, signal), result)
  assert.equal(contract.snapshot(agent, signal), result)
  assert.equal(contract.click(agent, args, signal), result)
  assert.equal(contract.type(agent, args, signal), result)
  assert.equal(contract.scroll(agent, args, signal), result)
  assert.equal(contract.press(agent, args, signal), result)
  assert.equal(contract.screenshot(agent, args, signal), result)
  assert.equal(contract.readAsset({ sha256: 'asset-1' }, signal), result)
  assert.equal(contract.requestUserTakeover(agent, { reason: 'user_requested' }, signal), result)
  assert.equal(contract.resumeAgent(agent, signal), result)
  assert.equal(contract.disposeSession(agent.id, signal), result)
  assert.deepEqual(calls.map(call => call.name), ['status', 'open', 'navigateUser', 'reveal', 'navigate', 'snapshot', 'click', 'type', 'scroll', 'press', 'screenshot', 'readAsset', 'requestUserTakeover', 'resumeAgent', 'disposeSession'])
  assert.deepEqual(calls[0].args, [agent, signal])
  assert.deepEqual(calls[1].args, [agent, options, signal])
  assert.deepEqual(calls[2].args, [agent, options.url, signal])
  assert.deepEqual(calls[6].args, [agent, args, signal])
  assert.deepEqual(calls[12].args, [agent, { reason: 'user_requested' }, signal])
  assert.deepEqual(calls[14].args, [agent.id, signal])
})
