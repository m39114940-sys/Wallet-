import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeTlvEnrollment, decodeTlvEnrollment } from "../tools/enrollment-envelope-prototype/node/tlv.js";

const fixture = JSON.parse(readFileSync(new URL("../tools/enrollment-envelope-prototype/vectors/tlv-v1.json", import.meta.url), "utf8"));
const expected = Buffer.from(fixture.goldenHex, "hex");

test("TLV fixture matches the committed golden bytes exactly", () => {
  const encoded = encodeTlvEnrollment(fixture.fields);
  assert.deepEqual(encoded, expected);
  assert.deepEqual(decodeTlvEnrollment(expected), fixture.fields);
  assert.deepEqual(encodeTlvEnrollment(decodeTlvEnrollment(expected)), expected);
});

test("TLV decoder rejects bad magic, version, and schema/frame mismatch", () => {
  const magic = Buffer.from(expected);
  magic[0] ^= 1;
  assert.throws(() => decodeTlvEnrollment(magic), { code: "TLV_VERSION_OR_MAGIC_INVALID" });
  const version = Buffer.from(expected);
  version[4] = 2;
  assert.throws(() => decodeTlvEnrollment(version), { code: "TLV_VERSION_OR_MAGIC_INVALID" });
  const schema = Buffer.from(expected);
  const tag1Start = 5;
  const tag2Start = tag1Start + 3 + schema.readUInt16BE(tag1Start + 1);
  schema[tag2Start + 4] = 2;
  assert.throws(() => decodeTlvEnrollment(schema));
});

test("TLV decoder rejects duplicate, unknown, reordered, truncated, and trailing fields", () => {
  const firstLength = expected.readUInt16BE(6);
  const firstEnd = 8 + firstLength;
  const first = expected.subarray(5, firstEnd);
  const duplicate = Buffer.concat([expected.subarray(0, firstEnd), first, expected.subarray(firstEnd)]);
  assert.throws(() => decodeTlvEnrollment(duplicate), { code: "TLV_TAG_ORDER_OR_UNKNOWN" });
  const unknown = Buffer.from(expected);
  unknown[5] = 99;
  assert.throws(() => decodeTlvEnrollment(unknown), { code: "TLV_TAG_ORDER_OR_UNKNOWN" });
  const reordered = Buffer.from(expected);
  reordered[5] = 2;
  assert.throws(() => decodeTlvEnrollment(reordered), { code: "TLV_TAG_ORDER_OR_UNKNOWN" });
  assert.throws(() => decodeTlvEnrollment(expected.subarray(0, -1)), { code: "TLV_TRUNCATED" });
  assert.throws(() => decodeTlvEnrollment(Buffer.concat([expected, Buffer.from([0])])), { code: "TLV_TRAILING_BYTES" });
});

test("TLV encoder rejects rotation under the enrollment-only domain", () => {
  assert.throws(() => encodeTlvEnrollment({ ...fixture.fields, operation: "ROTATE" }), { code: "TLV_SCHEMA_INVALID" });
});

test("TLV encoder rejects unsupported key algorithms and encodings", () => {
  const keyRecords = [{ ...fixture.fields.keyRecords[0], algorithmId: 2 }];
  assert.throws(() => encodeTlvEnrollment({ ...fixture.fields, keyRecords }), { code: "TLV_KEY_RECORD_INVALID" });
});

test("TLV encoder rejects malformed key order, duplicate algorithms, and invalid epoch", () => {
  const records = fixture.fields.keyRecords;
  assert.throws(() => encodeTlvEnrollment({ ...fixture.fields, keyRecords: [...records, records[0]] }), { code: "TLV_KEY_RECORD_INVALID" });
  assert.throws(() => encodeTlvEnrollment({ ...fixture.fields, keyEpoch: "01" }), { code: "TLV_INTEGER_INVALID" });
  assert.throws(() => encodeTlvEnrollment({ ...fixture.fields, keyEpoch: "18446744073709551616" }), { code: "TLV_INTEGER_INVALID" });
});

test("TLV decoder rejects invalid nested key lengths and oversized envelopes", () => {
  const malformed = Buffer.from(expected);
  let offset = 5;
  for (let tag = 1; tag <= 10; tag++) offset += 3 + malformed.readUInt16BE(offset + 1);
  malformed[offset + 5] = 0xff;
  malformed[offset + 6] = 0xff;
  assert.throws(() => decodeTlvEnrollment(malformed), { code: "TLV_KEY_RECORD_INVALID" });
  assert.throws(() => decodeTlvEnrollment(new Uint8Array(16385)), { code: "TLV_ENVELOPE_TOO_LARGE" });
});

test("TLV round-trips a distinct enrollment with the maximum unsigned 64-bit key epoch", () => {
  const alternate = {
    ...fixture.fields,
    chainId: "snn-stage",
    networkId: "devnet",
    validatorIdHex: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonceHex: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    keyEpoch: "18446744073709551615",
    challengeContextHex: "c".repeat(64),
    freshnessReferenceHex: "d".repeat(128)
  };
  const encoded = encodeTlvEnrollment(alternate);
  assert.deepEqual(decodeTlvEnrollment(encoded), alternate);
  assert.deepEqual(encodeTlvEnrollment(decodeTlvEnrollment(encoded)), encoded);
});
