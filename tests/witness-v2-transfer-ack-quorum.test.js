import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { canonicalizeWitnessV2Value } from "../node/witness-v2-canonical-json.js";
import { verifyWitnessV2TransferAcknowledgementQuorum } from "../node/witness-v2-transfer-ack-quorum.js";

const authorities = Array.from({ length: 4 }, (_, i) => {
  const seed = createHash("sha256").update(`SNN-WITNESS-V2-TEST-ONLY:quorum-authority-${i + 1}`).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]),
    format: "der", type: "pkcs8",
  });
  const publicKeyHex = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
  return { authorityId: `authority-${i + 1}`, keyId: `authority-key-${i + 1}`, publicKeyHex, privateKey };
});
const trust = { version: 1, keys: authorities.map(({ authorityId, keyId, publicKeyHex }) => ({ authorityId, keyId, publicKeyHex })) };
const base = {
  protocol: "SNN-WITNESS-TRANSFER-ACK-v2", chainId: "snn-testnet", validatorPublicKey: "11".repeat(32),
  signerInstanceId: "signer-test-01", authoritySetVersion: 1, transferId: "transfer-001",
  ownershipRecordDigest: "22".repeat(32), previousOwnershipRecordDigest: "33".repeat(32),
  oldOwnerId: "operator-a", newOwnerId: "operator-b", oldOwnerEpoch: 2, newOwnerEpoch: 3,
  oldFenceEpoch: 7, newFenceEpoch: 8, keyProviderId: "provider-test-1",
  keyProviderAttestationDigest: "44".repeat(32), providerSequence: 9,
  operationLogHighWatermark: 100, journalDigest: "55".repeat(32), issuedAtUnixMs: 0,
};
const digest = (value) => {
  const unsigned = { ...value }; delete unsigned.acknowledgementDigest;
  return createHash("sha256").update(canonicalizeWitnessV2Value(unsigned)).digest("hex");
};
function acknowledgement(index, overrides = {}) {
  const authority = authorities[index];
  const payload = {
    ...base, ...overrides, authorityId: authority.authorityId, authorityKeyId: authority.keyId,
    authorityControlSequence: 4 + index, statementSequence: 6 + index, acknowledgementDigest: "",
  };
  payload.acknowledgementDigest = digest(payload);
  const payloadBytes = canonicalizeWitnessV2Value(payload);
  const signatureHex = sign(null, Buffer.concat([
    Buffer.from("SNN-WITNESS-TRANSFER-ACK-v2\n"), payloadBytes,
  ]), authority.privateKey).toString("hex");
  return { payloadBytes, signatureHex };
}
const expected = {
  chainId: base.chainId, validatorPublicKey: base.validatorPublicKey, signerInstanceId: base.signerInstanceId,
  transferId: base.transferId, ownershipRecordDigest: base.ownershipRecordDigest,
  previousOwnershipRecordDigest: base.previousOwnershipRecordDigest, oldOwnerId: base.oldOwnerId,
  newOwnerId: base.newOwnerId, oldOwnerEpoch: base.oldOwnerEpoch, newOwnerEpoch: base.newOwnerEpoch,
  oldFenceEpoch: base.oldFenceEpoch, newFenceEpoch: base.newFenceEpoch, keyProviderId: base.keyProviderId,
  keyProviderAttestationDigest: base.keyProviderAttestationDigest, providerSequence: base.providerSequence,
  minimumOperationLogHighWatermark: 100,
};
const checkpoints = Object.fromEntries(authorities.map((a) => [a.authorityId, {
  lastAuthorityControlSequence: 3, lastStatementSequence: 5,
}]));
const ackSet = () => authorities.map((_, i) => acknowledgement(i));

test("accepts exactly three distinct, independently verified acknowledgements", () => {
  const result = verifyWitnessV2TransferAcknowledgementQuorum(ackSet().slice(0, 3), trust, expected, checkpoints);
  assert.equal(result.threshold, 3);
  assert.equal(result.authoritySetSize, 4);
  assert.deepEqual(result.authorities, ["authority-1", "authority-2", "authority-3"]);
  assert.equal(result.journalDigest, base.journalDigest);
});

test("accepts four matching acknowledgements while preserving authority-local sequences", () => {
  const result = verifyWitnessV2TransferAcknowledgementQuorum(ackSet(), trust, expected, checkpoints);
  assert.equal(result.acknowledgements.length, 4);
});

test("rejects fewer than three acknowledgements and duplicate authority identities", () => {
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(ackSet().slice(0, 2), trust, expected, checkpoints),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_QUORUM_NOT_MET");
  const set = ackSet();
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum([set[0], set[0], set[2]], trust, expected, checkpoints),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_DUPLICATE_AUTHORITY");
});

test("rejects a valid but conflicting fourth acknowledgement as equivocation", () => {
  const set = ackSet();
  set[3] = acknowledgement(3, { journalDigest: "66".repeat(32) });
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(set, trust, expected, checkpoints),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_EQUIVOCATION");
});

test("rejects a fourth acknowledgement with a conflicting operation-log watermark", () => {
  const set = ackSet();
  set[3] = acknowledgement(3, { operationLogHighWatermark: 101 });
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(set, trust, expected, checkpoints),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_EQUIVOCATION");
});

test("rejects missing per-authority durable checkpoints and stale signed sequences", () => {
  const missing = { ...checkpoints }; delete missing["authority-3"];
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(ackSet().slice(0, 3), trust, expected, missing),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_QUORUM_CHECKPOINT_REQUIRED");
  const stale = { ...checkpoints, "authority-2": { lastAuthorityControlSequence: 5, lastStatementSequence: 5 } };
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(ackSet().slice(0, 3), trust, expected, stale),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_CONTROL_SEQUENCE_ROLLBACK");
});

test("rejects invalid four-authority trust sets", () => {
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(ackSet(), { version: 1, keys: trust.keys.slice(0, 3) }, expected, checkpoints),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_QUORUM_TRUST_SET_INVALID");
  const duplicate = { version: 1, keys: [...trust.keys.slice(0, 3), { ...trust.keys[3], authorityId: trust.keys[0].authorityId }] };
  assert.throws(() => verifyWitnessV2TransferAcknowledgementQuorum(ackSet(), duplicate, expected, checkpoints),
    (e) => e.message === "WITNESS_V2_TRANSFER_ACK_QUORUM_TRUST_SET_INVALID");
});
