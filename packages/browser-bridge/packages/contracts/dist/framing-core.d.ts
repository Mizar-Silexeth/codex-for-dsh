export type FrameByteOrder = 'little' | 'big' | 'native';
export interface FrameDecoderOptions {
    byteOrder?: FrameByteOrder;
    maxChunkBytes?: number;
    maxBufferedBytes?: number;
}
export declare class FrameError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export declare function encodeFrameBytes(value: unknown, byteOrder?: FrameByteOrder): Uint8Array;
export declare class FrameDecoder {
    private buffer;
    private failure;
    private readonly littleEndian;
    private readonly maxChunkBytes;
    private readonly maxBufferedBytes;
    constructor(options?: FrameDecoderOptions);
    push(chunk: Uint8Array): unknown[];
    private fail;
}
