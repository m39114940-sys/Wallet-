import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { fileURLToPath } from "node:url";
import { canonicalizeWitnessV2Value } from "../node/witness-v2-canonical-json.js";
import { verifyWitnessV2KeyFenceAttestation } from "../node/witness-v2-key-fence-attestation.js";

const generator = fileURLToPath(new URL("../scripts/generate-witness-v2-golden-vectors.mjs", import.meta.url));
const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
const vector = vectors.keyProviderAttestation;
const payload = vector.payload;
const seed = createHash("sha256").update("SNN-WITNESS-V2-TEST-ONLY:provider-1").digest();
const privateKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8",
});
const publicKeyHex = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const trust = { version: 1, keys: [{ keyId: "provider-1", publicKeyHex }] };
const expected = {
  keyProviderId: payload.keyProviderId, challenge: payload.challenge, chainId: payload.chainId,
  validatorPublicKey: payload.validatorPublicKey, signerInstanceId: payload.signerInstanceId,
  ownerId: payload.ownerId, activeOwnerEpoch: payload.activeOwnerEpoch,
  activeFenceEpoch: payload.activeFenceEpoch, operationId: payload.operationId,
  requestDigest: payload.requestDigest, lastProviderSequence: 0,
};
const bytes = (value) => canonicalizeWitnessV2Value(value);
const signPayload = (value) => sign(null,
  Buffer.concat([Buffer.from("SNN-WITNESS-KEY-FENCE-ATTESTATION-v2\\n"), bytes(value)]), privateKey).toString("hex");
const clone = () => structuredClone(payload);

test("verifies canonical provider fence attestation against pinned key and operation context", () => {
  const result = verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature, trust, expected);
  assert.equal(result.attestationDigest, vector.digest);
  assert.equal(result.providerSequence, 1);
});

test("rejects challenge and operation-context substitution even with a valid provider signature", () => {
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature,
    trust, { ...expected, challenge: "66".repeat(32) }),
  (error) => error.message === "WITNESS_V2_CHALLENGE_MISMATCH");
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature,
    trust, { ...expected, operationId: "77".repeat(32) }),
  (error) => error.message === "WITNESS_V2_PROVIDER_CONTEXT_MISMATCH");
});

test("rejects provider sequence replay and rollback", () => {
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature,
    trust, { ...expected, lastProviderSequence: 1 }),
  (error) => error.message === "WITNESS_V2_PROVIDER_SEQUENCE_ROLLBACK");
});

test("rejects signed claims that fencing or idempotency is disabled", () => {
  for (const [field, code] of [["fenceEnforced", "WITNESS_V2_FENCE_NOT_ENFORCED"],
    ["idempotencyEnforced", "WITNESS_V2_IDEMPOTENCY_NOT_ENFORCED"]]) {
    const changed = clone();
    changed[field] = false;
    const unsigned = { ...changed };
    delete unsigned.attestationDigest;
    changed.attestationDigest = createHash("sha256").update(bytes(unsigned)).digest("hex");
    assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(changed), signPayload(changed), trust, expected),
      (error) => error.message === code);
  }
});

test("rejects wrong provider key, revoked key, and trust-set version mismatch", () => {
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature,
    { version: 1, keys: [{ keyId: "other", publicKeyHex }] }, expected),
  (error) => error.message === "WITNESS_V2_PROVIDER_KEY_NOT_TRUSTED");
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature,
    { version: 1, keys: [{ keyId: "provider-1", publicKeyHex, revoked: true }] }, expected),
  (error) => error.message === "WITNESS_V2_PROVIDER_KEY_REVOKED");
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), vector.signatures[0].signature,
    { version: 2, keys: [{ keyId: "provider-1", publicKeyHex }] }, expected),
  (error) => error.message === "WITNESS_V2_PROVIDER_TRUST_POLICY_INVALID");
});

test("rejects altered signatures, digest mismatch, and noncanonical bytes", () => {
  const altered = vector.signatures[0].signature.replace(/^./, vector.signatures[0].signature[0] === "0" ? "1" : "0");
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(payload), altered, trust, expected),
    (error) => error.message === "WITNESS_V2_PROVIDER_SIGNATURE_INVALID");
  const changed = clone();
  changed.ownerId = "attacker";
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(bytes(changed), vector.signatures[0].signature, trust, expected),
    (error) => error.message === "WITNESS_V2_PROVIDER_DIGEST_MISMATCH");
  assert.throws(() => verifyWitnessV2KeyFenceAttestation(Buffer.concat([Buffer.from(" "), bytes(payload)]),
    vector.signatures[0].signature, trust, expected),
  (error) => error.message === "WITNESS_V2_NON_CANONICAL_BYTES");
});
