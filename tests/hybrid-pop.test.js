import { webcrypto } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeHybridKeyId } from "../node/hybrid-key-id.js";
import {
  buildPopChallenge,
  signPopChallenge,
  verifyPopProof,
  POP_MLDSA_CONTEXT,
} from "../node/hybrid-pop.js";

const subtle = webcrypto.subtle;
const [major, minor] = process.versions.node.split(".").map(Number);
const supportsNativeMlDsa = major > 24 || (major === 24 && minor >= 8);

// ML-DSA-65 with a non-empty context needs Node.js 24.8.0+. Same gate as hybrid-signature-verifier.test.js.
const skip = !supportsNativeMlDsa && "Node.js 24.8.0+ required for ML-DSA-65 context support";

async function makeKeys() {
  const ed = await subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const ml = await subtle.generateKey({ name: "ML-DSA-65" }, true, ["sign", "verify"]);
  const edPublic = Buffer.from(await subtle.exportKey("raw", ed.publicKey));
  const mlPublic = Buffer.from(await subtle.exportKey("raw-public", ml.publicKey));
  return {
    ed25519PrivateKey: ed.privateKey,
    mldsa65PrivateKey: ml.privateKey,
    ed25519PublicKey: edPublic,
    mldsa65PublicKey: mlPublic,
  };
}

function paramsFor(keys, overrides = {}) {
  return {
    chainId: "snn-test-1",
    validatorId: "validator-a",
    keyEpoch: 3,
    activationHeight: 500,
    retirementHeight: null,
    ed25519KeyId: computeHybridKeyId("ed25519", keys.ed25519PublicKey),
    mldsa65KeyId: computeHybridKeyId("mldsa65", keys.mldsa65PublicKey),
    registrationNonce: Buffer.alloc(32, 7),
    ...overrides,
  };
}

async function verifyWith(keys, params, proof, nonce = params.registrationNonce) {
  return verifyPopProof({
    params,
    expectedNonce: nonce,
    ed25519PublicKey: keys.ed25519PublicKey,
    mldsa65PublicKey: keys.mldsa65PublicKey,
    proof,
  });
}

test("challenge starts with the PoP domain and is deterministic", () => {
  const keys = { ed25519PublicKey: Buffer.alloc(32, 1), mldsa65PublicKey: Buffer.alloc(1952, 2) };
  const params = paramsFor(keys);
  const challenge = buildPopChallenge(params);
  assert.equal(challenge.subarray(0, 17).toString("ascii"), "SNN-HYBRID-POP-v1");
  assert.deepEqual(buildPopChallenge(params), challenge);
});

test("field boundary is unambiguous: different splits never produce the same challenge", () => {
  const keys = { ed25519PublicKey: Buffer.alloc(32, 1), mldsa65PublicKey: Buffer.alloc(1952, 2) };
  const a = buildPopChallenge(paramsFor(keys, { chainId: "ab", validatorId: "c" }));
  const b = buildPopChallenge(paramsFor(keys, { chainId: "a", validatorId: "bc" }));
  assert.notDeepEqual(a, b);
});

test("retirement height must be above activation height", () => {
  const keys = { ed25519PublicKey: Buffer.alloc(32, 1), mldsa65PublicKey: Buffer.alloc(1952, 2) };
  assert.throws(() => buildPopChallenge(paramsFor(keys, { retirementHeight: 500 })), { code: "HYBRID_POP_FIELD_INVALID" });
});

test("valid proof from both keys is accepted", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  const proof = await signPopChallenge(params, keys);
  assert.equal(await verifyWith(keys, params, proof), true);
});

test("Ed25519 signature alone or ML-DSA-65 signature alone is not a proof", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  const proof = await signPopChallenge(params, keys);
  const other = await makeKeys();
  const badEd = await signPopChallenge(params, { ...keys, ed25519PrivateKey: other.ed25519PrivateKey });
  assert.equal(await verifyWith(keys, params, { ...proof, ed25519Signature: badEd.ed25519Signature }), false);
  const badMl = await signPopChallenge(params, { ...keys, mldsa65PrivateKey: other.mldsa65PrivateKey });
  assert.equal(await verifyWith(keys, params, { ...proof, mldsa65Signature: badMl.mldsa65Signature }), false);
});

test("consensus-context signature is not accepted as a proof of possession", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  const challenge = buildPopChallenge(params);
  const ed = Buffer.from(await subtle.sign("Ed25519", keys.ed25519PrivateKey, challenge));
  const ml = Buffer.from(await subtle.sign(
    { name: "ML-DSA-65", context: Buffer.from("SNN-CONSENSUS-HYBRID-v1", "ascii") },
    keys.mldsa65PrivateKey,
    challenge,
  ));
  assert.notEqual(POP_MLDSA_CONTEXT.toString("ascii"), "SNN-CONSENSUS-HYBRID-v1");
  assert.equal(await verifyWith(keys, params, { ed25519Signature: ed, mldsa65Signature: ml }), false);
});

test("replay with a different registration nonce is rejected", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  const proof = await signPopChallenge(params, keys);
  assert.equal(await verifyWith(keys, params, proof, Buffer.alloc(32, 9)), false);
});

test("each challenge field changed by one unit is rejected", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  const proof = await signPopChallenge(params, keys);
  const changes = [
    { chainId: "snn-test-2" },
    { validatorId: "validator-b" },
    { keyEpoch: 4 },
    { activationHeight: 501 },
    { retirementHeight: 900 },
    { registrationNonce: Buffer.alloc(32, 8) },
  ];
  for (const change of changes) {
    const altered = { ...params, ...change };
    assert.equal(await verifyWith(keys, altered, proof, altered.registrationNonce), false, JSON.stringify(Object.keys(change)));
  }
});

test("key identifiers that do not match the supplied keys are rejected", { skip }, async () => {
  const keys = await makeKeys();
  const other = await makeKeys();
  const params = paramsFor(keys);
  const proof = await signPopChallenge(params, keys);
  const wrong = { ...params, mldsa65KeyId: computeHybridKeyId("mldsa65", other.mldsa65PublicKey) };
  assert.equal(await verifyWith(keys, wrong, proof, wrong.registrationNonce), false);
});

test("truncated or padded signatures are rejected", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  const proof = await signPopChallenge(params, keys);
  assert.equal(await verifyWith(keys, params, { ...proof, ed25519Signature: proof.ed25519Signature.subarray(0, 63) }), false);
  assert.equal(await verifyWith(keys, params, { ...proof, mldsa65Signature: Buffer.concat([proof.mldsa65Signature, Buffer.alloc(1)]) }), false);
});

test("malformed proof objects and inputs are rejected without throwing", { skip }, async () => {
  const keys = await makeKeys();
  const params = paramsFor(keys);
  assert.equal(await verifyWith(keys, params, null), false);
  assert.equal(await verifyWith(keys, params, { ed25519Signature: Buffer.alloc(64) }), false);
  assert.equal(await verifyWith(keys, params, { ed25519Signature: "x", mldsa65Signature: "y" }), false);
});
