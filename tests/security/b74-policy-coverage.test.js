import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertAlgorithmAllowed, isAllowedAlgorithm, ALLOWED_CRYPTO_ALGORITHMS } from "../../chain/pqc/policy.js";
import { createCryptoAbstraction } from "../../chain/pqc/crypto-abstraction.js";

test("B74 policy: every disallowed algorithm rejected by assertAlgorithmAllowed", () => {
  const disallowed = ["md5", "sha1", "rsa", "aes-128-cbc", "des", "3des", "foo", "", null, undefined, 42];
  for (const a of disallowed) {
    assert.throws(() => assertAlgorithmAllowed(a, "signing"), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
  }
});

test("B74 policy: category misuse rejected (signing alg for kem)", () => {
  assert.throws(() => assertAlgorithmAllowed("ed25519", "kem"), (e) => /CRYPTO_ALGORITHM_NOT_ALLOWED/.test(e.code ?? e.message));
  assert.throws(() => assertAlgorithmAllowed("ml-kem-768", "signing"), (e) => /CRYPTO_ALGORITHM_NOT_ALLOWED/.test(e.code ?? e.message));
});

test("B74 policy: abstraction enforces policy on all operations", () => {
  const c = createCryptoAbstraction();
  const key = new Uint8Array(32);
  // signing ops
  for (const alg of ["md5", "rsa"]) {
    assert.throws(() => c.sign(alg, key, new Uint8Array([1])), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
    assert.throws(() => c.verify(alg, key, new Uint8Array([1]), new Uint8Array(64)), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
  }
  // kem ops
  for (const alg of ["ed25519", "md5"]) {
    assert.throws(() => c.kemEncaps(alg, new Uint8Array(1184)), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
    assert.throws(() => c.kemDecaps(alg, new Uint8Array(1088), new Uint8Array(2400)), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
  }
  // keyGen
  for (const alg of ["md5", "aes-256-gcm"]) {
    assert.throws(() => c.keyGen(alg, key), (e) => /CRYPTO_ALGORITHM/.test(e.code ?? e.message));
  }
});

test("B74 policy: allowed algorithms list unchanged and complete", () => {
  assert.deepEqual(ALLOWED_CRYPTO_ALGORITHMS.signing, ["ed25519", "ml-dsa-65"]);
  assert.deepEqual(ALLOWED_CRYPTO_ALGORITHMS.kem, ["ml-kem-768", "x25519"]);
  for (const alg of ["ed25519", "ml-dsa-65", "ml-kem-768"]) {
    assert.equal(isAllowedAlgorithm(alg), true);
  }
});

test("B74 policy: hybrid paths use crypto-abstraction (static)", () => {
  const files = ["../../chain/pqc/hybrid-signature.js", "../../node/hybrid-signer.js", "../../node/hybrid-signature-verifier.js"];
  for (const f of files) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.match(src, /createCryptoAbstraction/, f + " must use crypto-abstraction");
  }
});
