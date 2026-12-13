export declare const MAX_JSON_DEPTH = 128;
export declare class JsonValueError extends Error {
    readonly code = "INVALID_MESSAGE";
    constructor(message: string);
}
/**
 * Reject values whose JSON representation would silently lose information.
 * JSON.stringify normally turns NaN into null, drops undefined object fields,
 * invokes toJSON, and ignores symbols; none of those behaviours are safe for
 * an authenticated control protocol.
 */
export declare function assertJsonValue(value: unknown, path?: string, ancestors?: Set<object>): void;
export declare function stringifyStrictJson(value: unknown): string;
export declare function parseStrictJson(text: string): unknown;
