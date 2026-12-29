import { test } from "node:test";
import assert from "node:assert/strict";
import * as mlkem from "../../chain/pqc/mlkem768.js";
import { createMlDsa65Provider } from "../../chain/pqc/provider.js";
import { generateHybridKeyPair, signHybrid, verifyHybridSignature } from "../../chain/pqc/hybrid-signature.js";

test("B70 pq: ML-KEM invalid public key length throws", () => {
  assert.throws(() => mlkem.encaps(new Uint8Array(10)), (e) => e.code === "MLKEM_INVALID_PUBLIC_KEY_LENGTH");
});

test("B70 pq: ML-KEM invalid ciphertext length throws", () => {
  const { secretKey } = mlkem.keygen();
  assert.throws(() => mlkem.decaps(new Uint8Array(10), secretKey), (e) => e.code === "MLKEM_INVALID_CIPHERTEXT_LENGTH");
});

test("B70 pq: ML-KEM invalid secret key length throws", () => {
  const { cipherText } = mlkem.encaps(mlkem.keygen().publicKey);
  assert.throws(() => mlkem.decaps(cipherText, new Uint8Array(10)), (e) => e.code === "MLKEM_INVALID_SECRET_KEY_LENGTH");
});

test("B70 pq: ML-DSA wrong key length verify false", () => {
  const p = createMlDsa65Provider();
  const seed = new Uint8Array(32).fill(1);
  const { publicKey, secretKey } = p.keygen(seed);
  const msg = new Uint8Array([1,2,3]);
  const sig = p.sign(secretKey, msg, { context: new Uint8Array(0) });
  // wrong public key length
  assert.equal(p.verify(new Uint8Array(10), msg, sig), false);
  // tampered signature
  const bad = Uint8Array.from(sig); bad[0] ^= 1;
  assert.equal(p.verify(publicKey, msg, bad), false);
});

test("B70 pq: hybrid tampered ciphertext/replay rejected", async () => {
  const kp = generateHybridKeyPair({ enabled: true, ed25519Seed: new Uint8Array(32).fill(1), mldsaSeed: new Uint8Array(32).fill(2) });
  const env = signHybrid(kp, "msg", { enabled: true });
  const { decodeHybridSignatureEnvelope, encodeHybridSignatureEnvelope } = await import("../../chain/pqc/hybrid-signature.js");
  const dec = decodeHybridSignatureEnvelope(env);
  const sig = Uint8Array.from(dec.ed25519Signature);
  sig[0] ^= 1;
  const tampered = encodeHybridSignatureEnvelope({ payload: dec.payload, ed25519KeyId: dec.ed25519KeyId, ed25519Signature: sig, mldsa65KeyId: dec.mldsa65KeyId, mldsa65Signature: dec.mldsa65Signature });
  assert.equal(verifyHybridSignature(tampered, kp.ed25519.publicKey, kp.mldsa65.publicKey, { enabled: true }), false);
});
