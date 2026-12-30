import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ALLOWED_CRYPTO_ALGORITHMS,
  isAllowedAlgorithm,
  assertAlgorithmAllowed,
  assertKeyUsage,
  domainContext,
  deriveStorageKey,
  deriveSigningKey,
} from "../../chain/pqc/policy.js";

test("B70 policy: known algorithms allowed", () => {
  for (const alg of ["ed25519", "ml-dsa-65", "ml-kem-768", "aes-256-gcm", "hkdf-sha256", "pbkdf2-sha256"]) {
    assert.equal(isAllowedAlgorithm(alg), true);
    assert.doesNotThrow(() => assertAlgorithmAllowed(alg));
  }
});

test("B70 policy: unknown algorithm rejected", () => {
  assert.equal(isAllowedAlgorithm("rot13"), false);
  assert.throws(() => assertAlgorithmAllowed("rot13"), (e) => e.code === "CRYPTO_ALGORITHM_NOT_ALLOWED");
});

test("B70 policy: deprecated algorithm rejected", () => {
  assert.equal(isAllowedAlgorithm("md5"), false);
  assert.throws(() => assertAlgorithmAllowed("md5"), (e) => e.code === "CRYPTO_ALGORITHM_DEPRECATED");
});

test("B70 policy: category enforcement", () => {
  assert.throws(() => assertAlgorithmAllowed("aes-256-gcm", "signing"), (e) => e.code === "CRYPTO_ALGORITHM_NOT_ALLOWED");
  assert.doesNotThrow(() => assertAlgorithmAllowed("ed25519", "signing"));
});

test("B70 policy: key usage mismatch rejected", () => {
  assert.throws(() => assertKeyUsage("signing", "encryption"), (e) => e.code === "CRYPTO_KEY_USAGE_MISMATCH");
  assert.doesNotThrow(() => assertKeyUsage("signing", "signing"));
});

test("B70 policy: domain context canonical", () => {
  const d = domainContext({ protocol: "snn", chainId: "c1", purpose: "tx", version: 1 });
  assert.equal(d, "snn|c1|tx|1");
  assert.throws(() => domainContext({ protocol: "", chainId: "c1", purpose: "tx", version: 1 }));
});

test("B70 policy: storage and signing keys differ", () => {
  const seed = new Uint8Array(32).fill(7);
  const a = deriveStorageKey(seed, { chainId: "c1" });
  const b = deriveSigningKey(seed, { chainId: "c1" });
  assert.notEqual(Buffer.from(a).toString("hex"), Buffer.from(b).toString("hex"));
  assert.equal(a.length, 32);
});
