import { test } from "node:test";
import assert from "node:assert/strict";
import { createMlDsa65Provider } from "../../chain/pqc/provider.js";
import * as mlkem from "../../chain/pqc/mlkem768.js";

test("B72 kat: ML-DSA-65 key and signature sizes", () => {
  const p = createMlDsa65Provider();
  const seed = new Uint8Array(32).fill(0x42);
  const { publicKey, secretKey } = p.keygen(seed);
  assert.equal(publicKey.length, 1952);
  assert.equal(secretKey.length, 4032);
  const msg = new Uint8Array([1,2,3]);
  const sig = p.sign(secretKey, msg, { context: new Uint8Array(0) });
  assert.equal(sig.length, 3309);
  assert.equal(p.verify(publicKey, msg, sig), true);
});

test("B72 kat: ML-KEM-768 key and ciphertext sizes", () => {
  const { publicKey, secretKey } = mlkem.keygen();
  assert.equal(publicKey.length, 1184);
  assert.equal(secretKey.length, 2400);
  const { cipherText, sharedSecret } = mlkem.encaps(publicKey);
  assert.equal(cipherText.length, 1088);
  assert.equal(sharedSecret.length, 32);
  const dec = mlkem.decaps(cipherText, secretKey);
  assert.deepEqual(Array.from(dec), Array.from(sharedSecret));
});
