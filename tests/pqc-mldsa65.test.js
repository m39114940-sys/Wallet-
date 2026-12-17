import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ML_DSA_65, keygen, sign, verify } from "../chain/pqc/mldsa65.js";
import { PQC_ACTIVATION_STATUS, assertActivationAllowed, createMlDsa65Provider } from "../chain/pqc/provider.js";

// These checks pin the implementation to the official NIST ACVP vectors for ML-DSA-65
// (external interface, pure mode) and to the security behaviour the provider boundary
// promises. Activation of the scheme itself is deliberately still refused.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/pqc/mldsa65-acvp.json"), "utf8"));
const hex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const zeros = () => new Uint8Array(32);

test("ML-DSA-65 reproduces the pinned ACVP key generation vector", () => {
  for (const vector of FIXTURE.keyGen) {
    const pair = keygen(hex(vector.seed));
    assert.equal(pair.publicKey.length, ML_DSA_65.publicKeyBytes);
    assert.equal(pair.secretKey.length, ML_DSA_65.secretKeyBytes);
    assert.equal(Buffer.from(pair.publicKey).toString("hex"), vector.pk.toLowerCase());
    assert.equal(Buffer.from(pair.secretKey).toString("hex"), vector.sk.toLowerCase());
  }
});

test("ML-DSA-65 reproduces the pinned ACVP signature generation vectors", () => {
  for (const vector of FIXTURE.sigGen) {
    const signature = sign(hex(vector.sk), hex(vector.message), {
      context: hex(vector.context ?? ""),
      randomness: vector.deterministic ? zeros() : hex(vector.rnd),
    });
    assert.equal(signature.length, ML_DSA_65.signatureBytes);
    assert.equal(Buffer.from(signature).toString("hex"), vector.signature.toLowerCase());
  }
});

test("ML-DSA-65 matches the pinned ACVP verification vectors, positive and negative", () => {
  for (const vector of FIXTURE.sigVer) {
    const accepted = verify(hex(vector.pk), hex(vector.message), hex(vector.signature), {
      context: hex(vector.context ?? ""),
    });
    assert.equal(accepted, vector.expected, "tc " + vector.tcId);
  }
});

test("verification rejects tampering, wrong keys, wrong lengths and a changed context", () => {
  const pair = keygen(new Uint8Array(32).fill(0x2a));
  const message = new TextEncoder().encode("smartnode post-quantum probe");
  const context = new Uint8Array(16).fill(7);
  const signature = sign(pair.secretKey, message, { context, randomness: zeros() });
  assert.equal(verify(pair.publicKey, message, signature, { context }), true);
  for (const position of [0, 47, 48, 500, 3247, 3248, 3308]) {
    const tampered = Uint8Array.from(signature);
    tampered[position] ^= 0x01;
    assert.equal(verify(pair.publicKey, message, tampered, { context }), false, "byte " + position);
  }
  const altered = Uint8Array.from(message);
  altered[0] ^= 0x01;
  assert.equal(verify(pair.publicKey, altered, signature, { context }), false);
  assert.equal(verify(pair.publicKey, message, signature, { context: new Uint8Array(15) }), false);
  assert.equal(verify(pair.publicKey, message, signature), false);
  assert.equal(verify(keygen(new Uint8Array(32).fill(0x2b)).publicKey, message, signature, { context }), false);
  assert.equal(verify(pair.publicKey, message, signature.subarray(0, signature.length - 1), { context }), false);
  assert.equal(verify(pair.publicKey.subarray(0, 1951), message, signature, { context }), false);
});

test("signing is hedged by default and every signature verifies", () => {
  const pair = keygen(new Uint8Array(32).fill(0x11));
  const message = new TextEncoder().encode("hedged signing");
  const first = sign(pair.secretKey, message);
  const second = sign(pair.secretKey, message);
  assert.notEqual(Buffer.from(first).toString("hex"), Buffer.from(second).toString("hex"));
  assert.equal(verify(pair.publicKey, message, first), true);
  assert.equal(verify(pair.publicKey, message, second), true);
});

test("the context length is bounded and a longer context is refused", () => {
  const pair = keygen(new Uint8Array(32).fill(0x12));
  const message = new TextEncoder().encode("context bound");
  assert.throws(() => sign(pair.secretKey, message, { context: new Uint8Array(256) }));
  const longest = sign(pair.secretKey, message, { context: new Uint8Array(255), randomness: zeros() });
  assert.equal(verify(pair.publicKey, message, longest, { context: new Uint8Array(255) }), true);
});

test("the provider boundary refuses activation and never falls back", () => {
  assert.equal(PQC_ACTIVATION_STATUS.state, "inactive");
  assert.equal(PQC_ACTIVATION_STATUS.consensusEnabled, false);
  assert.throws(() => assertActivationAllowed("activate"));
  const provider = createMlDsa65Provider();
  assert.equal(provider.algorithm, "ml-dsa-65");
  const pair = provider.keygen(new Uint8Array(32).fill(0x13));
  const message = new TextEncoder().encode("provider");
  const signature = provider.sign(pair.secretKey, message, { randomness: zeros() });
  assert.equal(provider.verify(pair.publicKey, message, signature), true);
  assert.equal(provider.verify(pair.publicKey, message, new Uint8Array(3309)), false);
  assert.equal(provider.verify(pair.publicKey.subarray(0, 10), message, signature), false);
});
