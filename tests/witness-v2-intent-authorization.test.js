import test from "node:test";
import assert from "node:assert/strict";
import { createWitnessV2IntentAuthorization, assertVerifiedWitnessV2IntentAuthorization } from "../node/witness-v2-intent-authorization.js";

const authoritySet = {
  version: 2,
  communityAuthorityId: "authority-1",
  authorities: [1, 2, 3, 4].map((n) => ({ authorityId: `authority-${n}` })),
};
const operation = {
  chainId: "snn-testnet",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-01",
  operationId: "b".repeat(64),
  requestDigest: "a5b53de170d5f7f1563043938de21f00f2ca177d3204fa774d79322e515dc15e",
  operationType: "prevote",
  consensusHeight: 12,
  consensusRound: 0,
  messageDigest: "d".repeat(64),
  fenceEpoch: 3,
};

function setup({ failReserve = -1, badReservation = -1, checkpointResult = true, accessorReservation = false } = {}) {
  const events = [];
  let coordinatorCalls = 0;
  const authorities = authoritySet.authorities.map(({ authorityId }, index) => ({
    authorityId,
    async reserve(received) {
      events.push(`reserve:${index + 1}`);
      assert.deepEqual(received, operation);
      if (index === failReserve) throw Object.assign(new Error("offline"), { code: "ETIMEDOUT" });
      const reservation = {
        ...operation,
        ...(index === badReservation ? { requestDigest: "c".repeat(64) } : {}),
        phase: "RESERVED",
      };
      if (accessorReservation && index === 0) {
        Object.defineProperty(reservation, "phase", {
          enumerable: true,
          get() { throw new Error("reservation getter must not execute"); },
        });
      }
      return reservation;
    },
  }));
  const gate = createWitnessV2IntentAuthorization({
    authoritySet,
    authorities,
    preflight: {
      async preflight(received) {
        events.push("preflight");
        assert.equal(received.operationId, operation.operationId);
        return { challenge: "fresh", quorum: { authorityIds: ["authority-1", "authority-2", "authority-3"] } };
      },
    },
    quorumCoordinator: {
      async commitIntent() {
        coordinatorCalls += 1;
        events.push("commit-intent");
        return {
          threshold: 3,
          matchingReceipts: 3,
          operationId: operation.operationId,
          operationType: "INTENT",
          authorityIds: ["authority-1", "authority-2", "authority-3"],
          receipts: [],
        };
      },
    },
    async loadOperationCheckpoint() { return null; },
    async persistOperationCheckpoint(checkpoint) {
      events.push(`checkpoint:${checkpoint.next.phase}`);
      return checkpointResult;
    },
  });
  return { gate, events, get coordinatorCalls() { return coordinatorCalls; } };
}

test("persists operation identity before contacting all four authorities", async () => {
  const { gate, events, coordinatorCalls } = setup();
  await assert.rejects(
    gate.authorizeIntent({ operation }),
    (error) => error.code === "WITNESS_TRANSITION_PREFLIGHT_UNVERIFIED",
  );
  assert.equal(events[0], "checkpoint:OPERATION_CREATED");
  assert.deepEqual(events.slice(1, 5), [
    "reserve:1", "reserve:2", "reserve:3", "reserve:4",
  ]);
  assert.equal(events[5], "preflight");
  assert.equal(coordinatorCalls, 0);
});

test("does not run preflight or commit intent unless all four reservations succeed", async () => {
  const { gate, events, coordinatorCalls } = setup({ failReserve: 3 });
  await assert.rejects(
    gate.authorizeIntent({ operation }),
    (error) => error.code === "WITNESS_V2_ALL_AUTHORITY_RESERVATION_REQUIRED",
  );
  assert.equal(events.filter((event) => event === "preflight").length, 0);
  assert.equal(coordinatorCalls, 0);
});

test("rejects caller-supplied expected receipts and does not accept forged preflight objects", async () => {
  const { gate, coordinatorCalls } = setup();
  await assert.rejects(
    gate.authorizeIntent({ operation, expectedReceipt: { operationType: "INTENT" } }),
    (error) => error.code === "WITNESS_TRANSITION_PREFLIGHT_UNVERIFIED",
  );
  assert.equal(coordinatorCalls, 0);
});


test("does not contact authorities when the operation checkpoint CAS is not durable", async () => {
  const { gate, events } = setup({ checkpointResult: false });
  await assert.rejects(
    gate.authorizeIntent({ operation }),
    (error) => error.code === "WITNESS_V2_OPERATION_CHECKPOINT_NOT_DURABLE",
  );
  assert.deepEqual(events, ["checkpoint:OPERATION_CREATED"]);
});

test("rejects a reservation receipt bound to a different request digest", async () => {
  const { gate, events } = setup({ badReservation: 1 });
  await assert.rejects(
    gate.authorizeIntent({ operation }),
    (error) => error.code === "WITNESS_V2_ALL_AUTHORITY_RESERVATION_REQUIRED",
  );
  assert.equal(events.filter((event) => event === "preflight").length, 0);
});


test("pins the authority-set version against caller mutation after construction", async () => {
  const mutableSet = {
    version: 7,
  communityAuthorityId: "authority-1",
    authorities: [1, 2, 3, 4].map((n) => ({ authorityId: `authority-${n}` })),
  };
  const checkpoints = [];
  const authorities = mutableSet.authorities.map(({ authorityId }) => ({
    authorityId,
    async reserve(received) {
      assert.deepEqual(received, operation);
      return { ...operation, phase: "RESERVED" };
    },
  }));
  const gate = createWitnessV2IntentAuthorization({
    authoritySet: mutableSet,
    authorities,
    preflight: { async preflight() { throw new Error("stop after reservation"); } },
    quorumCoordinator: { async commitIntent() { throw new Error("must not reach coordinator"); } },
    async loadOperationCheckpoint() { return null; },
    async persistOperationCheckpoint(checkpoint) {
      checkpoints.push(checkpoint);
      return true;
    },
  });
  mutableSet.version = 99;
  mutableSet.authorities[0].authorityId = "attacker-controlled-id";
  await assert.rejects(gate.authorizeIntent({ operation }), /stop after reservation/);
  assert.equal(checkpoints[0].next.authoritySetVersion, 7);
});


test("rejects accessor-backed operation input without executing the getter or persisting", async () => {
  const state = setup();
  let executed = 0;
  const hostile = { ...operation };
  Object.defineProperty(hostile, "chainId", {
    enumerable: true,
    get() { executed += 1; throw new Error("operation getter executed"); },
  });
  await assert.rejects(
    state.gate.authorizeIntent({ operation: hostile }),
    (error) => error.code === "WITNESS_V2_OPERATION_INVALID",
  );
  assert.equal(executed, 0);
  assert.deepEqual(state.events, []);
});

test("rejects accessor-backed authority reservation receipts before preflight", async () => {
  const state = setup({ accessorReservation: true });
  await assert.rejects(
    state.gate.authorizeIntent({ operation }),
    (error) => error.code === "WITNESS_V2_ALL_AUTHORITY_RESERVATION_REQUIRED",
  );
  assert.equal(state.events.filter((event) => event === "preflight").length, 0);
  assert.equal(state.coordinatorCalls, 0);
});


test("exported INTENT capability verifier does not execute hostile operation getters", () => {
  let executed = 0;
  const hostileOperation = {};
  Object.defineProperty(hostileOperation, "operationId", {
    enumerable: true,
    get() { executed += 1; throw new Error("operationId getter executed"); },
  });
  assert.throws(() => assertVerifiedWitnessV2IntentAuthorization({
    authorization: {},
    operation: hostileOperation,
    expectedReceipt: {},
    authoritySetVersion: 2,
  }), (error) => error.code === "WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED");
  assert.equal(executed, 0);
});
