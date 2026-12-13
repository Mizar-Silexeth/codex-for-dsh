import { ERROR_CODES, MAX_BUFFERED_FRAME_BYTES, MAX_FRAME_BYTES, MAX_FRAME_HEADER_BYTES, } from './core.js';
import { JsonValueError, parseStrictJson, stringifyStrictJson } from './json.js';
export class FrameError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'FrameError';
        this.code = code;
    }
}
function isLittleEndianPlatform() {
    return new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
}
function resolveLittleEndian(byteOrder) {
    if (byteOrder === 'little')
        return true;
    if (byteOrder === 'big')
        return false;
    return isLittleEndianPlatform();
}
function validLimit(value) {
    return Number.isSafeInteger(value) && value >= MAX_FRAME_HEADER_BYTES && value <= MAX_BUFFERED_FRAME_BYTES;
}
export function encodeFrameBytes(value, byteOrder = 'little') {
    let json;
    try {
        json = stringifyStrictJson(value);
    }
    catch (error) {
        if (error instanceof JsonValueError)
            throw new FrameError(ERROR_CODES.INVALID_MESSAGE, error.message);
        throw error;
    }
    const body = new TextEncoder().encode(json);
    if (body.length > MAX_FRAME_BYTES)
        throw new FrameError(ERROR_CODES.FRAME_TOO_LARGE, 'Frame exceeds 8 MiB');
    const frame = new Uint8Array(MAX_FRAME_HEADER_BYTES + body.length);
    new DataView(frame.buffer).setUint32(0, body.length, resolveLittleEndian(byteOrder));
    frame.set(body, MAX_FRAME_HEADER_BYTES);
    return frame;
}
export class FrameDecoder {
    buffer = new Uint8Array(0);
    failure = null;
    littleEndian;
    maxChunkBytes;
    maxBufferedBytes;
    constructor(options = {}) {
        this.littleEndian = resolveLittleEndian(options.byteOrder ?? 'little');
        this.maxChunkBytes = options.maxChunkBytes ?? MAX_BUFFERED_FRAME_BYTES;
        this.maxBufferedBytes = options.maxBufferedBytes ?? MAX_BUFFERED_FRAME_BYTES;
        if (!validLimit(this.maxChunkBytes) || !validLimit(this.maxBufferedBytes)) {
            throw new FrameError(ERROR_CODES.INPUT_TOO_LARGE, 'Decoder limits must be within the hard frame budget');
        }
    }
    push(chunk) {
        if (this.failure)
            throw this.failure;
        if (!(chunk instanceof Uint8Array)) {
            throw this.fail(new FrameError(ERROR_CODES.INVALID_MESSAGE, 'Frame chunks must be bytes'));
        }
        if (chunk.byteLength > this.maxChunkBytes) {
            throw this.fail(new FrameError(ERROR_CODES.INPUT_TOO_LARGE, 'Chunk exceeds the input memory limit'));
        }
        if (this.buffer.byteLength + chunk.byteLength > this.maxBufferedBytes) {
            throw this.fail(new FrameError(ERROR_CODES.INPUT_TOO_LARGE, 'Buffered input exceeds the memory limit'));
        }
        const input = new Uint8Array(chunk);
        if (this.buffer.byteLength === 0) {
            this.buffer = input;
        }
        else if (input.byteLength > 0) {
            const combined = new Uint8Array(this.buffer.byteLength + input.byteLength);
            combined.set(this.buffer, 0);
            combined.set(input, this.buffer.byteLength);
            this.buffer = combined;
        }
        try {
            const values = [];
            while (this.buffer.byteLength >= MAX_FRAME_HEADER_BYTES) {
                const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
                const length = view.getUint32(0, this.littleEndian);
                if (length > MAX_FRAME_BYTES)
                    throw new FrameError(ERROR_CODES.FRAME_TOO_LARGE, 'Frame exceeds 8 MiB');
                if (this.buffer.byteLength < MAX_FRAME_HEADER_BYTES + length)
                    break;
                const body = this.buffer.subarray(MAX_FRAME_HEADER_BYTES, MAX_FRAME_HEADER_BYTES + length);
                this.buffer = this.buffer.slice(MAX_FRAME_HEADER_BYTES + length);
                try {
                    const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
                    const value = parseStrictJson(text);
                    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
                        throw new FrameError(ERROR_CODES.INVALID_MESSAGE, 'Frame must be a JSON object');
                    }
                    values.push(value);
                }
                catch (error) {
                    if (error instanceof FrameError)
                        throw error;
                    if (error instanceof JsonValueError)
                        throw new FrameError(ERROR_CODES.INVALID_MESSAGE, error.message);
                    throw new FrameError(ERROR_CODES.INVALID_MESSAGE, 'Frame is not valid UTF-8 JSON');
                }
            }
            return values;
        }
        catch (error) {
            const failure = error instanceof FrameError
                ? error
                : new FrameError(ERROR_CODES.INVALID_MESSAGE, 'Frame decoding failed');
            this.failure = failure;
            this.buffer = new Uint8Array(0);
            throw failure;
        }
    }
    fail(error) {
        this.failure = error;
        this.buffer = new Uint8Array(0);
        return error;
    }
}
