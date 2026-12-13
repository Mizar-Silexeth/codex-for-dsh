import test from 'node:test'
import assert from 'node:assert/strict'
import { buildChromiumArgs } from '../src/chromium.js'

test('Chromium launch args isolate the macOS keychain', () => {
  const args = buildChromiumArgs()
  assert.ok(args.includes('--password-store=basic'), 'basic password store must be explicit')
  assert.ok(args.includes('--use-mock-keychain'), 'mock keychain must be explicit')
  assert.ok(!args.includes('--no-sandbox'), 'sandbox must remain enabled')
  assert.ok(!args.some(arg => arg.startsWith('--remote-debugging-port')), 'TCP debugging must stay disabled')
})

test('Chromium launch args force loopback WebSocket/HTTP traffic through the per-Session proxy', () => {
  const args = buildChromiumArgs({ proxyServer: '127.0.0.1:43210' })
  assert.ok(args.includes('--proxy-server=127.0.0.1:43210'))
  assert.ok(args.includes('--proxy-bypass-list=<-loopback>'))
  assert.ok(args.includes('--disable-quic'))
  assert.ok(args.includes('--force-webrtc-ip-handling-policy=disable_non_proxied_udp'))
  assert.ok(!args.includes('--no-sandbox'))
  assert.ok(!args.some(arg => arg.startsWith('--remote-debugging-port')))
})

test('Chromium launch args reject a non-loopback proxy server', () => {
  assert.throws(() => buildChromiumArgs({ proxyServer: 'http://proxy.invalid:8080' }))
})
