import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { canonicalizeWitnessV2Value } from "../node/witness-v2-canonical-json.js";
import { verifyWitnessV2TransferAcknowledgement } from "../node/witness-v2-transfer-ack.js";

const seed = createHash("sha256").update("SNN-WITNESS-V2-TEST-ONLY:authority-1").digest();
const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
const publicKeyHex = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const trust = { version: 1, keys: [{ authorityId: "authority-1", keyId: "authority-key-1", publicKeyHex }] };
const payload = {
  protocol: "SNN-WITNESS-TRANSFER-ACK-v2", chainId: "snn-testnet", validatorPublicKey: "11".repeat(32),
  signerInstanceId: "signer-test-01", authoritySetVersion: 1, authorityId: "authority-1", authorityKeyId: "authority-key-1",
  transferId: "transfer-001", ownershipRecordDigest: "22".repeat(32), previousOwnershipRecordDigest: "33".repeat(32),
  oldOwnerId: "operator-a", newOwnerId: "operator-b", oldOwnerEpoch: 2, newOwnerEpoch: 3,
  oldFenceEpoch: 7, newFenceEpoch: 8, keyProviderId: "provider-test-1", keyProviderAttestationDigest: "44".repeat(32),
  providerSequence: 9, authorityControlSequence: 4, operationLogHighWatermark: 100,
  journalDigest: "55".repeat(32), statementSequence: 6, issuedAtUnixMs: 0, acknowledgementDigest: "",
};
const digest = (value) => {
  const unsigned = { ...value }; delete unsigned.acknowledgementDigest;
  return createHash("sha256").update(canonicalizeWitnessV2Value(unsigned)).digest("hex");
};
payload.acknowledgementDigest = digest(payload);
const bytes = (value) => canonicalizeWitnessV2Value(value);
const signature = (value) => sign(null,
  Buffer.concat([Buffer.from("SNN-WITNESS-TRANSFER-ACK-v2\n"), bytes(value)]), privateKey).toString("hex");
const sig = signature(payload);
const expected = {
  chainId: payload.chainId, validatorPublicKey: payload.validatorPublicKey, signerInstanceId: payload.signerInstanceId,
  transferId: payload.transferId, ownershipRecordDigest: payload.ownershipRecordDigest,
  previousOwnershipRecordDigest: payload.previousOwnershipRecordDigest, oldOwnerId: payload.oldOwnerId, newOwnerId: payload.newOwnerId,
  oldOwnerEpoch: payload.oldOwnerEpoch, newOwnerEpoch: payload.newOwnerEpoch, oldFenceEpoch: payload.oldFenceEpoch,
  newFenceEpoch: payload.newFenceEpoch, keyProviderId: payload.keyProviderId,
  keyProviderAttestationDigest: payload.keyProviderAttestationDigest, providerSequence: payload.providerSequence,
  lastAuthorityControlSequence: 3, lastStatementSequence: 5, minimumOperationLogHighWatermark: 100,
};
const clone = () => structuredClone(payload);

test("verifies a signed canonical transfer acknowledgement bound to the expected transition", () => {
  const result = verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust, expected);
  assert.equal(result.acknowledgementDigest, payload.acknowledgementDigest);
  assert.equal(result.authorityId, "authority-1");
});

test("rejects owner/fence epoch regression and predecessor or provider binding mismatch", () => {
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust,
    { ...expected, newOwnerEpoch: 2 }), (e) => e.message === "WITNESS_V2_TRANSFER_ACK_EPOCH_MISMATCH");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust,
    { ...expected, previousOwnershipRecordDigest: "66".repeat(32) }),
  (e) => e.message === "WITNESS_V2_TRANSFER_ACK_DIGEST_BINDING_MISMATCH");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust,
    { ...expected, providerSequence: 10 }), (e) => e.message === "WITNESS_V2_TRANSFER_ACK_CONTEXT_MISMATCH");
});

test("rejects stale authority control, statement, and operation-log checkpoints", () => {
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust,
    { ...expected, lastAuthorityControlSequence: 4 }), (e) => e.message === "WITNESS_V2_TRANSFER_ACK_CONTROL_SEQUENCE_ROLLBACK");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust,
    { ...expected, lastStatementSequence: 6 }), (e) => e.message === "WITNESS_V2_TRANSFER_ACK_STATEMENT_SEQUENCE_ROLLBACK");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig, trust,
    { ...expected, minimumOperationLogHighWatermark: 101 }), (e) => e.message === "WITNESS_V2_TRANSFER_ACK_OPERATION_LOG_ROLLBACK");
});

test("rejects untrusted, revoked, or wrong-version authorities", () => {
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig,
    { version: 2, keys: trust.keys }, expected), (e) => e.message === "WITNESS_V2_TRANSFER_ACK_TRUST_POLICY_INVALID");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig,
    { version: 1, keys: [{ ...trust.keys[0], revoked: true }] }, expected),
  (e) => e.message === "WITNESS_V2_TRANSFER_ACK_AUTHORITY_REVOKED");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig,
    { version: 1, keys: [{ ...trust.keys[0], authorityId: "authority-other" }] }, expected),
  (e) => e.message === "WITNESS_V2_TRANSFER_ACK_AUTHORITY_NOT_TRUSTED");
});

test("rejects altered signatures, bad digest, noncanonical bytes, and initial-enrollment null predecessor", () => {
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(payload), sig.replace(/^./, sig[0] === "0" ? "1" : "0"), trust, expected),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_SIGNATURE_INVALID");
  const changed = clone(); changed.newOwnerId = "attacker";
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(changed), sig, trust, expected),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_DIGEST_MISMATCH");
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(Buffer.concat([Buffer.from(" "), bytes(payload)]), sig, trust, expected),
    (e) => e.message === "WITNESS_V2_NON_CANONICAL_BYTES");
  const initial = clone(); initial.previousOwnershipRecordDigest = null; initial.acknowledgementDigest = digest(initial);
  assert.throws(() => verifyWitnessV2TransferAcknowledgement(bytes(initial), signature(initial), trust, expected),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_INITIAL_ENROLLMENT_REQUIRES_SEPARATE_CEREMONY");
});
