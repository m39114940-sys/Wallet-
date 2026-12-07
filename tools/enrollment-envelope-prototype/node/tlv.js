import { Buffer } from "node:buffer";

export const TLV_MAGIC = Buffer.from("SNNE", "ascii");
export const TLV_FRAME_VERSION = 1;
export const TLV_MAX_BYTES = 16 * 1024;
const DOMAIN = "SNN-VALIDATOR-ENROLLMENT";
const TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}
function hex(value, bytes, code = "TLV_FIELD_INVALID") {
  if (typeof value !== "string" || !/^(?:[0-9a-f]{2})+$/.test(value) || (bytes !== undefined && value.length !== bytes * 2)) fail(code);
  return Buffer.from(value, "hex");
}
function text(value, max, code = "TLV_FIELD_INVALID") {
  if (typeof value !== "string" || !/^[\x20-\x7e]+$/.test(value)) fail(code);
  const out = Buffer.from(value, "ascii");
  if (out.length > max) fail("TLV_FIELD_TOO_LARGE");
  return out;
}
function tlv(tag, value) {
  if (!Buffer.isBuffer(value) || value.length > 0xffff) fail("TLV_FIELD_INVALID");
  const header = Buffer.alloc(3);
  header[0] = tag;
  header.writeUInt16BE(value.length, 1);
  return Buffer.concat([header, value]);
}
function u16(value) {
  const b = Buffer.alloc(2); b.writeUInt16BE(value); return b;
}
function u64(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) fail("TLV_INTEGER_INVALID");
  const n = BigInt(value);
  if (n < 1n || n > 0xffffffffffffffffn) fail("TLV_INTEGER_INVALID");
  const b = Buffer.alloc(8); b.writeBigUInt64BE(n); return b;
}
function validate(f) {
  if (!f || typeof f !== "object" || Array.isArray(f) ||
      f.domain !== DOMAIN || f.schemaVersion !== TLV_FRAME_VERSION ||
      typeof f.chainId !== "string" || !TOKEN.test(f.chainId) ||
      typeof f.networkId !== "string" || !TOKEN.test(f.networkId) ||
      !["ENROLL", "ROTATE"].includes(f.operation) ||
      typeof f.suiteId !== "string" || !/^[A-Za-z0-9._+-]{1,32}$/.test(f.suiteId) ||
      !Array.isArray(f.keyRecords) || f.keyRecords.length < 1 || f.keyRecords.length > 4) fail("TLV_SCHEMA_INVALID");
  hex(f.validatorIdHex, 32); hex(f.nonceHex, 32); hex(f.challengeContextHex);
  hex(f.freshnessReferenceHex);
  if (f.keyRecords.some((r, i) => !r || !Number.isInteger(r.algorithmId) || r.algorithmId < 1 || r.algorithmId > 255 ||
      !Number.isInteger(r.encodingVersion) || r.encodingVersion < 1 || r.encodingVersion > 255 ||
      (i > 0 && f.keyRecords[i - 1].algorithmId >= r.algorithmId))) fail("TLV_KEY_RECORD_INVALID");
  for (const r of f.keyRecords) {
    const key = hex(r.publicKeyHex); hex(r.fingerprintHex, 32);
    if (key.length < 1 || key.length > 4096) fail("TLV_KEY_RECORD_INVALID");
  }
  if (hex(f.challengeContextHex).length < 1 || hex(f.challengeContextHex).length > 64 ||
      hex(f.freshnessReferenceHex).length < 1 || hex(f.freshnessReferenceHex).length > 128) fail("TLV_FIELD_INVALID");
  return f;
}

export function encodeTlvEnrollment(input) {
  const f = validate(input);
  const records = f.keyRecords.map((r) => {
    const key = hex(r.publicKeyHex);
    return Buffer.concat([Buffer.from([r.algorithmId, r.encodingVersion]), u16(key.length), key, hex(r.fingerprintHex, 32)]);
  });
  const keySet = Buffer.concat(records);
  const values = [
    [1, text(f.domain, 64)],
    [2, u16(f.schemaVersion)],
    [3, text(f.chainId, 128)],
    [4, text(f.networkId, 64)],
    [5, hex(f.validatorIdHex, 32)],
    [6, Buffer.from([f.operation === "ENROLL" ? 1 : 2])],
    [7, hex(f.nonceHex, 32)],
    [8, u64(f.keyEpoch)],
    [9, text(f.suiteId, 32)],
    [10, Buffer.from([f.keyRecords.length])],
    [11, keySet],
    [12, hex(f.challengeContextHex)],
    [13, hex(f.freshnessReferenceHex)],
  ];
  const result = Buffer.concat([TLV_MAGIC, Buffer.from([TLV_FRAME_VERSION]), ...values.map(([tag, value]) => tlv(tag, value))]);
  if (result.length > TLV_MAX_BYTES) fail("TLV_ENVELOPE_TOO_LARGE");
  return result;
}

export function decodeTlvEnrollment(input) {
  if (!(Buffer.isBuffer(input) || input instanceof Uint8Array)) fail("TLV_INPUT_INVALID");
  if (input.byteLength > TLV_MAX_BYTES) fail("TLV_ENVELOPE_TOO_LARGE");
  const b = Buffer.from(input);
  if (b.length < 5 || !b.subarray(0, 4).equals(TLV_MAGIC) || b[4] !== TLV_FRAME_VERSION) fail("TLV_VERSION_OR_MAGIC_INVALID");
  let offset = 5;
  const fields = [];
  for (let expected = 1; expected <= 13; expected++) {
    if (offset + 3 > b.length) fail("TLV_TRUNCATED");
    const tag = b[offset], length = b.readUInt16BE(offset + 1);
    if (tag !== expected) fail("TLV_TAG_ORDER_OR_UNKNOWN");
    const start = offset + 3, end = start + length;
    if (end > b.length) fail("TLV_TRUNCATED");
    fields.push(b.subarray(start, end)); offset = end;
  }
  if (offset !== b.length) fail("TLV_TRAILING_BYTES");
  const [domain, schema, chain, network, validator, op, nonce, epoch, suite, count, keySet, challenge, freshness] = fields;
  const ascii = (v, max) => {
    if (v.length < 1 || v.length > max || [...v].some(c => c < 0x20 || c > 0x7e)) fail("TLV_FIELD_INVALID");
    return v.toString("ascii");
  };
  if (ascii(domain, 64) !== DOMAIN || schema.length !== 2 || schema.readUInt16BE() !== b[4] ||
      op.length !== 1 || ![1, 2].includes(op[0]) || validator.length !== 32 || nonce.length !== 32 ||
      epoch.length !== 8 || suite.length < 1 || count.length !== 1 || count[0] < 1 || count[0] > 4 ||
      challenge.length < 1 || challenge.length > 64 || freshness.length < 1 || freshness.length > 128) fail("TLV_FIELD_INVALID");
  const keyRecords = [];
  let k = 0, previous = 0;
  for (let i = 0; i < count[0]; i++) {
    if (k + 4 > keySet.length) fail("TLV_KEY_RECORD_INVALID");
    const algorithmId = keySet[k++], encodingVersion = keySet[k++], len = keySet.readUInt16BE(k); k += 2;
    if (algorithmId <= previous || encodingVersion < 1 || len < 1 || len > 4096 || k + len + 32 > keySet.length) fail("TLV_KEY_RECORD_INVALID");
    const publicKeyHex = keySet.subarray(k, k + len).toString("hex"); k += len;
    const fingerprintHex = keySet.subarray(k, k + 32).toString("hex"); k += 32;
    keyRecords.push({ algorithmId, encodingVersion, publicKeyHex, fingerprintHex }); previous = algorithmId;
  }
  if (k !== keySet.length) fail("TLV_KEY_RECORD_INVALID");
  const decoded = {
    domain: ascii(domain, 64), schemaVersion: schema.readUInt16BE(), chainId: ascii(chain, 128),
    networkId: ascii(network, 64), validatorIdHex: validator.toString("hex"),
    operation: op[0] === 1 ? "ENROLL" : "ROTATE", nonceHex: nonce.toString("hex"),
    keyEpoch: epoch.readBigUInt64BE().toString(), suiteId: ascii(suite, 32), keyRecords,
    challengeContextHex: challenge.toString("hex"), freshnessReferenceHex: freshness.toString("hex"),
  };
  validate(decoded);
  if (!encodeTlvEnrollment(decoded).equals(b)) fail("TLV_NON_CANONICAL");
  return decoded;
}
