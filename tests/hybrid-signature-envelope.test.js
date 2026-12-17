import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeHybridConsensusPayload } from "../node/hybrid-validator-envelope.js";
import {
  decodeHybridSignatureEnvelope,
  encodeHybridSignatureEnvelope,
  ED25519_SIGNATURE_BYTES,
  MLDSA65_SIGNATURE_BYTES,
} from "../node/hybrid-signature-envelope.js";

const payload = encodeHybridConsensusPayload({
  chainId: "snn-hybrid-test",
  protocolVersion: 1,
  operation: "prevote",
  validatorId: "a".repeat(64),
  height: 12,
  round: 3,
  targetHash: "b".repeat(64),
});
const sample = {
  payload,
  ed25519KeyId: "1".repeat(64),
  ed25519Signature: Buffer.alloc(ED25519_SIGNATURE_BYTES, 0x11),
  mldsa65KeyId: "2".repeat(64),
  mldsa65Signature: Buffer.alloc(MLDSA65_SIGNATURE_BYTES, 0x22),
};

test("hybrid signature envelope round-trips canonical payload and both fixed-size signatures", () => {
  const encoded = encodeHybridSignatureEnvelope(sample);
  const decoded = decodeHybridSignatureEnvelope(encoded);
  assert.deepEqual(decoded.payload, payload);
  assert.equal(decoded.ed25519KeyId, sample.ed25519KeyId);
  assert.deepEqual(decoded.ed25519Signature, sample.ed25519Signature);
  assert.equal(decoded.mldsa65KeyId, sample.mldsa65KeyId);
  assert.deepEqual(decoded.mldsa65Signature, sample.mldsa65Signature);
  assert.deepEqual(decoded.payloadHash, createHash("sha256").update(payload).digest());
});

test("encoder rejects missing, extra, malformed, and wrong-sized fields", () => {
  assert.throws(() => encodeHybridSignatureEnvelope({ ...sample, extra: true }), {
    code: "HYBRID_SIGNATURE_ENVELOPE_INVALID",
  });
  assert.throws(() => encodeHybridSignatureEnvelope({ ...sample, ed25519KeyId: "AB".repeat(32) }), {
    code: "HYBRID_KEY_FINGERPRINT_INVALID",
  });
  assert.throws(() => encodeHybridSignatureEnvelope({ ...sample, ed25519Signature: Buffer.alloc(63) }), {
    code: "HYBRID_ED25519_SIGNATURE_LENGTH",
  });
  assert.throws(() => encodeHybridSignatureEnvelope({ ...sample, mldsa65Signature: Buffer.alloc(3308) }), {
    code: "HYBRID_MLDSA65_SIGNATURE_LENGTH",
  });
  assert.throws(() => encodeHybridSignatureEnvelope({ ...sample, payload: Buffer.from("not canonical") }), {
    code: "HYBRID_SIGNATURE_PAYLOAD_NOT_CANONICAL",
  });
});

test("decoder rejects altered version, payload hash, truncation, and trailing bytes", () => {
  const encoded = encodeHybridSignatureEnvelope(sample);
  const wrongVersion = Buffer.from(encoded);
  wrongVersion[4] = 2;
  assert.throws(() => decodeHybridSignatureEnvelope(wrongVersion), {
    code: "HYBRID_SIGNATURE_VERSION_OR_MAGIC_INVALID",
  });
  const changedPayload = Buffer.from(encoded);
  changedPayload[7 + 12] ^= 1;
  assert.throws(() => decodeHybridSignatureEnvelope(changedPayload), {
    code: "HYBRID_SIGNATURE_PAYLOAD_HASH_MISMATCH",
  });
  assert.throws(() => decodeHybridSignatureEnvelope(encoded.subarray(0, -1)), {
    code: "HYBRID_SIGNATURE_ENCODING_LENGTH",
  });
  assert.throws(() => decodeHybridSignatureEnvelope(Buffer.concat([encoded, Buffer.from([0])])), {
    code: "HYBRID_SIGNATURE_ENCODING_LENGTH",
  });
});

test("decoder rejects an oversized envelope before copying it", () => {
  const oversized = new Uint8Array(4 + 1 + 2 + 4097 + 32 + 32 + 64 + 32 + MLDSA65_SIGNATURE_BYTES);
  assert.throws(() => decodeHybridSignatureEnvelope(oversized), {
    code: "HYBRID_SIGNATURE_ENCODING_LENGTH",
  });
});


test("encoder rejects accessor-backed fields without executing getters", () => {
  let invoked = false;
  const hostile = Object.defineProperties({}, {
    payload: { enumerable: true, get() { invoked = true; throw new Error("getter executed"); } },
    ed25519KeyId: { enumerable: true, value: sample.ed25519KeyId },
    ed25519Signature: { enumerable: true, value: sample.ed25519Signature },
    mldsa65KeyId: { enumerable: true, value: sample.mldsa65KeyId },
    mldsa65Signature: { enumerable: true, value: sample.mldsa65Signature },
  });
  assert.throws(() => encodeHybridSignatureEnvelope(hostile), {
    code: "HYBRID_SIGNATURE_ENVELOPE_INVALID",
  });
  assert.equal(invoked, false);
});

test("encoder fails closed when a proxy throws during own-property inspection", () => {
  const hostile = new Proxy({}, {
    ownKeys() { throw new Error("proxy trap"); },
  });
  assert.throws(() => encodeHybridSignatureEnvelope(hostile), {
    code: "HYBRID_SIGNATURE_ENVELOPE_INVALID",
  });
});

test("encoder rejects non-enumerable fields rather than silently encoding hidden data", () => {
  const hostile = {};
  Object.defineProperties(hostile, {
    payload: { value: sample.payload },
    ed25519KeyId: { enumerable: true, value: sample.ed25519KeyId },
    ed25519Signature: { enumerable: true, value: sample.ed25519Signature },
    mldsa65KeyId: { enumerable: true, value: sample.mldsa65KeyId },
    mldsa65Signature: { enumerable: true, value: sample.mldsa65Signature },
  });
  assert.throws(() => encodeHybridSignatureEnvelope(hostile), {
    code: "HYBRID_SIGNATURE_ENVELOPE_INVALID",
  });
});
