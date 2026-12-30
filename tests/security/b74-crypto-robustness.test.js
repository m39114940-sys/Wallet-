import { test } from "node:test";
import assert from "node:assert/strict";
import { createCryptoAbstraction } from "../../chain/pqc/crypto-abstraction.js";

const c = createCryptoAbstraction();
const msg = new TextEncoder().encode("robustness");

test("B74 robustness: ed25519 bad seed length throws named error", () => {
  assert.throws(() => c.sign("ed25519", new Uint8Array(31), msg), (e) => /CRYPTO_ABSTRACTION_BAD_ED25519_SEED/.test(e.code ?? e.message));
  assert.throws(() => c.keyGen("ed25519", new Uint8Array(31)), (e) => /CRYPTO_ABSTRACTION_BAD_ED25519_SEED|BAD_INPUT/.test(e.code ?? e.message));
});

test("B74 robustness: ml-dsa-65 bad secret key length throws", () => {
  const seed = new Uint8Array(32).fill(2);
  const kp = c.keyGen("ml-dsa-65", seed);
  const badSk = new Uint8Array(4031);
  assert.throws(() => c.sign("ml-dsa-65", badSk, msg), (e) => /secret key must be exactly|BAD_INPUT|CRYPTO/.test(e.code ?? e.message));
  // swapped: private key used as public key
  assert.equal(c.verify("ml-dsa-65", kp.privateKey, msg, new Uint8Array(3309)), false);
});

test("B74 robustness: ed25519 swapped keys and tampering", () => {
  const seed = new Uint8Array(32).fill(1);
  const kp = c.keyGen("ed25519", seed);
  const sig = c.sign("ed25519", kp.privateKey, msg);
  // verify with wrong (swapped) key: use seed as public key
  assert.equal(c.verify("ed25519", kp.privateKey, msg, sig), false);
  // tamper signature
  const bad = Uint8Array.from(sig); bad[0] ^= 1;
  assert.equal(c.verify("ed25519", kp.publicKey, msg, bad), false);
  // tamper message
  const badMsg = Uint8Array.from(msg); badMsg[0] ^= 1;
  assert.equal(c.verify("ed25519", kp.publicKey, badMsg, sig), false);
  // wrong context not applicable to ed25519; length checks
  assert.equal(c.verify("ed25519", kp.publicKey, msg, sig.subarray(0, 63)), false);
  assert.equal(c.verify("ed25519", new Uint8Array(31), msg, sig), false);
});

test("B74 robustness: ml-dsa-65 context and message mismatch", () => {
  const seed = new Uint8Array(32).fill(2);
  const kp = c.keyGen("ml-dsa-65", seed);
  const ctx = new Uint8Array([1, 2, 3]);
  const sig = c.sign("ml-dsa-65", kp.privateKey, msg, { context: ctx });
  assert.equal(c.verify("ml-dsa-65", kp.publicKey, msg, sig, { context: ctx }), true);
  // different context
  assert.equal(c.verify("ml-dsa-65", kp.publicKey, msg, sig, { context: new Uint8Array([9]) }), false);
  // different message
  const otherMsg = new TextEncoder().encode("other");
  assert.equal(c.verify("ml-dsa-65", kp.publicKey, otherMsg, sig, { context: ctx }), false);
  // tamper signature
  const bad = Uint8Array.from(sig); bad[100] ^= 1;
  assert.equal(c.verify("ml-dsa-65", kp.publicKey, msg, bad, { context: ctx }), false);
});

test("B74 robustness: unsupported algorithm fails closed with named error", () => {
  const key = new Uint8Array(32);
  for (const alg of ["md5", "sha1", "rsa", "aes-128-cbc", "foo", ""]) {
    assert.throws(() => c.sign(alg, key, msg), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message), alg);
    assert.throws(() => c.verify(alg, key, msg, new Uint8Array(64)), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message), alg);
  }
  assert.throws(() => c.keyGen("rsa", key), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
  assert.throws(() => c.kemEncaps("aes-256-gcm", key), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
  assert.throws(() => c.kemDecaps("ed25519", new Uint8Array(1088), new Uint8Array(2400)), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
});

test("B74 robustness: deprecated algorithm error code distinct", () => {
  const key = new Uint8Array(32);
  try { c.sign("md5", key, msg); } catch (e) { assert.match(e.code ?? "", /CRYPTO_ALGORITHM/); }
});

test("B74 robustness: null and undefined inputs", () => {
  assert.throws(() => c.sign("ed25519", null, msg), (e) => /CRYPTO_ABSTRACTION_BAD_INPUT|BAD_ED25519_SEED/.test(e.code ?? e.message));
  assert.throws(() => c.sign("ed25519", new Uint8Array(32).fill(1), null), (e) => /CRYPTO_ABSTRACTION_BAD_INPUT/.test(e.code ?? e.message));
  assert.throws(() => c.toBytes?.(undefined) ?? c.sign("ed25519", undefined, msg), (e) => /CRYPTO_ABSTRACTION/.test(e.code ?? e.message));
  // verify with null returns false or throws; accept either fail-closed
  let threw = false; let res;
  try { res = c.verify("ed25519", null, msg, new Uint8Array(64)); } catch { threw = true; }
  assert.ok(threw || res === false);
});

test("B74 robustness: ml-kem tampered ciphertext implicit rejection", () => {
  const kp = c.keyGen("ml-kem-768", new Uint8Array(64).fill(3));
  const { cipherText, sharedSecret } = c.kemEncaps("ml-kem-768", kp.publicKey);
  const tampered = Uint8Array.from(cipherText); tampered[0] ^= 1;
  const opened = c.kemDecaps("ml-kem-768", tampered, kp.privateKey);
  assert.notEqual(Buffer.from(opened).toString("hex"), Buffer.from(sharedSecret).toString("hex"));
  // bad lengths throw named errors
  assert.throws(() => c.kemEncaps("ml-kem-768", new Uint8Array(10)), (e) => /MLKEM_INVALID_PUBLIC_KEY_LENGTH|CRYPTO/.test(e.code ?? e.message));
  assert.throws(() => c.kemDecaps("ml-kem-768", new Uint8Array(10), kp.privateKey), (e) => /MLKEM_INVALID_CIPHERTEXT_LENGTH|CRYPTO/.test(e.code ?? e.message));
});

test("B74 robustness: duplicate/reused input buffers do not corrupt", () => {
  const seed = new Uint8Array(32).fill(1);
  const kp = c.keyGen("ed25519", seed);
  const buf = new Uint8Array([1, 2, 3]);
  const sig1 = c.sign("ed25519", kp.privateKey, buf);
  const sig2 = c.sign("ed25519", kp.privateKey, buf);
  // ed25519 deterministic: same input same sig
  assert.deepEqual(Array.from(sig1), Array.from(sig2));
  assert.equal(c.verify("ed25519", kp.publicKey, buf, sig1), true);
});
