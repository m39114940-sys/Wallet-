import { test } from "node:test";
import assert from "node:assert/strict";
import {
  generateHybridKeyPair,
  signHybrid,
  verifyHybridSignature,
  decodeHybridSignatureEnvelope,
} from "../../chain/pqc/hybrid-signature.js";

const OPTS = { enabled: true };

test("B69 hybrid: valid Ed25519 + wrong ML-DSA rejected", () => {
  const kpA = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(1), mldsaSeed: new Uint8Array(32).fill(2) });
  const kpB = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(3), mldsaSeed: new Uint8Array(32).fill(4) });
  const env = signHybrid(kpA, "hello", OPTS);
  // Replace ML-DSA signature with one from kpB by re-signing message with kpB and taking ml sig? Simpler: verify with kpB's ml public key -> keyId mismatch.
  const ok = verifyHybridSignature(env, kpA.ed25519.publicKey, kpB.mldsa65.publicKey, OPTS);
  assert.equal(ok, false);
});

test("B69 hybrid: valid ML-DSA + wrong Ed25519 rejected", () => {
  const kpA = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(1), mldsaSeed: new Uint8Array(32).fill(2) });
  const kpB = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(3), mldsaSeed: new Uint8Array(32).fill(4) });
  const env = signHybrid(kpA, "hello", OPTS);
  const ok = verifyHybridSignature(env, kpB.ed25519.publicKey, kpA.mldsa65.publicKey, OPTS);
  assert.equal(ok, false);
});

test("B69 hybrid: signature from another key rejected", () => {
  const kpA = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(1), mldsaSeed: new Uint8Array(32).fill(2) });
  const kpB = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(3), mldsaSeed: new Uint8Array(32).fill(4) });
  const envA = signHybrid(kpA, "hello", OPTS);
  const ok = verifyHybridSignature(envA, kpB.ed25519.publicKey, kpB.mldsa65.publicKey, OPTS);
  assert.equal(ok, false);
});

test("B69 hybrid: tampered payload rejected", () => {
  const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(1), mldsaSeed: new Uint8Array(32).fill(2) });
  const env = signHybrid(kp, "hello", OPTS);
  // mutate payload byte
  const decoded = decodeHybridSignatureEnvelope(env);
  const payload = Uint8Array.from(decoded.payload);
  payload[0] ^= 0xff;
  const tampered = { ...decoded, payload };
  const ok = verifyHybridSignature(tampered, kp.ed25519.publicKey, kp.mldsa65.publicKey, OPTS);
  assert.equal(ok, false);
});

test("B69 hybrid: valid signature accepted", () => {
  const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(1), mldsaSeed: new Uint8Array(32).fill(2) });
  const env = signHybrid(kp, "hello", OPTS);
  const ok = verifyHybridSignature(env, kp.ed25519.publicKey, kp.mldsa65.publicKey, OPTS);
  assert.equal(ok, true);
});
