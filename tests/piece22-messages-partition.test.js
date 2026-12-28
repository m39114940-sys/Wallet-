// PIECE 22: adversarial lost/late message and partition detector tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FaultMessageBuffer } from "../node/fault-message-buffer.js";
import {
  PartitionDetector,
  assertNoSubstitution,
  computeObservedPower,
} from "../node/partition-detector.js";

const msg = (kind, height, round, id) => ({ kind, height, round, id, epoch: 0 });
const policyOn = { enabled: true, windowRounds: 3, minMissingEvents: 3, recoveryRounds: 2, maxTrackedRounds: 8 };

test("P22 messages: duplicate and out-of-order messages apply once and drain after the missing height arrives", () => {
  const applied = [];
  const buffer = new FaultMessageBuffer({ maxBuffered: 4, maxAhead: 4 }, { onApply: (message) => applied.push(message.id) });
  const h3 = msg("vote", 3, 0, "vote-3");
  assert.equal(buffer.accept(h3).status, "buffered");
  assert.equal(buffer.accept(msg("proposal", 2, 0, "proposal-2")).status, "buffered");
  const first = buffer.accept(msg("vote", 1, 0, "vote-1"));
  assert.equal(first.status, "applied");
  assert.deepEqual(first.applied.map((entry) => entry.id), ["vote-1", "proposal-2", "vote-3"]);
  assert.deepEqual(applied, ["vote-1", "proposal-2", "vote-3"]);

  // Duplicate at the same height is idempotent.
  const duplicate = buffer.accept(msg("vote", 1, 0, "vote-1"));
  assert.equal(duplicate.status, "duplicate");
  assert.equal(duplicate.code, "MESSAGE_DUPLICATE");
  assert.equal(applied.length, 3);

  // A late message for an already processed height is not re-applied.
  const late = buffer.accept(msg("block", 1, 0, "block-1"));
  assert.equal(late.status, "late");
  assert.equal(late.code, "MESSAGE_LATE");
  assert.equal(applied.length, 3);
  assert.equal(buffer.stats().applied, 3);
});

test("P22 messages: a full buffer fails closed with a stable code and bounds memory", () => {
  const buffer = new FaultMessageBuffer({ maxBuffered: 2, maxAhead: 4 });
  assert.equal(buffer.accept(msg("vote", 2, 0, "v2")).status, "buffered");
  assert.equal(buffer.accept(msg("vote", 3, 0, "v3")).status, "buffered");
  assert.throws(
    () => buffer.accept(msg("vote", 4, 0, "v4")),
    (error) => error.code === "MESSAGE_BUFFER_FULL",
  );
  assert.equal(buffer.stats().pending, 2);
  assert.throws(
    () => buffer.accept(msg("vote", 10, 0, "v10")),
    (error) => error.code === "MESSAGE_TOO_FAR_AHEAD",
  );
  assert.throws(
    () => buffer.accept({ kind: "unknown", height: 2, round: 0, id: "bad" }),
    (error) => error.code === "MESSAGE_INVALID",
  );
  // Once the missing height arrives, the buffered messages drain and memory is released.
  buffer.accept(msg("vote", 1, 0, "v1"));
  assert.equal(buffer.stats().pending, 0);
  assert.equal(buffer.stats().applied, 3);
});

test("P22 messages: finalization is idempotent and double finalization is refused", () => {
  const buffer = new FaultMessageBuffer();
  buffer.accept(msg("block", 1, 0, "b1"));
  const done = buffer.finalize({ height: 1, hash: "a".repeat(64) });
  assert.equal(done.finalized, true);
  assert.equal(done.duplicate, false);
  assert.equal(buffer.finalize({ height: 1, hash: "a".repeat(64) }).duplicate, true);
  assert.throws(
    () => buffer.finalize({ height: 1, hash: "b".repeat(64) }),
    (error) => error.code === "MESSAGE_DOUBLE_FINALIZATION",
  );
  assert.throws(
    () => buffer.finalize({ height: 2, hash: "c".repeat(64) }),
    (error) => error.code === "MESSAGE_FINALIZE_NOT_APPLIED",
  );
});

test("P22 partition: missing messages over a window give deterministic partitioned state and refuse substitution", () => {
  const validators = ["v1", "v2", "v3", "v4"];
  const detectorA = new PartitionDetector(policyOn);
  const detectorB = new PartitionDetector(policyOn);
  for (let round = 0; round < 3; round += 1) {
    const record = { height: 1, round, expected: validators, observed: ["v1", "v2"] };
    detectorA.record(record);
    detectorB.record({ ...record, expected: [...validators].reverse(), observed: ["v2", "v1"] });
  }
  const stateA = detectorA.evaluate();
  const stateB = detectorB.evaluate();
  assert.equal(stateA.state, "partitioned");
  assert.deepEqual(stateA.missingParties, ["v3", "v4"]);
  assert.equal(stateA.totalMissingEvents, 6);
  assert.equal(stateA.digest, stateB.digest, "same window gives the same state on two nodes");
  assert.deepEqual(stateA.missingByParty, { v3: 3, v4: 3 });

  const power = computeObservedPower({
    record: { height: 1, round: 0, expected: validators, observed: ["v1", "v2"] },
    weights: new Map(validators.map((v) => [v, 1n])),
  });
  assert.equal(power.power, 2n);
  assert.equal(power.total, 4n, "missing parties cannot lower the quorum total");
  assert.deepEqual(power.missing, ["v3", "v4"]);
  assert.equal(assertNoSubstitution({ expected: validators, observed: ["v1", "v2"], effective: ["v1", "v2"] }), true);
  assert.throws(
    () => assertNoSubstitution({ expected: validators, observed: ["v1", "v2"], effective: ["v1", "v2", "v5"] }),
    (error) => error.code === "PARTITION_SUBSTITUTION_FORBIDDEN",
  );
  assert.throws(
    () => detectorA.record({ height: 1, round: 3, expected: validators, observed: ["v1", "v5"] }),
    (error) => error.code === "PARTITION_UNKNOWN_PARTY",
  );
  assert.throws(
    () => detectorA.record({ height: 1, round: 0, expected: validators, observed: ["v1", "v3"] }),
    (error) => error.code === "PARTITION_RECORD_CONFLICT",
  );
});

test("P22 partition: healing returns to healthy, and a restart mid-partition restores the same state", () => {
  const validators = ["v1", "v2", "v3", "v4"];
  const detector = new PartitionDetector(policyOn);
  for (let round = 0; round < 3; round += 1) {
    detector.record({ height: 1, round, expected: validators, observed: ["v1", "v2"] });
  }
  const midPartition = detector.evaluate();
  assert.equal(midPartition.state, "partitioned");

  // Node restarts mid-partition from a bounded snapshot.
  const snapshot = detector.snapshot();
  const restored = new PartitionDetector(policyOn);
  assert.equal(restored.restore(snapshot).restored, true);
  assert.equal(restored.evaluate().state, "partitioned");
  assert.equal(restored.evaluate().digest, midPartition.digest);

  // Conflicting restore and policy mismatch fail closed.
  assert.throws(
    () => restored.restore({ ...snapshot, policy: { ...snapshot.policy, windowRounds: 99 } }),
    (error) => error.code === "PARTITION_RESTORE_INVALID",
  );
  assert.throws(
    () => new PartitionDetector().record({ height: 1, round: 0, expected: validators, observed: validators }),
    (error) => error.code === "PARTITION_POLICY_DISABLED",
  );

  // Two healed rounds on the network bring both nodes to healthy with the same state.
  for (let round = 3; round < 6; round += 1) {
    const healed = { height: 1, round, expected: validators, observed: validators };
    detector.record(healed);
    restored.record(healed);
  }
  assert.equal(detector.evaluate().state, "healthy");
  assert.equal(restored.evaluate().state, "healthy");
  assert.equal(detector.evaluate().missingParties.length, 0);
});
