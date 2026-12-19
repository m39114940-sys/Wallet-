import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWitnessV2SigningPipeline } from "../node/witness-v2-signing-pipeline.js";

const message = "SNN-VOTE-v1|snn-testnet|prevote|10|2|ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
const operation = {
  chainId: "snn-testnet",
  validatorPublicKey: "1".repeat(64),
  signerInstanceId: "signer-01",
  operationId: "a".repeat(64),
  operationType: "prevote",
  consensusHeight: 10,
  consensusRound: 2,
  messageDigest: createHash("sha256").update(message, "utf8").digest("hex"),
  fenceEpoch: 3,
};
operation.requestDigest = createHash("sha256").update(JSON.stringify([
  "SNN-WITNESS-OPERATION-v1", operation.chainId, operation.validatorPublicKey,
  operation.signerInstanceId, operation.operationId, operation.operationType,
  operation.consensusHeight, operation.consensusRound, operation.messageDigest,
  operation.fenceEpoch,
]), "utf8").digest("hex");

function setup(initial = null, { intentError = null, keyError = null } = {}) {
  let checkpoint = initial === null ? null : structuredClone(initial);
  const events = [];
  const pipeline = createWitnessV2SigningPipeline({
    intentAuthorization: {
      async authorizeIntent({ operation: received }) {
        events.push("intent");
        if (intentError) throw intentError;
        checkpoint = { phase: "INTENT_QUORUM_COMMITTED", operation: received, authoritySetVersion: 1, receipts: [] };
      },
    },
    keyInvocation: {
      async invoke({ operation: received, message: exactMessage }) {
        events.push("key-result");
        assert.deepEqual(received, operation);
        assert.equal(exactMessage, message);
        if (keyError) throw keyError;
        checkpoint = { ...checkpoint, phase: "RESULT_QUORUM_COMMITTED" };
        return { operationId: operation.operationId, signature: "f".repeat(128) };
      },
    },
    async loadOperationCheckpoint(id) {
      assert.equal(id, operation.operationId);
      return checkpoint === null ? null : structuredClone(checkpoint);
    },
  });
  return { pipeline, events, getCheckpoint: () => checkpoint };
}

test("pipeline orders INTENT before key/RESULT and returns only the key gate result", async () => {
  const state = setup();
  const result = await state.pipeline.sign({ operation, message });
  assert.deepEqual(state.events, ["intent", "key-result"]);
  assert.equal(state.getCheckpoint().phase, "RESULT_QUORUM_COMMITTED");
  assert.equal(result.operationId, operation.operationId);
});

test("pipeline resumes an existing INTENT checkpoint without allocating a second intent", async () => {
  const state = setup({ phase: "INTENT_QUORUM_COMMITTED", operation, authoritySetVersion: 1 });
  await state.pipeline.sign({ operation, message });
  assert.deepEqual(state.events, ["key-result"]);
});

test("pipeline refuses ambiguous OPERATION_CREATED state instead of restarting reservation", async () => {
  const state = setup({ phase: "OPERATION_CREATED", operation });
  await assert.rejects(
    state.pipeline.sign({ operation, message }),
    (error) => error.code === "WITNESS_V2_INTENT_RECOVERY_REQUIRED",
  );
  assert.deepEqual(state.events, []);
});

test("pipeline rejects a reused operation ID with a different request", async () => {
  const state = setup({ phase: "INTENT_QUORUM_COMMITTED", operation, authoritySetVersion: 1 });
  const changed = { ...operation, consensusRound: operation.consensusRound + 1 };
  changed.requestDigest = createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1", changed.chainId, changed.validatorPublicKey,
    changed.signerInstanceId, changed.operationId, changed.operationType,
    changed.consensusHeight, changed.consensusRound, changed.messageDigest,
    changed.fenceEpoch,
  ]), "utf8").digest("hex");
  await assert.rejects(
    state.pipeline.sign({ operation: changed, message }),
    (error) => error.code === "WITNESS_V2_OPERATION_CHECKPOINT_CONFLICT",
  );
  assert.deepEqual(state.events, []);
});

test("pipeline never enters key gate when INTENT authorization fails", async () => {
  const state = setup(null, { intentError: new Error("authority quorum unavailable") });
  await assert.rejects(state.pipeline.sign({ operation, message }), /authority quorum unavailable/);
  assert.deepEqual(state.events, ["intent"]);
});

test("pipeline propagates RESULT/key-gate failure and returns no signature", async () => {
  const state = setup(null, { keyError: new Error("RESULT quorum unavailable") });
  await assert.rejects(state.pipeline.sign({ operation, message }), /RESULT quorum unavailable/);
  assert.deepEqual(state.events, ["intent", "key-result"]);
});

test("pipeline rejects accessor-backed request fields without executing getters", async () => {
  const state = setup();
  let executed = false;
  const hostile = { message };
  Object.defineProperty(hostile, "operation", {
    enumerable: true,
    get() { executed = true; throw new Error("getter executed"); },
  });
  await assert.rejects(
    state.pipeline.sign(hostile),
    (error) => error.code === "WITNESS_V2_SIGNING_REQUEST_INVALID",
  );
  assert.equal(executed, false);
  assert.deepEqual(state.events, []);
});

test("pipeline rejects a message digest mismatch before reserving INTENT", async () => {
  const state = setup();
  await assert.rejects(
    state.pipeline.sign({ operation, message: message + "|tampered" }),
    (error) => error.code === "WITNESS_V2_MESSAGE_DIGEST_MISMATCH",
  );
  assert.deepEqual(state.events, []);
});

test("pipeline rejects malformed operation fields before reserving INTENT", async () => {
  const state = setup();
  const malformed = { ...operation, unexpected: true };
  await assert.rejects(
    state.pipeline.sign({ operation: malformed, message }),
    (error) => error.code === "WITNESS_V2_OPERATION_INVALID",
  );
  assert.deepEqual(state.events, []);
});

test("pipeline rejects a non-canonical request digest before reserving INTENT", async () => {
  const state = setup();
  const malformed = { ...operation, requestDigest: "0".repeat(64) };
  await assert.rejects(
    state.pipeline.sign({ operation: malformed, message }),
    (error) => error.code === "WITNESS_V2_REQUEST_DIGEST_INVALID",
  );
  assert.deepEqual(state.events, []);
});


test("pipeline fails closed when durable checkpoint lookup fails before INTENT", async () => {
  let intentCalls = 0;
  let keyCalls = 0;
  const pipeline = createWitnessV2SigningPipeline({
    intentAuthorization: {
      async authorizeIntent() { intentCalls += 1; },
    },
    keyInvocation: {
      async invoke() { keyCalls += 1; },
    },
    async loadOperationCheckpoint() {
      throw new Error("checkpoint backend unavailable");
    },
  });

  await assert.rejects(
    pipeline.sign({ operation, message }),
    /checkpoint backend unavailable/,
  );
  assert.equal(intentCalls, 0);
  assert.equal(keyCalls, 0);
});

test("pipeline withholds key invocation if INTENT returns without a durable checkpoint", async () => {
  let reads = 0;
  let intentCalls = 0;
  let keyCalls = 0;
  const pipeline = createWitnessV2SigningPipeline({
    intentAuthorization: {
      async authorizeIntent() { intentCalls += 1; },
    },
    keyInvocation: {
      async invoke() { keyCalls += 1; },
    },
    async loadOperationCheckpoint() {
      reads += 1;
      return null;
    },
  });

  await assert.rejects(
    pipeline.sign({ operation, message }),
    (error) => error.code === "WITNESS_V2_INTENT_CHECKPOINT_MISSING",
  );
  assert.equal(reads, 2);
  assert.equal(intentCalls, 1);
  assert.equal(keyCalls, 0);
});
