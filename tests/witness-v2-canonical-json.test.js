import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeWitnessV2Value,
  parseCanonicalWitnessV2Json,
} from "../node/witness-v2-canonical-json.js";

const parse = (value) => parseCanonicalWitnessV2Json(Buffer.from(value, "utf8"));

test("parses canonical UTF-8 JSON and returns its typed JSON value", () => {
  const bytes = Buffer.from('{"a":[true,null,7],"z":"hello"}', "utf8");
  assert.deepEqual(parseCanonicalWitnessV2Json(bytes), { a: [true, null, 7], z: "hello" });
});

test("parses canonical escaped strings and Unicode scalar pairs", () => {
  const value = { text: 'quote " slash \\\\ newline\\n', astral: "😀" };
  const bytes = canonicalizeWitnessV2Value(value);
  assert.deepEqual(parseCanonicalWitnessV2Json(bytes), value);
});

test("uses JavaScript UTF-16 code-unit ordering for object keys", () => {
  const value = { "\u{10000}": 1, "\uE000": 2, "a": 3 };
  assert.equal(
    canonicalizeWitnessV2Value(value).toString("utf8"),
    '{"a":3,"𐀀":1,"":2}',
  );
});

test("rejects duplicate keys at every object depth before object construction", () => {
  assert.throws(() => parse('{"outer":{"same":1,"same":2}}'),
    (error) => error.message === "WITNESS_V2_DUPLICATE_JSON_KEY");
});

test("rejects invalid UTF-8 and a UTF-8 byte-order mark", () => {
  assert.throws(() => parseCanonicalWitnessV2Json(Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0xff, 0x7d])),
    (error) => error.message === "WITNESS_V2_UTF8_INVALID");
  assert.throws(() => parseCanonicalWitnessV2Json(Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0x7d])),
    (error) => error.message === "WITNESS_V2_BOM_FORBIDDEN");
});

test("rejects non-canonical whitespace, member order, and alternate number spellings", () => {
  for (const input of ['{ "a":1}', '{"b":2,"a":1}', '{"a":1.0}', '{"a":1e0}']) {
    assert.throws(() => parse(input),
      (error) => error.message === "WITNESS_V2_UNSAFE_INTEGER" ||
        error.message === "WITNESS_V2_NON_CANONICAL_BYTES");
  }
});

test("rejects unsafe integers, fractions, exponent notation, and negative zero", () => {
  for (const input of ['9007199254740992', '1.5', '1e2', '-0']) {
    assert.throws(() => parse(input));
  }
  assert.throws(() => canonicalizeWitnessV2Value(-0),
    (error) => error.message === "WITNESS_V2_UNSAFE_INTEGER");
});

test("rejects unpaired surrogate escapes in values and keys", () => {
  assert.throws(() => parse('"\\uD800"'),
    (error) => error.message === "WITNESS_V2_UNPAIRED_SURROGATE");
  assert.throws(() => parse('{"\\uDC00":1}'),
    (error) => error.message === "WITNESS_V2_UNPAIRED_SURROGATE");
  assert.throws(() => canonicalizeWitnessV2Value("\uD800"),
    (error) => error.message === "WITNESS_V2_UNPAIRED_SURROGATE");
  assert.throws(() => parseCanonicalWitnessV2Json("\uD800"),
    (error) => error.message === "WITNESS_V2_UNPAIRED_SURROGATE");
});

test("safely preserves special object member names without prototype mutation", () => {
  const value = parse('{"__proto__":{"polluted":true},"constructor":1}');
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(Object.hasOwn(value, "__proto__"), true);
  assert.equal({}.polluted, undefined);
});

test("requires a top-level object and rejects sparse or extended arrays", () => {
  assert.throws(() => parse('[1,2]'),
    (error) => error.message === "WITNESS_V2_TOP_LEVEL_OBJECT_REQUIRED");
  const sparse = [];
  sparse.length = 1;
  assert.throws(() => canonicalizeWitnessV2Value(sparse),
    (error) => error.message === "WITNESS_V2_UNSUPPORTED_VALUE");
  const extended = [1];
  extended.extra = true;
  assert.throws(() => canonicalizeWitnessV2Value(extended),
    (error) => error.message === "WITNESS_V2_UNSUPPORTED_VALUE");
  const hidden = [1];
  Object.defineProperty(hidden, "hidden", { value: 2, enumerable: false });
  assert.throws(() => canonicalizeWitnessV2Value(hidden),
    (error) => error.message === "WITNESS_V2_UNSUPPORTED_VALUE");
  const accessor = {};
  Object.defineProperty(accessor, "value", { get() { return 1; }, enumerable: true });
  assert.throws(() => canonicalizeWitnessV2Value(accessor),
    (error) => error.message === "WITNESS_V2_UNSUPPORTED_VALUE");
});

test("rejects malformed JSON and non-byte input", () => {
  for (const input of ['{"a":}', '[1,]', '{"a":1', '"unterminated']) {
    assert.throws(() => parse(input));
  }
  assert.throws(() => parseCanonicalWitnessV2Json({}),
    (error) => error.message === "WITNESS_V2_INPUT_BYTES_REQUIRED");
});
