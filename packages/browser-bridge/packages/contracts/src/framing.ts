import {
  FrameDecoder as BrowserFrameDecoder,
  FrameError,
  encodeFrameBytes,
  type FrameByteOrder,
  type FrameDecoderOptions,
} from './framing-core.js'

export { FrameError } from './framing-core.js'
export type { FrameByteOrder, FrameDecoderOptions } from './framing-core.js'

export function encodeFrame(value: unknown, byteOrder: FrameByteOrder = 'little'): Buffer {
  return Buffer.from(encodeFrameBytes(value, byteOrder))
}

export class FrameDecoder extends BrowserFrameDecoder {
  push(chunk: Buffer | Uint8Array): unknown[] {
    return super.push(chunk)
  }
}
