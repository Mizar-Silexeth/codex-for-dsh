import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { WebSocketConnection, encodeServerText, websocketAccept } from '../src/websocket.js'

class FakeSocket extends EventEmitter {
  constructor() {
    super()
    this.writes = []
    this.writableLength = 0
    this.destroyed = false
    this.writableEnded = false
  }
  write(buffer) {
    this.writes.push(Buffer.from(buffer))
    return true
  }
  end() { this.writableEnded = true }
  destroy() { this.destroyed = true }
}

function maskedText(text) {
  const payload = Buffer.from(text, 'utf8')
  const mask = Buffer.from([1, 2, 3, 4])
  const header = Buffer.alloc(2 + 4 + payload.length)
  header[0] = 0x81
  header[1] = 0x80 | payload.length
  mask.copy(header, 2)
  for (let index = 0; index < payload.length; index += 1) header[6 + index] = payload[index] ^ mask[index % 4]
  return header
}

test('WebSocket accept hash matches RFC 6455', () => {
  assert.equal(websocketAccept('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
})

test('server text frames are unmasked and length-prefixed correctly', () => {
  const frame = encodeServerText('hello')
  assert.equal(frame[0], 0x81)
  assert.equal(frame[1], 5)
  assert.equal(frame.subarray(2).toString('utf8'), 'hello')
})

test('WebSocket connection decodes masked client text and answers ping', () => {
  const socket = new FakeSocket()
  const messages = []
  const ws = new WebSocketConnection(socket, { onMessage: text => messages.push(text) })
  ws.handleData(maskedText('hello'))
  assert.deepEqual(messages, ['hello'])
  const ping = Buffer.alloc(10)
  ping[0] = 0x89
  ping[1] = 0x80 | 4
  ping.set([1, 2, 3, 4], 2)
  ping.set([5 ^ 1, 6 ^ 2, 7 ^ 3, 8 ^ 4], 6)
  ws.handleData(ping)
  assert.equal(socket.writes.at(-1)[0], 0x8a)
  ws.close()
})

test('WebSocket connection rejects unmasked client frames', () => {
  const socket = new FakeSocket()
  const ws = new WebSocketConnection(socket, {})
  const frame = Buffer.from([0x81, 5, ...Buffer.from('hello')])
  ws.handleData(frame)
  assert.equal(socket.destroyed, true)
})
