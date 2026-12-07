import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryProposalIntentModel } from "../tools/proposal-intent/reference-model.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-proposal-snapshot-test",
  validatorId: "a".repeat(64),
  keyEpoch: 2,
  height: 19,
  round: 4,
  operation: "proposal",
  canonicalMessageDigest: "b".repeat(64),
  blockHash: "c".repeat(64),
  polkaRound: -1,
  polkaCertificateDigest: null,
  protocolVersion: "snn-v1",
  suite: "ed25519-test",
  requestId: "d".repeat(64),
  ...overrides,
});

const signedSnapshot = () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  model.beginSigning(request());
  model.recordVerifiedSignature(request(), "e".repeat(64));
  return model.snapshotForTest();
};

test("restore rejects a SIGNED record without a signature digest", () => {
  const snapshot = signedSnapshot();
  snapshot.records[0][1].signatureDigest = null;
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest(snapshot), {
    code: "PROPOSAL_INTENT_SNAPSHOT_INVALID",
  });
});

test("restore rejects a pre-signing state carrying a signature digest", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  const snapshot = model.snapshotForTest();
  snapshot.records[0][1].signatureDigest = "e".repeat(64);
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest(snapshot), {
    code: "PROPOSAL_INTENT_SNAPSHOT_INVALID",
  });
});

test("restore rejects publication metadata inconsistent with lifecycle state", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  const reserved = model.snapshotForTest();
  reserved.records[0][1].publicationCount = 1;
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest(reserved), {
    code: "PROPOSAL_INTENT_SNAPSHOT_INVALID",
  });

  const signed = signedSnapshot();
  signed.records[0][1].state = "PUBLISHED";
  signed.records[0][1].publicationCount = 0;
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest(signed), {
    code: "PROPOSAL_INTENT_SNAPSHOT_INVALID",
  });
});

test("restore rejects malformed or unrelated conflict evidence", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest({
    ...model.snapshotForTest(),
    conflicts: [{ slot: "forged", accepted: request(), rejected: request({ requestId: "f".repeat(64) }) }],
  }), { code: "PROPOSAL_INTENT_SNAPSHOT_INVALID" });
});

test("restore requires every CONFLICT record to have matching evidence", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  assert.throws(() => model.reserve(request({
    blockHash: "f".repeat(64),
    canonicalMessageDigest: "1".repeat(64),
    requestId: "2".repeat(64),
  })), { code: "PROPOSAL_INTENT_SLOT_CONFLICT" });
  const snapshot = model.snapshotForTest();
  snapshot.conflicts = [];
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest(snapshot), {
    code: "PROPOSAL_INTENT_SNAPSHOT_INVALID",
  });
});

test("restore accepts a valid signed and published lifecycle snapshot", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  model.beginSigning(request());
  model.recordVerifiedSignature(request(), "e".repeat(64));
  model.publish(request());
  model.publish(request());
  const restored = InMemoryProposalIntentModel.restoreForTest(model.snapshotForTest());
  assert.equal(restored.reconcile(request()).state, "PUBLISHED");
  assert.equal(restored.snapshotForTest().records[0][1].publicationCount, 2);
});
