// Canonical binary payload for the isolated hybrid validator-signing contract.
// This module is deliberately not imported by consensus or node runtime code.
import { Buffer } from "node:buffer";

export const HYBRID_ENVELOPE_VERSION = 1;
export const HYBRID_DOMAIN = "SNN-CONSENSUS-HYBRID";
export const HYBRID_SUITE = "ed25519+mldsa65";

const MAGIC = Buffer.from("SNNH", "ascii");
const MAX_PAYLOAD_BYTES = 4096;
const MAX_CHAIN_ID_BYTES = 128;
const HASH = /^[0-9a-f]{64}$/;
const CHAIN_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const OPERATIONS = Object.freeze({ proposal: 1, prevote: 2, precommit: 3 });
const OPERATION_NAMES = Object.freeze({ 1: "proposal", 2: "prevote", 3: "precommit" });

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((key) => typeof key !== "string")) return false;
  const expectedSet = new Set(expected);
  return keys.every((key) => expectedSet.has(key));
}

function validateFields(fields) {
  const proposal = fields?.operation === "proposal";
  const keys = proposal
    ? ["chainId", "protocolVersion", "operation", "validatorId", "height", "round", "targetHash", "polkaRound"]
    : ["chainId", "protocolVersion", "operation", "validatorId", "height", "round", "targetHash"];
  if (!exactKeys(fields, keys) ||
      typeof fields.chainId !== "string" || !CHAIN_ID.test(fields.chainId) ||
      !Number.isSafeInteger(fields.protocolVersion) || fields.protocolVersion < 1 || fields.protocolVersion > 0xffff ||
      !Object.hasOwn(OPERATIONS, fields.operation) ||
      typeof fields.validatorId !== "string" || !HASH.test(fields.validatorId) ||
      !Number.isSafeInteger(fields.height) || fields.height < 1 ||
      !Number.isSafeInteger(fields.round) || fields.round < 0 ||
      (fields.targetHash !== "nil" && (typeof fields.targetHash !== "string" || !HASH.test(fields.targetHash)))) {
    fail("HYBRID_ENVELOPE_INVALID");
  }
  if (proposal) {
    if (fields.targetHash === "nil" || !Number.isSafeInteger(fields.polkaRound) ||
        fields.polkaRound < -1 || fields.polkaRound >= fields.round) {
      fail("HYBRID_ENVELOPE_INVALID");
    }
  }
  return fields;
}

function tlv(tag, value) {
  if (!Buffer.isBuffer(value) || value.length > 0xffff) fail("HYBRID_FIELD_INVALID");
  const header = Buffer.alloc(3);
  header.writeUInt8(tag, 0);
  header.writeUInt16BE(value.length, 1);
  return Buffer.concat([header, value]);
}

function u16(value) {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

function u64(value) {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function i64(value) {
  const out = Buffer.alloc(8);
  out.writeBigInt64BE(BigInt(value));
  return out;
}

function utf8(value) {
  return Buffer.from(value, "utf8");
}

function parseUtf8(value) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value);
  } catch {
    fail("HYBRID_ENCODING_INVALID");
  }
}

function readU64(value, signed = false) {
  if (value.length !== 8) fail("HYBRID_ENCODING_INVALID");
  const n = signed ? value.readBigInt64BE() : value.readBigUInt64BE();
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    fail("HYBRID_INTEGER_RANGE");
  }
  return Number(n);
}

function readU16(value) {
  if (value.length !== 2) fail("HYBRID_ENCODING_INVALID");
  return value.readUInt16BE();
}

function readField(buffer, offset, expectedTag) {
  if (offset + 3 > buffer.length) fail("HYBRID_ENCODING_TRUNCATED");
  const tag = buffer.readUInt8(offset);
  const length = buffer.readUInt16BE(offset + 1);
  if (tag !== expectedTag) fail("HYBRID_FIELD_ORDER_OR_UNKNOWN");
  const start = offset + 3;
  const end = start + length;
  if (end > buffer.length) fail("HYBRID_ENCODING_TRUNCATED");
  return { value: buffer.subarray(start, end), next: end };
}

export function encodeHybridConsensusPayload(input) {
  const fields = validateFields(input);
  const chain = utf8(fields.chainId);
  if (chain.length > MAX_CHAIN_ID_BYTES) fail("HYBRID_FIELD_TOO_LARGE");
  const target = fields.targetHash === "nil"
    ? Buffer.from([0])
    : Buffer.concat([Buffer.from([1]), Buffer.from(fields.targetHash, "hex")]);
  const parts = [
    MAGIC,
    Buffer.from([HYBRID_ENVELOPE_VERSION]),
    tlv(1, utf8(HYBRID_DOMAIN)),
    tlv(2, chain),
    tlv(3, u16(fields.protocolVersion)),
    tlv(4, utf8(HYBRID_SUITE)),
    tlv(5, Buffer.from([OPERATIONS[fields.operation]])),
    tlv(6, Buffer.from(fields.validatorId, "hex")),
    tlv(7, u64(fields.height)),
    tlv(8, u64(fields.round)),
    tlv(9, target),
  ];
  if (fields.operation === "proposal") parts.push(tlv(10, i64(fields.polkaRound)));
  const result = Buffer.concat(parts);
  if (result.length > MAX_PAYLOAD_BYTES) fail("HYBRID_PAYLOAD_TOO_LARGE");
  return result;
}

export function decodeHybridConsensusPayload(input) {
  if (!(Buffer.isBuffer(input) || input instanceof Uint8Array)) fail("HYBRID_ENCODING_INVALID");
  if (input.byteLength > MAX_PAYLOAD_BYTES) fail("HYBRID_PAYLOAD_TOO_LARGE");
  const buffer = Buffer.from(input);
  if (buffer.length < 5 || !buffer.subarray(0, 4).equals(MAGIC) ||
      buffer.readUInt8(4) !== HYBRID_ENVELOPE_VERSION) fail("HYBRID_VERSION_OR_MAGIC_INVALID");

  let offset = 5;
  const read = (tag) => {
    const field = readField(buffer, offset, tag);
    offset = field.next;
    return field.value;
  };
  const domain = parseUtf8(read(1));
  const chainId = parseUtf8(read(2));
  const protocolVersion = readU16(read(3));
  const suite = parseUtf8(read(4));
  const opBytes = read(5);
  if (opBytes.length !== 1 || !OPERATION_NAMES[opBytes[0]]) fail("HYBRID_OPERATION_INVALID");
  const operation = OPERATION_NAMES[opBytes[0]];
  const validatorBytes = read(6);
  const height = readU64(read(7));
  const round = readU64(read(8));
  const targetBytes = read(9);
  let polkaRound;
  if (operation === "proposal") polkaRound = readU64(read(10), true);
  if (offset !== buffer.length) fail("HYBRID_TRAILING_BYTES");
  if (domain !== HYBRID_DOMAIN || suite !== HYBRID_SUITE ||
      validatorBytes.length !== 32 || targetBytes.length < 1 ||
      (targetBytes[0] === 0 && targetBytes.length !== 1) ||
      (targetBytes[0] === 1 && targetBytes.length !== 33) ||
      (targetBytes[0] !== 0 && targetBytes[0] !== 1)) {
    fail("HYBRID_ENCODING_INVALID");
  }
  const fields = {
    chainId,
    protocolVersion,
    operation,
    validatorId: validatorBytes.toString("hex"),
    height,
    round,
    targetHash: targetBytes[0] === 0 ? "nil" : targetBytes.subarray(1).toString("hex"),
    ...(operation === "proposal" ? { polkaRound } : {}),
  };
  validateFields(fields);
  const canonical = encodeHybridConsensusPayload(fields);
  if (!canonical.equals(buffer)) fail("HYBRID_NON_CANONICAL");
  return fields;
}
