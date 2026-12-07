import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryProposalIntentModel } from "../tools/proposal-intent/reference-model.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-proposal-model-test",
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

test("first intent is reserved and an exact retry is idempotent", () => {
  const model = new InMemoryProposalIntentModel();
  assert.equal(model.reserve(request()).outcome, "reserved");
  assert.equal(model.reserve(request()).outcome, "duplicate");
  assert.equal(model.snapshotForTest().records.length, 1);
});

test("a changed block or canonical message conflicts in the same slot", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  assert.throws(() => model.reserve(request({
    blockHash: "e".repeat(64),
    canonicalMessageDigest: "f".repeat(64),
    requestId: "1".repeat(64),
  })), { code: "PROPOSAL_INTENT_SLOT_CONFLICT" });
  assert.equal(model.snapshotForTest().records[0][1].state, "CONFLICT");
  assert.equal(model.snapshotForTest().conflicts.length, 1);
  assert.throws(() => model.reconcile(request()), {
    code: "PROPOSAL_INTENT_QUARANTINED",
  });
});

test("polka round and certificate are part of the exact proposal binding", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  assert.throws(() => model.reserve(request({
    polkaRound: 3,
    polkaCertificateDigest: "e".repeat(64),
    requestId: "f".repeat(64),
  })), { code: "PROPOSAL_INTENT_SLOT_CONFLICT" });
});

test("key epoch, chain, validator, height, and round have separate slots", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  const variants = [
    request({ chainId: "snn-other" }),
    request({ validatorId: "e".repeat(64) }),
    request({ keyEpoch: 3 }),
    request({ height: 20 }),
    request({ round: 5 }),
  ];
  for (const candidate of variants) {
    assert.equal(model.reserve(candidate).outcome, "reserved");
  }
  assert.equal(model.snapshotForTest().records.length, 6);
});

test("signing is possible only after reservation and signature result is recorded before publish", () => {
  const model = new InMemoryProposalIntentModel();
  assert.throws(() => model.beginSigning(request()), {
    code: "PROPOSAL_INTENT_NOT_FOUND",
  });
  model.reserve(request());
  assert.equal(model.beginSigning(request()).state, "SIGNING");
  assert.equal(model.recordVerifiedSignature(request(), "e".repeat(64)).state, "SIGNED");
  assert.equal(model.publish(request()).state, "PUBLISHED");
  assert.equal(model.snapshotForTest().records[0][1].publicationCount, 1);
});

test("unknown signer outcome cannot start a new signing attempt for the slot", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  model.beginSigning(request());
  model.markUnknownOutcome(request());
  assert.throws(() => model.beginSigning(request()), {
    code: "PROPOSAL_INTENT_SIGNING_NOT_ALLOWED",
  });
  assert.equal(model.reconcile(request()).state, "UNKNOWN_OUTCOME");
});

test("exact signer reconciliation can durably record the original signature result", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  model.beginSigning(request());
  model.markUnknownOutcome(request());
  assert.equal(
    model.recordVerifiedSignature(request(), "e".repeat(64)).state,
    "SIGNED",
  );
});

test("restart from a captured snapshot recovers the exact unresolved request", () => {
  const beforeRestart = new InMemoryProposalIntentModel();
  beforeRestart.reserve(request());
  beforeRestart.beginSigning(request());
  beforeRestart.markUnknownOutcome(request());

  // This is an in-memory snapshot/restore simulation, not a disk durability test.
  const afterRestart = InMemoryProposalIntentModel.restoreForTest(
    beforeRestart.snapshotForTest(),
  );
  assert.equal(afterRestart.reconcile(request()).state, "UNKNOWN_OUTCOME");
  assert.throws(() => afterRestart.reserve(request({
    blockHash: "f".repeat(64),
    canonicalMessageDigest: "1".repeat(64),
    requestId: "2".repeat(64),
  })), { code: "PROPOSAL_INTENT_SLOT_CONFLICT" });
});

test("corrupt or malformed snapshots fail closed", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  const snapshot = model.snapshotForTest();
  snapshot.records[0][0] = "wrong-slot-key";
  assert.throws(() => InMemoryProposalIntentModel.restoreForTest(snapshot), {
    code: "PROPOSAL_INTENT_SNAPSHOT_INVALID",
  });
  assert.throws(() => model.reserve(request({ extra: true })), {
    code: "PROPOSAL_INTENT_REQUEST_INVALID",
  });
});

test("publishing before a verified signature is rejected", () => {
  const model = new InMemoryProposalIntentModel();
  model.reserve(request());
  assert.throws(() => model.publish(request()), {
    code: "PROPOSAL_INTENT_PUBLISH_NOT_ALLOWED",
  });
});
