import { test } from "node:test";
import assert from "node:assert/strict";
import { createCryptoAbstraction } from "../../chain/pqc/crypto-abstraction.js";

test("B72 crypto: ed25519 sign/verify through abstraction", () => {
  const c = createCryptoAbstraction();
  const seed = new Uint8Array(32).fill(1);
  const kp = c.keyGen("ed25519", seed);
  const msg = new TextEncoder().encode("hello");
  const sig = c.sign("ed25519", kp.privateKey, msg);
  assert.equal(c.verify("ed25519", kp.publicKey, msg, sig), true);
  // tamper
  const bad = Uint8Array.from(sig); bad[0] ^= 1;
  assert.equal(c.verify("ed25519", kp.publicKey, msg, bad), false);
});

test("B72 crypto: ml-dsa-65 sign/verify through abstraction", () => {
  const c = createCryptoAbstraction();
  const seed = new Uint8Array(32).fill(2);
  const kp = c.keyGen("ml-dsa-65", seed);
  const msg = new TextEncoder().encode("hello");
  const sig = c.sign("ml-dsa-65", kp.privateKey, msg);
  assert.equal(c.verify("ml-dsa-65", kp.publicKey, msg, sig), true);
});

test("B72 crypto: ml-kem-768 encaps/decaps through abstraction", () => {
  const c = createCryptoAbstraction();
  const kp = c.keyGen("ml-kem-768", new Uint8Array(64).fill(3));
  const { cipherText, sharedSecret } = c.kemEncaps("ml-kem-768", kp.publicKey);
  const dec = c.kemDecaps("ml-kem-768", cipherText, kp.privateKey);
  assert.deepEqual(Array.from(dec), Array.from(sharedSecret));
});

test("B72 crypto: disallowed algorithm rejected", () => {
  const c = createCryptoAbstraction();
  assert.throws(() => c.sign("md5", new Uint8Array(32), new Uint8Array([1])), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
});
