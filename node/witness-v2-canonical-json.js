// Strict raw-byte JSON parsing and canonical encoding primitives for Witness v2.
// This module does not validate a Witness object schema, trust set, signature, or authorize signing.
import { TextDecoder } from "node:util";

const UTF8 = new TextDecoder("utf-8", { fatal: true });
function assertUnicodeScalarString(value) {
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error("WITNESS_V2_UNPAIRED_SURROGATE");
      }
      i += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error("WITNESS_V2_UNPAIRED_SURROGATE");
    }
  }
}

function canonicalString(value) {
  assertUnicodeScalarString(value);
  return JSON.stringify(value);
}

function canonicalValue(value) {
  if (value === null) return "null";
  if (typeof value === "string") return canonicalString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      throw new Error("WITNESS_V2_UNSAFE_INTEGER");
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertySymbols(value).length !== 0 ||
        Object.getOwnPropertyNames(value).length !== value.length + 1 ||
        Object.keys(value).length !== value.length) {
      throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
    }
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !Object.hasOwn(descriptor, "value")) {
        throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
      }
      items.push(canonicalValue(descriptor.value));
    }
    return "[" + items.join(",") + "]";
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    if (Object.getOwnPropertySymbols(value).length !== 0) {
      throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
    }
    const keys = Object.keys(value).sort();
    if (Object.getOwnPropertySymbols(value).length !== 0 ||
        Object.getOwnPropertyNames(value).length !== keys.length) {
      throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
    }
    for (const key of keys) {
      assertUnicodeScalarString(key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value")) {
        throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
      }
    }
    return "{" + keys.map((key) => canonicalString(key) + ":" + canonicalValue(value[key])).join(",") + "}";
  }
  throw new Error("WITNESS_V2_UNSUPPORTED_VALUE");
}

export function canonicalizeWitnessV2Value(value) {
  return Buffer.from(canonicalValue(value), "utf8");
}

class StrictJsonParser {
  constructor(source) {
    this.source = source;
    this.offset = 0;
  }

  fail(code = "WITNESS_V2_JSON_INVALID") {
    throw new Error(code);
  }

  whitespace() {
    while (this.offset < this.source.length && /[\\t\\n\\r ]/.test(this.source[this.offset])) {
      this.offset += 1;
    }
  }

  parse() {
    this.whitespace();
    const value = this.value();
    this.whitespace();
    if (this.offset !== this.source.length) this.fail();
    return value;
  }

  value() {
    const ch = this.source[this.offset];
    if (ch === "{") return this.object();
    if (ch === "[") return this.array();
    if (ch === '"') return this.string();
    if (ch === "t" && this.source.slice(this.offset, this.offset + 4) === "true") {
      this.offset += 4; return true;
    }
    if (ch === "f" && this.source.slice(this.offset, this.offset + 5) === "false") {
      this.offset += 5; return false;
    }
    if (ch === "n" && this.source.slice(this.offset, this.offset + 4) === "null") {
      this.offset += 4; return null;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) return this.number();
    this.fail();
  }

  string() {
    const start = this.offset;
    this.offset += 1;
    while (this.offset < this.source.length) {
      const ch = this.source[this.offset];
      if (ch === '"') {
        this.offset += 1;
        let value;
        try {
          value = JSON.parse(this.source.slice(start, this.offset));
        } catch {
          this.fail();
        }
        assertUnicodeScalarString(value);
        return value;
      }
      if (ch === "\\\\") {
        this.offset += 1;
        if (this.offset >= this.source.length) this.fail();
        this.offset += 1;
        continue;
      }
      if (ch.charCodeAt(0) < 0x20) this.fail();
      this.offset += 1;
    }
    this.fail();
  }

  number() {
    const rest = this.source.slice(this.offset);
    const match = /^-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(rest);
    if (!match) this.fail();
    const token = match[0];
    // The v2 encoding profile permits safe integers only, not fractions or exponents.
    if (/[.eE]/.test(token)) this.fail("WITNESS_V2_UNSAFE_INTEGER");
    const value = Number(token);
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
      this.fail("WITNESS_V2_UNSAFE_INTEGER");
    }
    this.offset += token.length;
    return value;
  }

  array() {
    this.offset += 1;
    this.whitespace();
    const result = [];
    if (this.source[this.offset] === "]") {
      this.offset += 1; return result;
    }
    while (true) {
      this.whitespace();
      result.push(this.value());
      this.whitespace();
      const ch = this.source[this.offset];
      if (ch === "]") { this.offset += 1; return result; }
      if (ch !== ",") this.fail();
      this.offset += 1;
    }
  }

  object() {
    this.offset += 1;
    this.whitespace();
    const result = {};
    const seen = new Set();
    if (this.source[this.offset] === "}") {
      this.offset += 1; return result;
    }
    while (true) {
      this.whitespace();
      if (this.source[this.offset] !== '"') this.fail();
      const key = this.string();
      if (seen.has(key)) this.fail("WITNESS_V2_DUPLICATE_JSON_KEY");
      seen.add(key);
      this.whitespace();
      if (this.source[this.offset] !== ":") this.fail();
      this.offset += 1;
      this.whitespace();
      const member = this.value();
      Object.defineProperty(result, key, {
        value: member, enumerable: true, configurable: true, writable: true,
      });
      this.whitespace();
      const ch = this.source[this.offset];
      if (ch === "}") { this.offset += 1; return result; }
      if (ch !== ",") this.fail();
      this.offset += 1;
    }
  }
}

/**
 * Parse UTF-8 JSON bytes, reject duplicate object keys and non-canonical encodings,
 * and return the parsed value. Typed Witness schemas must be validated separately.
 */
export function parseCanonicalWitnessV2Json(input) {
  let bytes;
  if (typeof input === "string") {
    assertUnicodeScalarString(input);
    bytes = Buffer.from(input, "utf8");
  } else if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    bytes = Buffer.from(input);
  } else {
    throw new TypeError("WITNESS_V2_INPUT_BYTES_REQUIRED");
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new Error("WITNESS_V2_BOM_FORBIDDEN");
  }
  let source;
  try {
    source = UTF8.decode(bytes);
  } catch {
    throw new Error("WITNESS_V2_UTF8_INVALID");
  }
  const value = new StrictJsonParser(source).parse();
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("WITNESS_V2_TOP_LEVEL_OBJECT_REQUIRED");
  }
  const canonical = canonicalizeWitnessV2Value(value);
  if (!canonical.equals(bytes)) throw new Error("WITNESS_V2_NON_CANONICAL_BYTES");
  return value;
}
