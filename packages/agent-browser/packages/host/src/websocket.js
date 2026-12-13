import { createHash } from 'node:crypto'
import { HostError, ERROR_CODES, fail } from './errors.js'
import { MAX_CLIENT_MESSAGE_BYTES, MAX_WS_BUFFERED_BYTES } from './protocol.js'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export function websocketAccept(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/u.test(key)) {
    fail(ERROR_CODES.INVALID_ARGUMENT, 'Invalid Sec-WebSocket-Key')
  }
  return createHash('sha1').update(`${key}${WS_GUID}`).digest('base64')
}

export function encodeServerText(text) {
  const payload = Buffer.from(text, 'utf8')
  return encodeServerFrame(0x1, payload)
}

export function encodeServerFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length <= 0xffff) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

function xorMask(payload, mask) {
  const result = Buffer.allocUnsafe(payload.length)
  for (let index = 0; index < payload.length; index += 1) {
    result[index] = payload[index] ^ mask[index % 4]
  }
  return result
}

export class WebSocketConnection {
  constructor(socket, { onMessage, onClose, maxMessageBytes = MAX_CLIENT_MESSAGE_BYTES } = {}) {
    this.socket = socket
    this.onMessage = onMessage
    this.onClose = onClose
    this.maxMessageBytes = maxMessageBytes
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    this.fragmentBytes = 0
    this.fragmentOpcode = undefined
    this.closed = false
    this.onData = chunk => this.handleData(chunk)
    this.onSocketClose = () => this.close()
    this.onSocketError = () => this.close()
    socket.on('data', this.onData)
    socket.once('close', this.onSocketClose)
    socket.once('error', this.onSocketError)
  }

  handleData(chunk) {
    if (this.closed) return
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes])
    while (!this.closed && this.buffer.length >= 2) {
      const first = this.buffer[0]
      const second = this.buffer[1]
      const fin = (first & 0x80) !== 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.buffer.length < 4) return
        length = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.buffer.length < 10) return
        const big = this.buffer.readBigUInt64BE(2)
        if (big > BigInt(this.maxMessageBytes)) {
          this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, 'WebSocket message is too large'))
          return
        }
        length = Number(big)
        offset = 10
      }
      if (length > this.maxMessageBytes) {
        this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, 'WebSocket message is too large'))
        return
      }
      if (!masked) {
        this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, 'Client WebSocket frames must be masked'))
        return
      }
      if (this.buffer.length < offset + 4 + length) return
      const mask = this.buffer.subarray(offset, offset + 4)
      const payload = xorMask(this.buffer.subarray(offset + 4, offset + 4 + length), mask)
      this.buffer = this.buffer.subarray(offset + 4 + length)
      this.handleFrame(fin, opcode, payload)
    }
  }

  handleFrame(fin, opcode, payload) {
    if (opcode === 0x8) {
      this.sendFrame(0x8, payload.subarray(0, 125))
      this.socket.end()
      this.close()
      return
    }
    if (opcode === 0x9) {
      this.sendFrame(0xA, payload)
      return
    }
    if (opcode === 0xA) return
    if (opcode === 0x0) {
      if (this.fragmentOpcode === undefined) {
        this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, 'Unexpected continuation frame'))
        return
      }
      this.fragments.push(payload)
      this.fragmentBytes += payload.length
      if (this.fragmentBytes > this.maxMessageBytes) {
        this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, 'Fragmented WebSocket message is too large'))
        return
      }
      if (!fin) return
      const message = Buffer.concat(this.fragments, this.fragmentBytes)
      const messageOpcode = this.fragmentOpcode
      this.fragments = []
      this.fragmentBytes = 0
      this.fragmentOpcode = undefined
      this.deliver(messageOpcode, message)
      return
    }
    if (opcode !== 0x1 && opcode !== 0x2) {
      this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, `Unsupported WebSocket opcode: ${opcode}`))
      return
    }
    if (!fin) {
      this.fragmentOpcode = opcode
      this.fragments = [payload]
      this.fragmentBytes = payload.length
      return
    }
    this.deliver(opcode, payload)
  }

  deliver(opcode, payload) {
    if (opcode !== 0x1) {
      this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, 'Only text WebSocket messages are supported'))
      return
    }
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(payload)
    } catch {
      this.closeWithError(new HostError(ERROR_CODES.INVALID_ARGUMENT, 'WebSocket text is not valid UTF-8'))
      return
    }
    try {
      this.onMessage?.(text)
    } catch (error) {
      this.closeWithError(error)
    }
  }

  sendText(text) {
    if (this.closed) return false
    if (this.socket.destroyed || this.socket.writableEnded) {
      this.close()
      return false
    }
    if ((this.socket.writableLength ?? 0) > MAX_WS_BUFFERED_BYTES) {
      this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, 'WebSocket send buffer exceeded'))
      return false
    }
    this.socket.write(encodeServerText(text))
    return true
  }

  sendFrame(opcode, payload) {
    if (this.closed) return false
    if ((this.socket.writableLength ?? 0) > MAX_WS_BUFFERED_BYTES) {
      this.closeWithError(new HostError(ERROR_CODES.SLOW_CLIENT, 'WebSocket send buffer exceeded'))
      return false
    }
    this.socket.write(encodeServerFrame(opcode, payload))
    return true
  }

  closeWithError(error) {
    if (this.closed) return
    try {
      this.sendFrame(0x8, Buffer.from(String(error?.code ?? ERROR_CODES.INTERNAL).slice(0, 123)))
    } catch {
      // Ignore close-frame failures; the socket is already unusable.
    }
    this.socket.destroy?.()
    this.close()
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.socket.off('data', this.onData)
    this.socket.off('close', this.onSocketClose)
    this.socket.off('error', this.onSocketError)
    this.buffer = Buffer.alloc(0)
    this.fragments = []
    try {
      this.onClose?.()
    } catch {
      // Close callbacks must not escape the transport.
    }
  }
}
