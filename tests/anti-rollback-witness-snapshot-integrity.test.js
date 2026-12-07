import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryWitnessReferenceModel } from "../tools/anti-rollback-witness/reference-model.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-witness-snapshot-test",
  validatorId: "a".repeat(64),
  keyEpoch: 2,
  height: 19,
  round: 4,
  operation: "prevote",
  payloadDigest: "b".repeat(64),
  requestId: "c".repeat(64),
  policyGeneration: 7,
  ...overrides,
});

const conflictingRequest = () => request({
  payloadDigest: "d".repeat(64),
  requestId: "e".repeat(64),
});

const snapshotWithConflict = () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  assert.throws(() => witness.reserve(conflictingRequest()), { code: "WITNESS_SLOT_CONFLICT" });
  return witness.snapshotForTest();
};

test("restoreForTest round-trips valid reservations and conflict evidence", () => {
  const snapshot = snapshotWithConflict();
  const restored = InMemoryWitnessReferenceModel.restoreForTest(snapshot);
  assert.equal(restored.reconcile(request()).witnessSequence, 1);
  assert.equal(restored.snapshotForTest().sequence, 1);
  assert.equal(restored.snapshotForTest().conflicts.length, 1);
});

test("repeated delivery of the same conflict is idempotent and remains restorable", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  assert.throws(() => witness.reserve(conflictingRequest()), { code: "WITNESS_SLOT_CONFLICT" });
  assert.throws(() => witness.reserve(conflictingRequest()), { code: "WITNESS_SLOT_CONFLICT" });
  const snapshot = witness.snapshotForTest();
  assert.equal(snapshot.conflicts.length, 1);
  const restored = InMemoryWitnessReferenceModel.restoreForTest(snapshot);
  assert.equal(restored.snapshotForTest().conflicts.length, 1);
});

test("restore rejects a sequence that does not account for every reservation", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  const snapshot = witness.snapshotForTest();
  snapshot.sequence = 0;
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(snapshot), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});

test("restore rejects duplicate or non-contiguous witness sequence values", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  witness.reserve(request({ height: 20, requestId: "d".repeat(64) }));
  const snapshot = witness.snapshotForTest();
  snapshot.records[1][1].witnessSequence = 1;
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(snapshot), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});

test("restore rejects conflict evidence that does not match the accepted reservation", () => {
  const snapshot = snapshotWithConflict();
  snapshot.conflicts[0].accepted.payloadDigest = "f".repeat(64);
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(snapshot), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});

test("restore rejects conflict evidence for another slot or policy generation", () => {
  const snapshot = snapshotWithConflict();
  snapshot.conflicts[0].rejected.height = 20;
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(snapshot), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});

test("restore rejects unknown fields and a receipt from another policy generation", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  const extra = witness.snapshotForTest();
  extra.unrecognized = true;
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(extra), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });

  const stale = witness.snapshotForTest();
  stale.records[0][1].policyGeneration = 8;
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(stale), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});

test("restore rejects duplicate conflict evidence instead of accepting ambiguous history", () => {
  const snapshot = snapshotWithConflict();
  snapshot.conflicts.push(structuredClone(snapshot.conflicts[0]));
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(snapshot), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});

test("restore rejects a malformed schema key set without delimiter-based key collisions", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  const snapshot = witness.snapshotForTest();
  const receipt = snapshot.records[0][1];
  delete receipt.chainId;
  delete receipt.height;
  receipt["chainId|height"] = "crafted";
  assert.throws(() => InMemoryWitnessReferenceModel.restoreForTest(snapshot), {
    code: "WITNESS_SNAPSHOT_INVALID",
  });
});
