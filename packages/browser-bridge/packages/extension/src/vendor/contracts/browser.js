// Browser-safe entry point. This module and its transitive imports must not use Node globals.
export * from './core.js';
export { FrameDecoder, FrameError, encodeFrameBytes, } from './framing-core.js';
export { encodeFrameBytes as encodeFrame } from './framing-core.js';
