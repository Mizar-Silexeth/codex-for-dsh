export const MAX_JSON_DEPTH = 128;
export class JsonValueError extends Error {
    code = 'INVALID_MESSAGE';
    constructor(message) {
        super(message);
        this.name = 'JsonValueError';
    }
}
function isPlainObject(value) {
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}
/**
 * Reject values whose JSON representation would silently lose information.
 * JSON.stringify normally turns NaN into null, drops undefined object fields,
 * invokes toJSON, and ignores symbols; none of those behaviours are safe for
 * an authenticated control protocol.
 */
export function assertJsonValue(value, path = '$', ancestors = new Set()) {
    if (value === null)
        return;
    switch (typeof value) {
        case 'string':
        case 'boolean':
            return;
        case 'number':
            if (!Number.isFinite(value))
                throw new JsonValueError(`${path} must be a finite number`);
            if (Object.is(value, -0))
                throw new JsonValueError(`${path} must not be negative zero`);
            if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
                throw new JsonValueError(`${path} must be a lossless safe integer`);
            }
            return;
        case 'object':
            break;
        default:
            throw new JsonValueError(`${path} is not a JSON value`);
    }
    const object = value;
    if (ancestors.has(object))
        throw new JsonValueError(`${path} contains a cycle`);
    if (ancestors.size >= MAX_JSON_DEPTH)
        throw new JsonValueError(`${path} exceeds maximum depth`);
    ancestors.add(object);
    try {
        if (Array.isArray(value)) {
            const keys = Reflect.ownKeys(value);
            for (const key of keys) {
                if (key === 'length')
                    continue;
                if (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key)) {
                    throw new JsonValueError(`${path} contains a non-index array property`);
                }
            }
            for (let index = 0; index < value.length; index += 1) {
                if (!Object.hasOwn(value, index))
                    throw new JsonValueError(`${path}[${index}] is a sparse array hole`);
                const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
                if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                    throw new JsonValueError(`${path}[${index}] is not a plain JSON value`);
                }
                assertJsonValue(descriptor.value, `${path}[${index}]`, ancestors);
            }
            return;
        }
        if (!isPlainObject(object))
            throw new JsonValueError(`${path} must be a plain JSON object`);
        const names = Object.getOwnPropertyNames(object);
        if (names.length !== Object.keys(object).length) {
            throw new JsonValueError(`${path} contains a non-enumerable property`);
        }
        if (Object.getOwnPropertySymbols(object).length > 0) {
            throw new JsonValueError(`${path} contains a symbol property`);
        }
        for (const key of names) {
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
                throw new JsonValueError(`${path}.${key} is not a plain JSON value`);
            }
            assertJsonValue(descriptor.value, `${path}.${key}`, ancestors);
        }
    }
    finally {
        ancestors.delete(object);
    }
}
export function stringifyStrictJson(value) {
    assertJsonValue(value);
    const json = JSON.stringify(value);
    if (json === undefined)
        throw new JsonValueError('Value is not JSON serializable');
    return json;
}
class StrictJsonParser {
    index = 0;
    text;
    constructor(text) {
        this.text = text;
    }
    parse() {
        this.skipWhitespace();
        const value = this.parseValue(0);
        this.skipWhitespace();
        if (this.index !== this.text.length)
            this.fail('Unexpected trailing content');
        return value;
    }
    parseValue(depth) {
        if (depth > MAX_JSON_DEPTH)
            this.fail('Maximum nesting depth exceeded');
        this.skipWhitespace();
        const character = this.text[this.index];
        if (character === '{')
            return this.parseObject(depth);
        if (character === '[')
            return this.parseArray(depth);
        if (character === '"')
            return this.parseString();
        if (character === '-' || (character !== undefined && character >= '0' && character <= '9')) {
            return this.parseNumber();
        }
        if (this.text.startsWith('true', this.index)) {
            this.index += 4;
            return true;
        }
        if (this.text.startsWith('false', this.index)) {
            this.index += 5;
            return false;
        }
        if (this.text.startsWith('null', this.index)) {
            this.index += 4;
            return null;
        }
        this.fail('Expected a JSON value');
    }
    parseObject(depth) {
        this.index += 1;
        this.skipWhitespace();
        const result = {};
        if (this.text[this.index] === '}') {
            this.index += 1;
            return result;
        }
        while (true) {
            this.skipWhitespace();
            if (this.text[this.index] !== '"')
                this.fail('Expected an object key');
            const key = this.parseString();
            if (Object.hasOwn(result, key))
                this.fail(`Duplicate object key ${JSON.stringify(key)}`);
            this.skipWhitespace();
            if (this.text[this.index] !== ':')
                this.fail('Expected a colon after object key');
            this.index += 1;
            const value = this.parseValue(depth + 1);
            Object.defineProperty(result, key, {
                value,
                enumerable: true,
                configurable: true,
                writable: true,
            });
            this.skipWhitespace();
            const separator = this.text[this.index];
            if (separator === '}') {
                this.index += 1;
                return result;
            }
            if (separator !== ',')
                this.fail('Expected a comma or closing brace');
            this.index += 1;
        }
    }
    parseArray(depth) {
        this.index += 1;
        this.skipWhitespace();
        const result = [];
        if (this.text[this.index] === ']') {
            this.index += 1;
            return result;
        }
        while (true) {
            result.push(this.parseValue(depth + 1));
            this.skipWhitespace();
            const separator = this.text[this.index];
            if (separator === ']') {
                this.index += 1;
                return result;
            }
            if (separator !== ',')
                this.fail('Expected a comma or closing bracket');
            this.index += 1;
        }
    }
    parseString() {
        const start = this.index;
        this.index += 1;
        while (this.index < this.text.length) {
            const character = this.text[this.index];
            if (character === '"') {
                this.index += 1;
                const slice = this.text.slice(start, this.index);
                try {
                    return JSON.parse(slice);
                }
                catch {
                    this.fail('Invalid JSON string');
                }
            }
            if (character === '\\') {
                this.index += 2;
                continue;
            }
            if (character.charCodeAt(0) < 0x20)
                this.fail('Unescaped control character in string');
            this.index += 1;
        }
        this.fail('Unterminated JSON string');
    }
    parseNumber() {
        const rest = this.text.slice(this.index);
        const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
        if (!match)
            this.fail('Invalid JSON number');
        const token = match[0];
        this.index += token.length;
        const value = Number(token);
        if (!Number.isFinite(value))
            this.fail('JSON number is not finite');
        if (Object.is(value, -0))
            this.fail('JSON number must not be negative zero');
        if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
            this.fail('JSON number is not a lossless safe integer');
        }
        return value;
    }
    skipWhitespace() {
        while (this.index < this.text.length) {
            const character = this.text[this.index];
            if (character !== ' ' && character !== '\t' && character !== '\n' && character !== '\r')
                return;
            this.index += 1;
        }
    }
    fail(message) {
        throw new JsonValueError(`${message} at offset ${this.index}`);
    }
}
export function parseStrictJson(text) {
    return new StrictJsonParser(text).parse();
}
