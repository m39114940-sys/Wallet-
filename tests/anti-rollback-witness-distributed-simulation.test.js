import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createWitnessFleet,
  evaluateWitnessSet,
  restoreWitnessFromSnapshot,
} from "../tools/anti-rollback-witness/distributed-simulation.mjs";

const request = (overrides = {}) => ({
  chainId: "snn-distributed-simulation",
  validatorId: "a".repeat(64),
  keyEpoch: 3,
  height: 42,
  round: 2,
  operation: "precommit",
  payloadDigest: "b".repeat(64),
  requestId: "c".repeat(64),
  policyGeneration: 5,
  ...overrides,
});

test("independent witnesses accept one identical scoped reservation", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b", "host-c"] , policyGeneration: 5 });
  const result = evaluateWitnessSet({
    witnesses, request: request(),
    reachableWitnessIds: ["host-a", "host-b", "host-c"], quorum: 3,
  });
  assert.equal(result.ready, true);
  assert.deepEqual(result.acceptedWitnessIds, ["host-a", "host-b", "host-c"]);
});

test("a partition below the configured test quorum remains not-ready", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b", "host-c", "host-d"], policyGeneration: 5 });
  const result = evaluateWitnessSet({
    witnesses, request: request(),
    reachableWitnessIds: ["host-a", "host-b"], quorum: 3,
  });
  assert.equal(result.ready, false);
  assert.equal(result.acceptedWitnessIds.length, 2);
});

test("conflicting reservation is excluded and retained as evidence", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b", "host-c"], policyGeneration: 5 });
  witnesses[0].store.reserve(request());
  const result = evaluateWitnessSet({
    witnesses,
    request: request({ payloadDigest: "d".repeat(64), requestId: "e".repeat(64) }),
    reachableWitnessIds: ["host-a", "host-b", "host-c"],
    quorum: 3,
  });
  assert.equal(result.ready, false);
  assert.deepEqual(result.rejected, [{ witnessId: "host-a", code: "WITNESS_SLOT_CONFLICT" }]);
  assert.equal(witnesses[0].store.snapshotForTest().conflicts.length, 1);
});

test("stale policy-generation witness cannot contribute to readiness", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b", "host-c"], policyGeneration: 5 });
  witnesses[2].store = new (witnesses[2].store.constructor)({ policyGeneration: 4 });
  const result = evaluateWitnessSet({
    witnesses, request: request(),
    reachableWitnessIds: ["host-a", "host-b", "host-c"], quorum: 3,
  });
  assert.equal(result.ready, false);
  assert.deepEqual(result.rejected, [{ witnessId: "host-c", code: "WITNESS_POLICY_GENERATION_STALE" }]);
});

test("an unavailable witness does not silently lower the test quorum", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b", "host-c"], policyGeneration: 5 });
  witnesses[1].store.setAvailable(false);
  const result = evaluateWitnessSet({
    witnesses, request: request(),
    reachableWitnessIds: ["host-a", "host-b", "host-c"], quorum: 3,
  });
  assert.equal(result.ready, false);
  assert.deepEqual(result.rejected, [{ witnessId: "host-b", code: "WITNESS_UNAVAILABLE" }]);
});

test("restoring an old internally consistent witness snapshot demonstrates the unresolved rollback gap", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  const oldSnapshot = witnesses[0].store.snapshotForTest();
  witnesses[0].store.reserve(request());
  const restored = restoreWitnessFromSnapshot({ id: "host-a-restored", snapshot: oldSnapshot, expectedPolicyGeneration: 5 });
  const conflictingAfterRollback = restored.store.reserve(
    request({ payloadDigest: "f".repeat(64), requestId: "9".repeat(64) }),
  );
  assert.equal(conflictingAfterRollback.outcome, "reserved");
  // This is an expected limitation of the model, not a passing security property:
  // a local snapshot cannot prove that a newer state existed elsewhere.
});

test("overlapping witness subsets cannot both reach the fixture quorum for conflicting reservations", () => {
  const witnesses = createWitnessFleet({
    ids: ["host-a", "host-b", "host-c", "host-d"],
    policyGeneration: 5,
  });
  const first = evaluateWitnessSet({
    witnesses,
    request: request(),
    reachableWitnessIds: ["host-a", "host-b", "host-c"],
    quorum: 3,
  });
  const second = evaluateWitnessSet({
    witnesses,
    request: request({
      payloadDigest: "d".repeat(64),
      requestId: "e".repeat(64),
    }),
    reachableWitnessIds: ["host-b", "host-c", "host-d"],
    quorum: 3,
  });
  assert.equal(first.ready, true);
  assert.equal(second.ready, false);
  assert.deepEqual(second.acceptedWitnessIds, ["host-d"]);
  assert.deepEqual(second.rejected, [
    { witnessId: "host-b", code: "WITNESS_SLOT_CONFLICT" },
    { witnessId: "host-c", code: "WITNESS_SLOT_CONFLICT" },
  ]);
});

test("duplicate witness identities cannot inflate the simulated quorum", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b"], policyGeneration: 5 });
  assert.throws(() => evaluateWitnessSet({
    witnesses: [witnesses[0], { ...witnesses[1], id: "host-a" }],
    request: request(),
    reachableWitnessIds: ["host-a"],
    quorum: 1,
  }), { message: "SIMULATION_WITNESS_ID_DUPLICATE" });
});

test("one in-memory store cannot impersonate two independent witness hosts", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  assert.throws(() => evaluateWitnessSet({
    witnesses: [
      witnesses[0],
      { id: "host-b", store: witnesses[0].store },
    ],
    request: request(),
    reachableWitnessIds: ["host-a", "host-b"],
    quorum: 2,
  }), { message: "SIMULATION_WITNESS_STORE_NOT_INDEPENDENT" });
});

test("unknown or duplicate reachable witness IDs are rejected", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b"], policyGeneration: 5 });
  assert.throws(() => evaluateWitnessSet({
    witnesses,
    request: request(),
    reachableWitnessIds: ["host-a", "unknown-host"],
    quorum: 1,
  }), { message: "SIMULATION_REACHABLE_SET_INVALID" });
  assert.throws(() => evaluateWitnessSet({
    witnesses,
    request: request(),
    reachableWitnessIds: ["host-a", "host-a"],
    quorum: 1,
  }), { message: "SIMULATION_REACHABLE_SET_INVALID" });
});

test("duplicate delivery is idempotent across independent witness models", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a", "host-b"], policyGeneration: 5 });
  const first = evaluateWitnessSet({
    witnesses, request: request(),
    reachableWitnessIds: ["host-a", "host-b"], quorum: 2,
  });
  const second = evaluateWitnessSet({
    witnesses, request: request(),
    reachableWitnessIds: ["host-a", "host-b"], quorum: 2,
  });
  assert.equal(first.ready, true);
  assert.equal(second.ready, true);
  assert.deepEqual(second.acceptedWitnessIds, ["host-a", "host-b"]);
});


test("every pair of 3-of-4 reachable partitions rejects a second conflicting reservation", () => {
  const ids = ["host-a", "host-b", "host-c", "host-d"];
  const subsets = [];
  for (let a = 0; a < ids.length; a += 1) {
    for (let b = a + 1; b < ids.length; b += 1) {
      for (let c = b + 1; c < ids.length; c += 1) {
        subsets.push([ids[a], ids[b], ids[c]]);
      }
    }
  }

  let cases = 0;
  for (const firstReachable of subsets) {
    for (const secondReachable of subsets) {
      const witnesses = createWitnessFleet({ ids, policyGeneration: 5 });
      const first = evaluateWitnessSet({
        witnesses,
        request: request(),
        reachableWitnessIds: firstReachable,
        quorum: 3,
      });
      const second = evaluateWitnessSet({
        witnesses,
        request: request({
          payloadDigest: "d".repeat(64),
          requestId: "e".repeat(64),
        }),
        reachableWitnessIds: secondReachable,
        quorum: 3,
      });

      assert.equal(first.ready, true);
      assert.equal(second.ready, false);
      assert.ok(second.acceptedWitnessIds.length < 3);
      cases += 1;
    }
  }

  assert.equal(cases, 16);
});


test("arbitrary per-host delivery order never gives both conflicting requests the fixture quorum", () => {
  const ids = ["host-a", "host-b", "host-c", "host-d"];
  const firstRequest = request();
  const secondRequest = request({
    payloadDigest: "d".repeat(64),
    requestId: "e".repeat(64),
  });
  const fixtureQuorum = 3;

  for (let deliveryMask = 0; deliveryMask < 16; deliveryMask += 1) {
    const witnesses = createWitnessFleet({ ids, policyGeneration: 5 });
    let firstAccepted = 0;
    let secondAccepted = 0;

    witnesses.forEach((witness, index) => {
      const secondArrivesFirst = (deliveryMask & (1 << index)) !== 0;
      const ordered = secondArrivesFirst
        ? [secondRequest, firstRequest]
        : [firstRequest, secondRequest];

      for (const candidate of ordered) {
        try {
          witness.store.reserve(candidate);
          if (candidate === firstRequest) firstAccepted += 1;
          else secondAccepted += 1;
        } catch (error) {
          assert.equal(error.code, "WITNESS_SLOT_CONFLICT");
        }
      }
    });

    assert.ok(firstAccepted < fixtureQuorum || secondAccepted < fixtureQuorum);
    assert.equal(firstAccepted >= fixtureQuorum && secondAccepted >= fixtureQuorum, false);
  }
});


test("snapshot restore rejects altered conflict evidence", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  witnesses[0].store.reserve(request());
  assert.throws(() => witnesses[0].store.reserve(request({
    payloadDigest: "d".repeat(64),
    requestId: "e".repeat(64),
  })), { code: "WITNESS_SLOT_CONFLICT" });
  const validSnapshot = witnesses[0].store.snapshotForTest();

  const mutations = [
    (snapshot) => { snapshot.conflicts[0].slot = "forged-slot"; },
    (snapshot) => { snapshot.conflicts[0].accepted.payloadDigest = "f".repeat(64); },
    (snapshot) => { snapshot.conflicts[0].observedAtSequence += 1; },
    (snapshot) => { snapshot.conflicts[0].rejected.chainId = "forged-chain"; },
  ];

  for (const mutate of mutations) {
    const tampered = structuredClone(validSnapshot);
    mutate(tampered);
    assert.throws(
      () => restoreWitnessFromSnapshot({ id: "host-a-restored", snapshot: tampered, expectedPolicyGeneration: 5 }),
      { message: "SIMULATION_SNAPSHOT_INVALID" },
    );
  }
});


test("snapshot from an older policy generation is rejected during restore", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  witnesses[0].store.reserve(request());
  const snapshot = witnesses[0].store.snapshotForTest();

  assert.throws(
    () => restoreWitnessFromSnapshot({
      id: "host-a-after-policy-change",
      snapshot,
      expectedPolicyGeneration: 6,
    }),
    { message: "SIMULATION_SNAPSHOT_INVALID" },
  );
});


test("restore does not authenticate self-reported rejected conflict requests", () => {
  const witnesses = createWitnessFleet({ ids: ["host-a"], policyGeneration: 5 });
  witnesses[0].store.reserve(request());
  assert.throws(() => witnesses[0].store.reserve(request({
    payloadDigest: "d".repeat(64),
    requestId: "e".repeat(64),
  })), { code: "WITNESS_SLOT_CONFLICT" });
  const snapshot = witnesses[0].store.snapshotForTest();
  snapshot.conflicts[0].rejected.requestId = "9".repeat(64);

  const restored = restoreWitnessFromSnapshot({
    id: "host-a-restored",
    snapshot,
    expectedPolicyGeneration: 5,
  });

  assert.equal(restored.store.snapshotForTest().conflicts[0].rejected.requestId, "9".repeat(64));
  // Expected limitation: the rejected attempt is self-reported snapshot evidence.
  // Without an independent signature/receipt, restore can replay but cannot authenticate it.
});
