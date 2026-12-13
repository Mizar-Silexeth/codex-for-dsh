import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('service worker identity exposes the browser family to native hello', () => {
  const source = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8')
  assert.match(source, /const family = detectBrowserFamily\(\)/)
  assert.match(source, /browser:\s*family/)
  assert.match(source, /params\.deadlineMs <= 0/)
})

test('native client sends a concrete browser family in system.hello', async () => {
  let hello
  globalThis.chrome = {
    runtime: {
      id: 'test-extension-id',
      connectNative: () => ({
        onMessage: { addListener() {} },
        onDisconnect: { addListener() {} },
        postMessage(message) { hello = message },
      }),
    },
  }
  const { NativeMessagingClient } = await import('../src/native-client.js')
  const client = new NativeMessagingClient({
    identity: { browser: 'chrome', browserBootId: 'boot-test', extensionInstanceId: 'instance-test' },
  })
  client.connect()
  assert.equal(hello.method, 'system.hello')
  assert.equal(hello.params.data.browser, 'chrome')
  assert.equal(hello.params.data.extensionId, 'test-extension-id')
})

test('native client defers host requests until welcome sets the connection identity', async () => {
  let handled = 0
  globalThis.chrome = {
    runtime: {
      id: 'test-extension-id',
      connectNative: () => ({
        onMessage: { addListener() {} },
        onDisconnect: { addListener() {} },
        postMessage() {},
      }),
    },
  }
  const { NativeMessagingClient } = await import('../src/native-client.js')
  const client = new NativeMessagingClient({
    identity: { browser: 'chrome', browserBootId: 'boot-test', extensionInstanceId: 'instance-test' },
    onRequest: async () => { handled += 1; return {} },
  })
  client.state = 'authenticating'
  client.handleMessage({
    jsonrpc: '2.0', id: 'policy-sync', method: 'policy.get',
    params: { v: 'dsh.browser/1', connectionId: 'conn-test', data: {} },
  })
  assert.equal(handled, 0)
  client.finishHello({ connectionId: 'conn-test', daemonInstanceId: 'daemon-test', limits: {} })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(handled, 1)
  client.stopHeartbeat()
})

test('hello response is processed even without a pending request entry', async () => {
  globalThis.chrome = {
    runtime: {
      id: 'test-extension-id',
      connectNative: () => ({
        onMessage: { addListener() {} },
        onDisconnect: { addListener() {} },
        postMessage() {},
      }),
    },
  }
  const { NativeMessagingClient } = await import('../src/native-client.js')
  const client = new NativeMessagingClient({
    identity: { browser: 'chrome', browserBootId: 'boot-test', extensionInstanceId: 'instance-test' },
  })
  let welcome
  client.finishHello = data => { welcome = data }
  client.state = 'authenticating'
  client.handleMessage({
    jsonrpc: '2.0', id: 'hello-test',
    result: {
      v: 'dsh.browser/1',
      data: {
        connectionId: 'conn-test', daemonInstanceId: 'daemon-test',
        serverNonce: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', policyVersion: 1,
        limits: {
          maxFrameBytes: 8388608, maxTabsPerSession: 8, maxSnapshotNodes: 200,
          maxSnapshotChars: 20000, maxAssetBytes: 33554432,
          heartbeatIntervalMs: 2000, heartbeatTimeoutMs: 6000,
        },
      },
    },
  })
  assert.equal(welcome.connectionId, 'conn-test')
})
