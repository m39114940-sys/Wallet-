import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { fileURLToPath } from "node:url";
import { canonicalizeWitnessV2Value } from "../node/witness-v2-canonical-json.js";
import { verifyWitnessV2OwnershipRecord } from "../node/witness-v2-ownership-record.js";

const generator = fileURLToPath(new URL("../scripts/generate-witness-v2-golden-vectors.mjs", import.meta.url));
const vectors = JSON.parse(execFileSync(process.execPath, [generator], { encoding: "utf8" }));
const record = vectors.ownershipRecord;
const publicKeyFor = (label) => {
  const seed = createHash("sha256").update("SNN-WITNESS-V2-TEST-ONLY:" + label).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der",
    type: "pkcs8",
  });
  return createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
};
const policy = {
  version: 1,
  threshold: record.threshold,
  keys: record.signatures.map(({ keyId }) => ({
    keyId,
    publicKeyHex: publicKeyFor(keyId),
  })),
};
const expected = {
  chainId: record.payload.chainId,
  validatorPublicKey: record.payload.validatorPublicKey,
  signerInstanceId: record.payload.signerInstanceId,
  ownerId: record.payload.ownerId,
  ownerEpoch: record.payload.ownerEpoch,
  fenceEpoch: record.payload.fenceEpoch,
  transferId: record.payload.transferId,
  authoritySetVersion: record.payload.authoritySetVersion,
  keyProviderId: record.payload.keyProviderId,
  controlSequence: record.payload.controlSequence,
  previousRecordDigest: record.payload.previousRecordDigest,
  initialEnrollmentAuthorized: true,
};
const envelope = () => ({
  protocol: "SNN-WITNESS-OWNERSHIP-RECORD-v2",
  payload: structuredClone(record.payload),
  signatures: structuredClone(record.signatures),
});
const bytes = (value) => canonicalizeWitnessV2Value(value);

test("verifies a canonical ownership record with the configured threshold", () => {
  const result = verifyWitnessV2OwnershipRecord(bytes(envelope()), policy, expected);
  assert.equal(result.recordDigest, record.digest);
  assert.equal(result.controlKeySetVersion, 1);
  assert.equal(result.payload.ownerEpoch, 2);
});

test("rejects non-canonical bytes and duplicate JSON members at the raw boundary", () => {
  const canonical = bytes(envelope());
  assert.throws(() => verifyWitnessV2OwnershipRecord(
    Buffer.concat([Buffer.from(" "), canonical]), policy, expected),
  (error) => error.message === "WITNESS_V2_NON_CANONICAL_BYTES");

  const duplicate = Buffer.from('{"protocol":"SNN-WITNESS-OWNERSHIP-RECORD-v2","protocol":"SNN-WITNESS-OWNERSHIP-RECORD-v2","payload":{},"signatures":[]}', "utf8");
  assert.throws(() => verifyWitnessV2OwnershipRecord(duplicate, policy, expected),
    (error) => error.message === "WITNESS_V2_DUPLICATE_JSON_KEY");
});

test("rejects a signature set below the pinned threshold", () => {
  const value = envelope();
  value.signatures = value.signatures.slice(0, 2);
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(value), policy, expected),
    (error) => error.message === "WITNESS_V2_OWNERSHIP_THRESHOLD_NOT_MET");
});

test("rejects a tampered ownership signature", () => {
  const value = envelope();
  value.signatures[0].signature = (value.signatures[0].signature[0] === "0" ? "1" : "0") +
    value.signatures[0].signature.slice(1);
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(value), policy, expected),
    (error) => error.message === "WITNESS_V2_OWNERSHIP_SIGNATURE_INVALID");
});

test("rejects an ownership record whose digest does not match its payload", () => {
  const value = envelope();
  value.payload.ownerId = "attacker";
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(value), policy, expected),
    (error) => error.message === "WITNESS_V2_OWNERSHIP_DIGEST_MISMATCH");
});

test("rejects stale owner and fence epochs against independently supplied expected state", () => {
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()), policy,
    { ...expected, ownerEpoch: expected.ownerEpoch + 1 }),
  (error) => error.message === "WITNESS_V2_OWNER_EPOCH_MISMATCH");
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()), policy,
    { ...expected, fenceEpoch: expected.fenceEpoch + 1 }),
  (error) => error.message === "WITNESS_V2_FENCE_EPOCH_MISMATCH");
});

test("rejects duplicate, unsorted, unknown, and invalid control signatures", () => {
  const duplicate = envelope();
  duplicate.signatures[1] = structuredClone(duplicate.signatures[0]);
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(duplicate), policy, expected),
    (error) => error.message === "WITNESS_V2_DUPLICATE_CONTROL_KEY");

  const unsorted = envelope();
  unsorted.signatures.reverse();
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(unsorted), policy, expected),
    (error) => error.message === "WITNESS_V2_CONTROL_SIGNATURE_ORDER_INVALID");

  const unknown = envelope();
  unknown.signatures[0].keyId = "aaa-unknown";
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(unknown), policy, expected),
    (error) => error.message === "WITNESS_V2_UNKNOWN_CONTROL_KEY");
});

test("rejects an unapproved initial enrollment with a null predecessor", () => {
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()), policy,
    { ...expected, initialEnrollmentAuthorized: false }),
  (error) => error.message === "WITNESS_V2_INITIAL_ENROLLMENT_NOT_AUTHORIZED");
});

test("rejects unknown payload fields and trust-set version mismatch", () => {
  const unknown = envelope();
  unknown.payload.extra = true;
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(unknown), policy, expected),
    (error) => error.message === "WITNESS_V2_OWNERSHIP_SCHEMA_INVALID");

  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()),
    { ...policy, version: 2 }, expected),
  (error) => error.message === "WITNESS_V2_OWNERSHIP_SCHEMA_INVALID");
});

test("rejects a signature from a revoked control key", () => {
  const revokedPolicy = {
    ...policy,
    threshold: 2,
    keys: policy.keys.map((key, index) => ({ ...key, revoked: index === 0 })),
  };
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()), revokedPolicy, expected),
    (error) => error.message === "WITNESS_V2_REVOKED_CONTROL_KEY");
});

test("rejects invalid local trust policies, including duplicate public keys", () => {
  const duplicateKey = { ...policy, keys: [
    policy.keys[0],
    { keyId: "another-id", publicKeyHex: policy.keys[0].publicKeyHex },
    policy.keys[2],
  ] };
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()), duplicateKey, expected),
    (error) => error.message === "WITNESS_V2_CONTROL_TRUST_POLICY_INVALID");

  const nonAsciiKey = { ...policy, keys: policy.keys.map((key, index) =>
    index === 0 ? { ...key, keyId: "contrôle" } : key) };
  assert.throws(() => verifyWitnessV2OwnershipRecord(bytes(envelope()), nonAsciiKey, expected),
    (error) => error.message === "WITNESS_V2_CONTROL_TRUST_POLICY_INVALID");
});
