// Structural container for an Ed25519 + ML-DSA-65 signature pair.
// This module validates lengths, key fingerprints, canonical payload bytes and payload hash only.
// It DOES NOT cryptographically verify either signature and is not wired into consensus/runtime.
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { decodeHybridConsensusPayload } from "./hybrid-validator-envelope.js";

export const HYBRID_SIGNATURE_ENVELOPE_VERSION = 1;
export const ED25519_SIGNATURE_BYTES = 64;
export const MLDSA65_SIGNATURE_BYTES = 3309;
export const KEY_FINGERPRINT_BYTES = 32;

const MAGIC = Buffer.from("SNNV", "ascii");
const MAX_PAYLOAD_BYTES = 4096;
const FIXED_BYTES = 4 + 1 + 2 + 32 + 32 + 64 + 32 + MLDSA65_SIGNATURE_BYTES;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function dataFields(value, expected) {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      fail("HYBRID_SIGNATURE_ENVELOPE_INVALID");
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== expected.length || keys.some((key) => typeof key !== "string")) {
      fail("HYBRID_SIGNATURE_ENVELOPE_INVALID");
    }
    const allowed = new Set(expected);
    const fields = Object.create(null);
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (!allowed.has(key) || !Object.hasOwn(descriptor, "value") ||
          descriptor.get !== undefined || descriptor.set !== undefined || descriptor.enumerable !== true) {
        fail("HYBRID_SIGNATURE_ENVELOPE_INVALID");
      }
      fields[key] = descriptor.value;
    }
    return fields;
  } catch (error) {
    if (error?.code === "HYBRID_SIGNATURE_ENVELOPE_INVALID") throw error;
    fail("HYBRID_SIGNATURE_ENVELOPE_INVALID");
  }
}

function bytes(value, length, code) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array) || value.byteLength !== length) {
    fail(code);
  }
  return Buffer.from(value);
}

function fingerprint(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) {
    fail("HYBRID_KEY_FINGERPRINT_INVALID");
  }
  return Buffer.from(value, "hex");
}

function hash(value) {
  return createHash("sha256").update(value).digest();
}

export function encodeHybridSignatureEnvelope(input) {
  const keys = ["payload", "ed25519KeyId", "ed25519Signature", "mldsa65KeyId", "mldsa65Signature"];
  const fields = dataFields(input, keys);
  const { payload: inputPayload, ed25519KeyId, ed25519Signature, mldsa65KeyId, mldsa65Signature } = fields;

  if (!(Buffer.isBuffer(inputPayload) || inputPayload instanceof Uint8Array) ||
      inputPayload.byteLength < 1 || inputPayload.byteLength > MAX_PAYLOAD_BYTES) {
    fail("HYBRID_SIGNATURE_PAYLOAD_INVALID");
  }
  const payload = Buffer.from(inputPayload);
  try {
    decodeHybridConsensusPayload(payload);
  } catch {
    fail("HYBRID_SIGNATURE_PAYLOAD_NOT_CANONICAL");
  }

  const edKeyId = fingerprint(ed25519KeyId);
  const edSignature = bytes(ed25519Signature, ED25519_SIGNATURE_BYTES, "HYBRID_ED25519_SIGNATURE_LENGTH");
  const mlKeyId = fingerprint(mldsa65KeyId);
  const mlSignature = bytes(mldsa65Signature, MLDSA65_SIGNATURE_BYTES, "HYBRID_MLDSA65_SIGNATURE_LENGTH");

  const header = Buffer.alloc(7);
  MAGIC.copy(header, 0);
  header.writeUInt8(HYBRID_SIGNATURE_ENVELOPE_VERSION, 4);
  header.writeUInt16BE(payload.length, 5);
  return Buffer.concat([header, payload, hash(payload), edKeyId, edSignature, mlKeyId, mlSignature]);
}

export function decodeHybridSignatureEnvelope(input) {
  if (!(Buffer.isBuffer(input) || input instanceof Uint8Array)) fail("HYBRID_SIGNATURE_ENCODING_INVALID");
  if (input.byteLength < FIXED_BYTES || input.byteLength > FIXED_BYTES + MAX_PAYLOAD_BYTES) {
    fail("HYBRID_SIGNATURE_ENCODING_LENGTH");
  }
  const buffer = Buffer.from(input);
  if (!buffer.subarray(0, 4).equals(MAGIC) ||
      buffer.readUInt8(4) !== HYBRID_SIGNATURE_ENVELOPE_VERSION) {
    fail("HYBRID_SIGNATURE_VERSION_OR_MAGIC_INVALID");
  }
  const payloadLength = buffer.readUInt16BE(5);
  if (payloadLength < 1 || payloadLength > MAX_PAYLOAD_BYTES ||
      buffer.length !== FIXED_BYTES + payloadLength) {
    fail("HYBRID_SIGNATURE_ENCODING_LENGTH");
  }

  let offset = 7;
  const payload = Buffer.from(buffer.subarray(offset, offset + payloadLength));
  offset += payloadLength;
  const payloadHash = buffer.subarray(offset, offset + 32);
  offset += 32;
  if (!hash(payload).equals(payloadHash)) fail("HYBRID_SIGNATURE_PAYLOAD_HASH_MISMATCH");
  try {
    decodeHybridConsensusPayload(payload);
  } catch {
    fail("HYBRID_SIGNATURE_PAYLOAD_NOT_CANONICAL");
  }

  const ed25519KeyId = buffer.subarray(offset, offset + 32).toString("hex");
  offset += 32;
  const ed25519Signature = Buffer.from(buffer.subarray(offset, offset + ED25519_SIGNATURE_BYTES));
  offset += ED25519_SIGNATURE_BYTES;
  const mldsa65KeyId = buffer.subarray(offset, offset + 32).toString("hex");
  offset += 32;
  const mldsa65Signature = Buffer.from(buffer.subarray(offset, offset + MLDSA65_SIGNATURE_BYTES));

  return { payload, payloadHash: Buffer.from(payloadHash), ed25519KeyId, ed25519Signature, mldsa65KeyId, mldsa65Signature };
}
