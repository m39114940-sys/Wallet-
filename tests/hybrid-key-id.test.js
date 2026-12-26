import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeHybridKeyId, KEY_ID_DOMAIN } from "../node/hybrid-key-id.js";

// Expected values were computed independently with Python hashlib, not by this module:
//   sha256(b"SNN-HYBRID-KEY-ID-v1" + tag + len(2, BE) + raw_key)
const ED25519_KEY = Buffer.from("d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "hex");
const ED25519_KEY_ID = "d999cfd3e379d4afa5006a8d36a49614e7267de6944929905e4e883e22d9e1fb";
// Deterministic format vector: 1952 bytes of i % 256. Not a real ML-DSA-65 key.
const MLDSA65_FORMAT_KEY = Buffer.from(Array.from({ length: 1952 }, (_, i) => i % 256));
const MLDSA65_FORMAT_KEY_ID = "092ab5e8bb791638d1d0e6792c30aaa2a9204bb35a97fc02f48315a2c59ca78e";

test("domain string is the 20-byte ASCII value from the specification", () => {
  assert.equal(Buffer.byteLength(KEY_ID_DOMAIN, "ascii"), 20);
});

test("Ed25519 identifier matches the independently computed vector", () => {
  assert.equal(computeHybridKeyId("ed25519", ED25519_KEY), ED25519_KEY_ID);
});

test("ML-DSA-65 identifier matches the independently computed format vector", () => {
  assert.equal(computeHybridKeyId("mldsa65", MLDSA65_FORMAT_KEY), MLDSA65_FORMAT_KEY_ID);
});

test("identifier differs from the unframed prototype value SHA-256(raw key)", () => {
  const prototype = createHash("sha256").update(ED25519_KEY).digest("hex");
  assert.notEqual(computeHybridKeyId("ed25519", ED25519_KEY), prototype);
});

test("keys differing only in the last byte produce different identifiers", () => {
  const changed = Buffer.from(ED25519_KEY);
  changed[31] ^= 0x01;
  assert.notEqual(computeHybridKeyId("ed25519", changed), ED25519_KEY_ID);
});

test("SPKI-wrapped Ed25519 key is rejected rather than unwrapped", () => {
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), ED25519_KEY]);
  assert.throws(() => computeHybridKeyId("ed25519", spki), { code: "HYBRID_KEY_ID_KEY_LENGTH_INVALID" });
});

test("wrong key lengths are rejected, including truncation and padding", () => {
  assert.throws(() => computeHybridKeyId("ed25519", ED25519_KEY.subarray(0, 31)), { code: "HYBRID_KEY_ID_KEY_LENGTH_INVALID" });
  assert.throws(() => computeHybridKeyId("ed25519", Buffer.concat([ED25519_KEY, Buffer.alloc(1)])), { code: "HYBRID_KEY_ID_KEY_LENGTH_INVALID" });
  assert.throws(() => computeHybridKeyId("mldsa65", MLDSA65_FORMAT_KEY.subarray(0, 1951)), { code: "HYBRID_KEY_ID_KEY_LENGTH_INVALID" });
});

test("unknown or non-string suites are rejected", () => {
  for (const suite of ["ed448", "ML-DSA-65", "", "toString", undefined, 1]) {
    assert.throws(() => computeHybridKeyId(suite, ED25519_KEY), { code: "HYBRID_KEY_ID_SUITE_UNKNOWN" }, String(suite));
  }
});

test("non-byte inputs are rejected", () => {
  assert.throws(() => computeHybridKeyId("ed25519", ED25519_KEY.toString("hex")), { code: "HYBRID_KEY_ID_KEY_LENGTH_INVALID" });
  assert.throws(() => computeHybridKeyId("ed25519", Array.from(ED25519_KEY)), { code: "HYBRID_KEY_ID_KEY_LENGTH_INVALID" });
});
