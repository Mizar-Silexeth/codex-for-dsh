import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  FrameDecoder,
  FrameError,
  MAX_FRAME_BYTES,
  encodeFrame,
} from '../src/index.ts'

function rawFrame(body) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(buffer.length, 0)
  return Buffer.concat([header, buffer])
}

function expectFrameError(callback, code) {
  assert.throws(callback, error => {
    assert.ok(error instanceof FrameError)
    assert.equal(error.code, code)
    return true
  })
}

test('encodeFrame and FrameDecoder round-trip a JSON object', () => {
  const value = { jsonrpc: '2.0', id: 'req-1', nested: { ok: true } }
  const frame = encodeFrame(value)
  assert.equal(frame.readUInt32LE(0), frame.length - 4)
  assert.deepEqual(new FrameDecoder().push(frame), [value])
})

test('decoder handles sticky packets in one chunk', () => {
  const first = { id: '1' }
  const second = { id: '2' }
  const decoder = new FrameDecoder()
  assert.deepEqual(decoder.push(Buffer.concat([encodeFrame(first), encodeFrame(second)])), [first, second])
})

test('decoder handles fragmented headers and bodies', () => {
  const value = { id: 'fragmented', text: 'hello 世界' }
  const frame = encodeFrame(value)
  const decoder = new FrameDecoder()
  const output = []
  for (const byte of frame) output.push(...decoder.push(Buffer.from([byte])))
  assert.deepEqual(output, [value])
})

test('decoder preserves a partial trailing frame after complete frames', () => {
  const first = encodeFrame({ id: '1' })
  const second = encodeFrame({ id: '2' })
  const decoder = new FrameDecoder()
  assert.deepEqual(decoder.push(Buffer.concat([first, second.subarray(0, 3)])), [{ id: '1' }])
  assert.deepEqual(decoder.push(second.subarray(3)), [{ id: '2' }])
})

test('declared oversize frame fails immediately from the header', () => {
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(MAX_FRAME_BYTES + 1, 0)
  const decoder = new FrameDecoder()
  expectFrameError(() => decoder.push(header), ERROR_CODES.FRAME_TOO_LARGE)
  expectFrameError(() => decoder.push(encodeFrame({ id: 'later' })), ERROR_CODES.FRAME_TOO_LARGE)
})

test('encodeFrame rejects a body larger than the frame budget', () => {
  expectFrameError(() => encodeFrame({ text: 'x'.repeat(MAX_FRAME_BYTES) }), ERROR_CODES.FRAME_TOO_LARGE)
})

test('decoder rejects duplicate keys instead of letting JSON.parse overwrite them', () => {
  const decoder = new FrameDecoder()
  expectFrameError(() => decoder.push(rawFrame('{"a":1,"a":2}')), ERROR_CODES.INVALID_MESSAGE)
})

test('decoder rejects non-lossless numbers and non-object roots', () => {
  expectFrameError(() => new FrameDecoder().push(rawFrame('{"n":9007199254740992}')), ERROR_CODES.INVALID_MESSAGE)
  expectFrameError(() => new FrameDecoder().push(rawFrame('[1,2,3]')), ERROR_CODES.INVALID_MESSAGE)
  expectFrameError(() => new FrameDecoder().push(rawFrame('null')), ERROR_CODES.INVALID_MESSAGE)
})

test('decoder rejects malformed JSON and invalid UTF-8', () => {
  expectFrameError(() => new FrameDecoder().push(rawFrame('{bad')), ERROR_CODES.INVALID_MESSAGE)
  expectFrameError(() => new FrameDecoder().push(rawFrame(Buffer.from([0xff, 0xfe]))), ERROR_CODES.INVALID_MESSAGE)
})

test('strict encoder rejects values JSON.stringify would silently coerce', () => {
  expectFrameError(() => encodeFrame({ n: Number.NaN }), ERROR_CODES.INVALID_MESSAGE)
  expectFrameError(() => encodeFrame({ missing: undefined }), ERROR_CODES.INVALID_MESSAGE)
  expectFrameError(() => encodeFrame({ value: 1n }), ERROR_CODES.INVALID_MESSAGE)
  const cyclic = {}
  cyclic.self = cyclic
  expectFrameError(() => encodeFrame(cyclic), ERROR_CODES.INVALID_MESSAGE)
})
