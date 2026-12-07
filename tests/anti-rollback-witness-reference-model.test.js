import { test } from "node:test";
import assert from "node:assert/strict";
import { InMemoryWitnessReferenceModel } from "../tools/anti-rollback-witness/reference-model.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-witness-model-test",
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

test("first reservation is committed once and an exact retry is idempotent", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  const first = witness.reserve(request());
  const retry = witness.reserve(request());
  assert.equal(first.outcome, "reserved");
  assert.equal(retry.outcome, "duplicate");
  assert.equal(first.receipt.witnessSequence, 1);
  assert.equal(retry.receipt.witnessSequence, 1);
  assert.equal(witness.snapshotForTest().sequence, 1);
});

test("same slot with another payload is rejected and conflict evidence is retained", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  assert.throws(() => witness.reserve(request({
    payloadDigest: "d".repeat(64),
    requestId: "e".repeat(64),
  })), { code: "WITNESS_SLOT_CONFLICT" });
  const state = witness.snapshotForTest();
  assert.equal(state.records.length, 1);
  assert.equal(state.conflicts.length, 1);
  assert.equal(state.conflicts[0].accepted.payloadDigest, "b".repeat(64));
  assert.equal(state.conflicts[0].rejected.payloadDigest, "d".repeat(64));
});

test("competing concurrent submissions cannot both reserve one slot", async () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  const candidates = [
    request({ payloadDigest: "b".repeat(64), requestId: "c".repeat(64) }),
    request({ payloadDigest: "d".repeat(64), requestId: "e".repeat(64) }),
  ];
  const results = await Promise.allSettled(candidates.map((candidate) =>
    Promise.resolve().then(() => witness.reserve(candidate))));
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(results.filter((result) => result.status === "rejected").length, 1);
  assert.equal(witness.snapshotForTest().records.length, 1);
  assert.equal(witness.snapshotForTest().conflicts.length, 1);
});

test("unavailable witness fails closed without advancing reservation state", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.setAvailable(false);
  assert.throws(() => witness.reserve(request()), { code: "WITNESS_UNAVAILABLE" });
  assert.equal(witness.snapshotForTest().sequence, 0);
  assert.equal(witness.snapshotForTest().records.length, 0);
});

test("stale policy generation is rejected", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 8 });
  assert.throws(() => witness.reserve(request()), { code: "WITNESS_POLICY_GENERATION_STALE" });
  assert.equal(witness.snapshotForTest().sequence, 0);
});

test("unknown outcome reconciles only the exact previously reserved request", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  assert.equal(witness.reconcile(request()).payloadDigest, "b".repeat(64));
  assert.throws(() => witness.reconcile(request({
    payloadDigest: "d".repeat(64),
    requestId: "e".repeat(64),
  })), { code: "WITNESS_RECONCILIATION_CONFLICT" });
});

test("malformed reservation metadata is rejected before state mutation", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  assert.throws(() => witness.reserve(request({ height: 0 })), {
    code: "WITNESS_REQUEST_INVALID",
  });
  assert.throws(() => witness.reserve(request({ extra: "not allowed" })), {
    code: "WITNESS_REQUEST_INVALID",
  });
  assert.equal(witness.snapshotForTest().sequence, 0);
});


test("slot namespace separates chains, validators, epochs, heights, rounds, and operations", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  const variants = [
    request({ chainId: "another-chain" }),
    request({ validatorId: "f".repeat(64) }),
    request({ keyEpoch: 3 }),
    request({ height: 20 }),
    request({ round: 5 }),
    request({ operation: "precommit" }),
  ];
  witness.reserve(request());
  for (const variant of variants) {
    assert.equal(witness.reserve(variant).outcome, "reserved");
  }
  assert.equal(witness.snapshotForTest().records.length, 7);
  assert.equal(witness.snapshotForTest().sequence, 7);
});

test("reusing a request ID with a different digest cannot impersonate an exact retry", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  assert.throws(() => witness.reserve(request({
    payloadDigest: "d".repeat(64),
    // Deliberately reuse the original request ID.
    requestId: "c".repeat(64),
  })), { code: "WITNESS_SLOT_CONFLICT" });
  assert.equal(witness.snapshotForTest().records.length, 1);
  assert.equal(witness.snapshotForTest().conflicts.length, 1);
});


test("lost response after commit is recovered by exact reconciliation, not a new reservation", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  const sendWithDroppedReply = (candidate) => {
    witness.reserve(candidate); // The witness commits.
    throw Object.assign(new Error("simulated response loss"), { code: "TRANSPORT_REPLY_LOST" });
  };

  assert.throws(() => sendWithDroppedReply(request()), { code: "TRANSPORT_REPLY_LOST" });
  const recovered = witness.reconcile(request());
  assert.equal(recovered.payloadDigest, "b".repeat(64));
  assert.equal(recovered.witnessSequence, 1);
  assert.equal(witness.snapshotForTest().sequence, 1);
});

test("request lost before commit remains unresolved until witness recovery, then exact retry is safe", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.setAvailable(false);

  assert.throws(() => witness.reserve(request()), { code: "WITNESS_UNAVAILABLE" });
  assert.throws(() => witness.reconcile(request()), { code: "WITNESS_UNAVAILABLE" });

  // The caller must not infer that no reservation exists while the witness is unreachable.
  witness.setAvailable(true);
  assert.throws(() => witness.reconcile(request()), { code: "WITNESS_RESERVATION_NOT_FOUND" });
  assert.equal(witness.reserve(request()).outcome, "reserved");
  assert.equal(witness.snapshotForTest().sequence, 1);
});

test("unavailable reconciliation never authorizes progress after an unknown outcome", () => {
  const witness = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  witness.reserve(request());
  witness.setAvailable(false);

  assert.throws(() => witness.reconcile(request()), { code: "WITNESS_UNAVAILABLE" });
  assert.equal(witness.snapshotForTest().sequence, 1);
});


test("fresh in-memory instance forgets old reservations, explicitly exposing the restore gap", () => {
  const beforeRestart = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  beforeRestart.reserve(request());

  // A new process starts with empty memory: this model has no durable witness log.
  const afterRestart = new InMemoryWitnessReferenceModel({ policyGeneration: 7 });
  assert.throws(() => afterRestart.reconcile(request()), {
    code: "WITNESS_RESERVATION_NOT_FOUND",
  });

  // The same slot can now be reserved again: this is a documented model limitation,
  // not acceptable behavior for a production anti-rollback witness.
  assert.equal(afterRestart.reserve(request()).outcome, "reserved");
  assert.equal(afterRestart.snapshotForTest().sequence, 1);
});
