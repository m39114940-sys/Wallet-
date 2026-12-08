import { test } from "node:test";
import assert from "node:assert/strict";
import { createWitnessFleet, restoreWitnessFromSnapshot } from "../tools/anti-rollback-witness/distributed-simulation.mjs";

const request = {
  chainId: "snn-snapshot-key-validation",
  validatorId: "a".repeat(64),
  keyEpoch: 1,
  height: 7,
  round: 0,
  operation: "precommit",
  payloadDigest: "b".repeat(64),
  requestId: "c".repeat(64),
  policyGeneration: 5,
};

test("snapshot restore accepts a valid record key and matching policy generation", () => {
  const [witness] = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  witness.store.reserve(request);
  const snapshot = witness.store.snapshotForTest();

  const restored = restoreWitnessFromSnapshot({
    id: "host-a-restored",
    snapshot,
    expectedPolicyGeneration: 5,
  });

  assert.deepEqual(restored.store.snapshotForTest(), snapshot);
});

test("snapshot restore rejects a record whose stored map key is altered", () => {
  const [witness] = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  witness.store.reserve(request);
  const snapshot = witness.store.snapshotForTest();
  snapshot.records[0][0] = "forged-slot-key";

  assert.throws(
    () => restoreWitnessFromSnapshot({
      id: "host-a-restored",
      snapshot,
      expectedPolicyGeneration: 5,
    }),
    { message: "SIMULATION_SNAPSHOT_INVALID" },
  );
});

test("snapshot restore rejects an empty witness identity", () => {
  const [witness] = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  const snapshot = witness.store.snapshotForTest();

  assert.throws(
    () => restoreWitnessFromSnapshot({
      id: "",
      snapshot,
      expectedPolicyGeneration: 5,
    }),
    { message: "SIMULATION_SNAPSHOT_INVALID" },
  );
});
