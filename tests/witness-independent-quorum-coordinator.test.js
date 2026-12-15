import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createIndependentWitnessQuorumCoordinator } from "../node/witness-independent-quorum-coordinator.js";
import { createWitnessAuthorityPreflight } from "../node/witness-authority-preflight.js";
import { createWitnessV2IntentAuthorization } from "../node/witness-v2-intent-authorization.js";
import { createWitnessV2ResultAuthorization } from "../node/witness-v2-result-authorization.js";
import { computeWitnessAuthorityTransitionDigest } from "../node/witness-authority-transition.js";
import { deriveWitnessResultReceiptExpectation } from "../node/witness-authority-transition-expectation.js";

const keyPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const validatorKeyPair = generateKeyPairSync("ed25519");
const message = "witness coordinator exact validator message";
const authoritySet = {
  version: 7,
  communityAuthorityId: "authority-1",
  authorities: keyPairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const operationFields = {
  chainId: "snn-testnet",
  validatorPublicKey: validatorKeyPair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
  signerInstanceId: "signer-01",
  operationId: "c".repeat(64),
  operationType: "prevote",
  consensusHeight: 12,
  consensusRound: 0,
  messageDigest: createHash("sha256").update(message, "utf8").digest("hex"),
  fenceEpoch: 2,
};
const operation = Object.freeze({
  ...operationFields,
  requestDigest: createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1", operationFields.chainId, operationFields.validatorPublicKey,
    operationFields.signerInstanceId, operationFields.operationId, operationFields.operationType,
    operationFields.consensusHeight, operationFields.consensusRound, operationFields.messageDigest,
    operationFields.fenceEpoch,
  ]), "utf8").digest("hex"),
});
const intentTransition = computeWitnessAuthorityTransitionDigest({
  chainId: operation.chainId,
  validatorPublicKey: operation.validatorPublicKey,
  signerInstanceId: operation.signerInstanceId,
  operationId: operation.operationId,
  requestDigest: operation.requestDigest,
  consensusOperationType: operation.operationType,
  consensusHeight: operation.consensusHeight,
  consensusRound: operation.consensusRound,
  fenceEpoch: operation.fenceEpoch,
  phase: "INTENT_COMMITTED",
  previousGeneration: 4,
  previousJournalDigest: "e".repeat(64),
  resultDigest: null,
});
const intentExpected = Object.freeze({
  protocol: "SNN-WITNESS-RECEIPT-v1",
  authoritySetVersion: authoritySet.version,
  chainId: operation.chainId,
  validatorPublicKey: operation.validatorPublicKey,
  signerInstanceId: operation.signerInstanceId,
  operationType: "INTENT",
  operationId: operation.operationId,
  requestDigest: operation.requestDigest,
  previousGeneration: 4,
  resultingGeneration: 5,
  previousJournalDigest: "e".repeat(64),
  resultingJournalDigest: intentTransition.resultingJournalDigest,
  resultDigest: null,
  fenceEpoch: operation.fenceEpoch,
  terminalStatus: "COMMITTED",
  resultCode: "INTENT_COMMITTED",
});
function expectedResultFor(signature) {
  return deriveWitnessResultReceiptExpectation({
    operation,
    intentExpectation: { ...intentExpected, authoritySetVersion: authoritySet.version },
    signature,
  });
}
function makeReceipt(index, expected, changes = {}) {
  const payload = {
    ...expected,
    authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId,
    auditCheckpoint: "sha256:" + String(index + 1).repeat(64),
    ...changes,
  };
  const bytes = Buffer.concat([
    Buffer.from("SNN-WITNESS-RECEIPT-v1\n"),
    canonicalizeWitnessReceiptPayload(payload),
  ]);
  return { payload, signature: sign(null, bytes, keyPairs[index].privateKey).toString("hex") };
}
function clients({ unavailable = [], conflictIndex = -1 } = {}) {
  return authoritySet.authorities.map((authority, index) => ({
    authorityId: authority.authorityId,
    async commitIntent() {
      if (unavailable.includes(index)) throw Object.assign(new Error("authority unavailable"), { code: "WITNESS_UNAVAILABLE" });
      return { receipt: makeReceipt(index, intentExpected,
        index === conflictIndex ? { resultingJournalDigest: "9".repeat(64) } : {}) };
    },
    async commitResult({ signature }) {
      if (unavailable.includes(index)) throw Object.assign(new Error("authority unavailable"), { code: "WITNESS_UNAVAILABLE" });
      return { receipt: makeReceipt(index, expectedResultFor(signature)) };
    },
  }));
}

async function authorizedCommitIntent(coordinator, input = { operation, expectedReceipt: intentBinding }) {
  const ids = authoritySet.authorities.map((authority) => authority.authorityId);
  let highWater = {
    version: 1,
    authoritySetVersion: authoritySet.version,
    communityAuthorityId: authoritySet.communityAuthorityId,
    authorities: authoritySet.authorities.map((a) => ({
      authorityId: a.authorityId, authorityKeyId: a.keyId, authorityPublicKey: a.publicKey,
      authoritySetVersion: authoritySet.version, communityAuthorityId: authoritySet.communityAuthorityId,
      statementSequence: 0, statementDigest: null,
    })),
  };
  const stateClients = Object.fromEntries(authoritySet.authorities.map((authority, index) => [
    authority.authorityId,
    {
      async state(request) {
        const payload = {
          protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
          authoritySetVersion: authoritySet.version,
          authorityId: authority.authorityId,
          authorityKeyId: authority.keyId,
          ...request,
          generation: 4,
          journalDigest: "e".repeat(64),
          fenceEpoch: input.operation.fenceEpoch,
          signerStatus: "ACTIVE",
          operationPhase: "RESERVED",
          resultDigest: null,
          statementSequence: 1,
          auditCheckpoint: `sha256:${String(index + 1).repeat(64)}`,
          resultCode: "STATE_OK",
        };
        const bytes = Buffer.concat([
          Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n"),
          canonicalizeWitnessReceiptPayload(payload),
        ]);
        return { payload, signature: sign(null, bytes, keyPairs[index].privateKey).toString("hex") };
      },
    },
  ]));
  const preflight = createWitnessAuthorityPreflight({
    authoritySet,
    clients: stateClients,
    loadHighestAcceptedSequences: async () => structuredClone(highWater),
    persistHighestAcceptedSequences: async ({ expected, next }) => {
      if (JSON.stringify(expected) !== JSON.stringify(highWater)) return false;
      highWater = structuredClone(next);
      return true;
    },
  });
  const checkpointStore = new Map();
  const gate = createWitnessV2IntentAuthorization({
    authoritySet,
    authorities: authoritySet.authorities.map(({ authorityId }) => ({
      authorityId,
      async reserve(received) { return { ...received, phase: "RESERVED" }; },
    })),
    preflight,
    quorumCoordinator: coordinator,
    loadOperationCheckpoint: async (id) => checkpointStore.get(id) ?? null,
    persistOperationCheckpoint: async ({ expected, next }) => {
      const current = checkpointStore.get(next.operationId) ?? null;
      if (expected === null ? current !== null : current?.phase !== expected) return false;
      checkpointStore.set(next.operationId, next);
      return true;
    },
  });
  return gate.authorizeIntent({ operation: input.operation });
}

async function authorizedCommitResult(coordinator, checkpointStore, signature) {
  const operationCheckpoints = new Map();
  const prior = checkpointStore.get(operation.operationId);
  if (prior) {
    const signatureDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
    const resumedCheckpoint = {
      ...prior,
      operation,
      signature,
      signatureDigest,
    };
    // Persist only fields that exist in the durable JSON checkpoint. An explicit
    // undefined is not a valid serialized value and must be rejected by snapshots.
    if (prior.phase === "RESULT_QUORUM_COMMITTED") {
      resumedCheckpoint.resultDigest = signatureDigest;
    }
    operationCheckpoints.set(operation.operationId, resumedCheckpoint);
  }
  const gate = createWitnessV2ResultAuthorization({
    authoritySet,
    quorumCoordinator: coordinator,
    loadOperationCheckpoint: async (id) => operationCheckpoints.get(id) ?? null,
    persistOperationCheckpoint: async ({ expected, next }) => {
      const current = operationCheckpoints.get(next.operation.operationId) ?? null;
      if (current?.phase !== expected) return false;
      operationCheckpoints.set(next.operation.operationId, next);
      return true;
    },
  });
  return gate.authorizeResult({ operation, message, signature });
}

function validSignature() {
  return sign(null, Buffer.from(message, "utf8"), validatorKeyPair.privateKey).toString("hex");
}

function setup(options = {}) {
  const checkpoints = [];
  const stored = new Map();
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: clients(options),
    persistCheckpoint: async (checkpoint) => {
      checkpoints.push(checkpoint);
      stored.set(checkpoint.operationId, checkpoint);
      return true;
    },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  return { coordinator, checkpoints, stored };
}
const expectedIntent = {
  ...intentExpected,
  operation: undefined,
};
const intentBinding = {
  ...intentExpected,
  // The verifier consumes the critical receipt projection only.
};
const resultTransition = {
  previousGeneration: intentExpected.resultingGeneration,
  resultingGeneration: intentExpected.resultingGeneration + 1,
  previousJournalDigest: intentExpected.resultingJournalDigest,
  resultingJournalDigest: "1".repeat(64),
};

test("four independent authority receipts form signer-side intent quorum", async () => {
  const { coordinator, checkpoints } = setup();
  const result = await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  assert.equal(result.matchingReceipts, 4);
  assert.deepEqual(result.authorityIds, ["authority-1", "authority-2", "authority-3", "authority-4"]);
  assert.deepEqual(checkpoints.map((entry) => entry.phase), [
    "INTENT_SUBMITTING", "INTENT_QUORUM_COMMITTED",
  ]);
});

test("three of four authorities are sufficient when one is unavailable", async () => {
  const { coordinator } = setup({ unavailable: [3] });
  const result = await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  assert.equal(result.matchingReceipts, 3);
});

test("two unavailable authorities fail closed without recording a quorum", async () => {
  const { coordinator, checkpoints } = setup({ unavailable: [2, 3] });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_QUORUM_NOT_REACHED",
  );
  assert.deepEqual(checkpoints.map((entry) => entry.phase), ["INTENT_SUBMITTING"]);
});

test("a validly signed but conflicting fourth authority receipt halts quorum", async () => {
  const { coordinator, checkpoints } = setup({ conflictIndex: 3 });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    /WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/,
  );
  assert.deepEqual(checkpoints.map((entry) => entry.phase), ["INTENT_SUBMITTING"]);
});



test("a sequence-primary outage is classified as transient unavailability", async () => {
  const authorityClients = clients();
  authorityClients[3].commitIntent = async () => {
    throw Object.assign(new Error("sequence primary unavailable"), {
      code: "WITNESS_SEQUENCE_PRIMARY_UNAVAILABLE",
    });
  };
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async () => true,
    loadCheckpoint: async () => null,
  });
  const result = await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  assert.equal(result.matchingReceipts, 3);
});

test("a fatal authority identity or fence error halts even when three peers return receipts", async () => {
  const authorityClients = clients();
  authorityClients[3].commitIntent = async () => {
    throw Object.assign(new Error("authority database identity mismatch"), {
      code: "WITNESS_LOCAL_DATABASE_IDENTITY_MISMATCH",
    });
  };
  const checkpoints = [];
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); return true; },
    loadCheckpoint: async () => null,
  });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_LOCAL_DATABASE_IDENTITY_MISMATCH",
  );
  assert.deepEqual(checkpoints.map((entry) => entry.phase), ["INTENT_SUBMITTING"]);
});

test("authority endpoint cannot return another authority's receipt", async () => {
  const authorities = clients();
  authorities[0].commitIntent = async () => ({ receipt: makeReceipt(1, intentExpected) });
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities,
    persistCheckpoint: async () => true,
    loadCheckpoint: async () => null,
  });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_AUTHORITY_RESPONSE_IDENTITY_MISMATCH",
  );
});

test("result quorum binds exact signature digest and persists before and after collection", async () => {
  const { coordinator, checkpoints, stored } = setup();
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  const result = await authorizedCommitResult(coordinator, stored, signature);
  assert.equal(result.matchingReceipts, 4);
  assert.deepEqual(checkpoints.map((entry) => entry.phase), [
    "INTENT_SUBMITTING", "INTENT_QUORUM_COMMITTED",
    "RESULT_SUBMITTING", "RESULT_QUORUM_COMMITTED",
  ]);
  assert.equal(checkpoints[2].resultDigest, resultDigest);
});

test("result quorum rejects a caller-supplied digest that differs from signature bytes", async () => {
  const { coordinator, checkpoints } = setup();
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  await assert.rejects(
    coordinator.commitResult({
      operation,
      signature,
      expectedReceipt: {
        ...expectedResultFor(signature),
        resultDigest: "9".repeat(64),
      },
    }),
    (error) => error.code === "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED",
  );
  assert.deepEqual(checkpoints.map((entry) => entry.phase), [
    "INTENT_SUBMITTING", "INTENT_QUORUM_COMMITTED",
  ]);
});

test("result quorum rejects caller-controlled transition fields even with the correct signature digest", async () => {
  let resultCalls = 0;
  const authorityClients = clients();
  for (const authority of authorityClients) {
    const original = authority.commitResult;
    authority.commitResult = async (...args) => { resultCalls += 1; return original(...args); };
  }
  const stored = new Map();
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async (checkpoint) => { stored.set(checkpoint.operationId, checkpoint); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  await assert.rejects(coordinator.commitResult({
    operation,
    signature,
    expectedReceipt: {
      ...expectedResultFor(signature),
      resultingJournalDigest: "9".repeat(64),
    },
  }), (error) => error.code === "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED");
  assert.equal(resultCalls, 0);
});

test("result quorum cannot be reached with only two authority responses", async () => {
  const checkpoints = [];
  const stored = new Map();
  const authorityClients = clients();
  authorityClients[1].commitResult = async () => { throw Object.assign(new Error("unavailable"), { code: "WITNESS_UNAVAILABLE" }); };
  authorityClients[2].commitResult = async () => { throw Object.assign(new Error("unavailable"), { code: "WITNESS_UNAVAILABLE" }); };
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async (checkpoint) => { checkpoints.push(checkpoint); stored.set(checkpoint.operationId, checkpoint); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  await assert.rejects(
    authorizedCommitResult(coordinator, stored, signature),
    (error) => error.code === "WITNESS_QUORUM_NOT_REACHED",
  );
});


test("coordinator recomputes the canonical operation digest before contacting authorities", async () => {
  const { coordinator, checkpoints } = setup();
  await assert.rejects(
    authorizedCommitIntent(coordinator, {
      operation: { ...operation, consensusHeight: operation.consensusHeight + 1 },
      expectedReceipt: intentBinding,
    }),
    (error) => error.code === "WITNESS_TRANSITION_REQUEST_DIGEST_INVALID",
  );
  assert.equal(checkpoints.length, 0);
});

test("result receipts cannot be collected before a durable intent quorum", async () => {
  const { coordinator, checkpoints, stored } = setup();
  const signature = validSignature();
  await assert.rejects(
    authorizedCommitResult(coordinator, stored, signature),
    /WITNESS_V2_INTENT_CHECKPOINT_REQUIRED/,
  );
  assert.equal(checkpoints.length, 0);
});


test("coordinator snapshots pinned authority keys against caller mutation", async () => {
  const mutableAuthoritySet = structuredClone(authoritySet);
  const stored = new Map();
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet: mutableAuthoritySet,
    authorities: clients(),
    persistCheckpoint: async (checkpoint) => { stored.set(checkpoint.operationId, checkpoint); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  mutableAuthoritySet.authorities[0].publicKey = "9".repeat(64);
  const result = await authorizedCommitIntent(coordinator, {
    operation, expectedReceipt: intentBinding,
  });
  assert.equal(result.matchingReceipts, 4);
});


test("result phase rejects a durable checkpoint naming unpinned authorities", async () => {
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: clients(),
    persistCheckpoint: async () => true,
    loadCheckpoint: async () => ({
      phase: "INTENT_QUORUM_COMMITTED",
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      authoritySetVersion: authoritySet.version,
      authorityIds: ["rogue-a", "rogue-b", "rogue-c"],
    }),
  });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  await assert.rejects(
    coordinator.commitResult({
      operation, signature,
      expectedReceipt: expectedResultFor(signature),
    }),
    (error) => error.code === "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED",
  );
});

test("coordinator does not contact authorities when durable intent-submission checkpoint fails", async () => {
  let authorityCalls = 0;
  const authorityClients = clients();
  for (const authority of authorityClients) {
    const original = authority.commitIntent;
    authority.commitIntent = async (...args) => { authorityCalls += 1; return original(...args); };
  }
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async () => { throw new Error("durable checkpoint unavailable"); },
    loadCheckpoint: async () => null,
  });
  await assert.rejects(authorizedCommitIntent(coordinator, {
    operation, expectedReceipt: intentBinding,
  }), /durable checkpoint unavailable/);
  assert.equal(authorityCalls, 0);
});

test("coordinator stops before authority calls when checkpoint store does not confirm durability", async () => {
  let authorityCalls = 0;
  const authorityClients = clients();
  for (const authority of authorityClients) {
    const original = authority.commitIntent;
    authority.commitIntent = async (...args) => {
      authorityCalls += 1;
      return original(...args);
    };
  }
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async () => false,
    loadCheckpoint: async () => null,
  });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_CHECKPOINT_NOT_DURABLE",
  );
  assert.equal(authorityCalls, 0);
});

test("coordinator withholds result quorum when final durable checkpoint write fails", async () => {
  const stored = new Map();
  let failFinalWrite = false;
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: clients(),
    persistCheckpoint: async (checkpoint) => {
      if (failFinalWrite && checkpoint.phase === "RESULT_QUORUM_COMMITTED") {
        throw new Error("result checkpoint durability uncertain");
      }
      stored.set(checkpoint.operationId, checkpoint);
      return true;
    },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  failFinalWrite = true;
  await assert.rejects(authorizedCommitResult(coordinator, stored, signature), /result checkpoint durability uncertain/);
});

test("durable intent checkpoint retains signed receipt evidence for restart verification", async () => {
  const { coordinator, stored } = setup();
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const checkpoint = structuredClone(stored.get(operation.operationId));
  assert.equal(checkpoint.intentReceipts.length, 4);
  const altered = { ...checkpoint.intentReceipts[0], payload: { ...checkpoint.intentReceipts[0].payload, resultingJournalDigest: "9".repeat(64) } };
  checkpoint.intentReceipts[0] = altered;
  stored.set(operation.operationId, checkpoint);
  const resumed = createIndependentWitnessQuorumCoordinator({
    authoritySet, authorities: clients(), persistCheckpoint: async (value) => { stored.set(value.operationId, value); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  // Recovery must re-enter through the verified v2 authorization boundary.
  // The coordinator then verifies its persisted receipt evidence before accepting
  // another INTENT collection; a modified receipt must be rejected as tampered.
  await assert.rejects(
    authorizedCommitIntent(resumed),
    (error) => error.message === "WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH",
  );
});

test("durable result checkpoint retains both intent and result receipt evidence", async () => {
  const { coordinator, stored } = setup();
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  await authorizedCommitResult(coordinator, stored, signature);
  const checkpoint = stored.get(operation.operationId);
  assert.equal(checkpoint.phase, "RESULT_QUORUM_COMMITTED");
  assert.equal(checkpoint.intentReceipts.length, 4);
  assert.equal(checkpoint.resultReceipts.length, 4);
  assert.equal(checkpoint.resultAuthorityIds.length, 4);
});

test("result receipt must advance exactly from the committed intent generation", async () => {
  let resultCalls = 0;
  const authorityClients = clients();
  for (const authority of authorityClients) {
    const original = authority.commitResult;
    authority.commitResult = async (...args) => { resultCalls += 1; return original(...args); };
  }
  const stored = new Map();
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet, authorities: authorityClients,
    persistCheckpoint: async (checkpoint) => { stored.set(checkpoint.operationId, checkpoint); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  await assert.rejects(coordinator.commitResult({
    operation, signature,
    expectedReceipt: {
      ...intentExpected, ...resultTransition,
      previousGeneration: intentExpected.previousGeneration,
      operationType: "SIGNATURE_RESULT", resultDigest,
      resultCode: "SIGNATURE_COMMITTED",
    },
  }), (error) => error.code === "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED");
  assert.equal(resultCalls, 0);
});

test("committed RESULT recovery returns verified receipts without contacting authorities again", async () => {
  const stored = new Map();
  let resultCalls = 0;
  const authorityClients = clients();
  for (const authority of authorityClients) {
    const original = authority.commitResult;
    authority.commitResult = async (...args) => {
      resultCalls += 1;
      return original(...args);
    };
  }
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async (checkpoint) => { stored.set(checkpoint.operationId, checkpoint); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const first = await authorizedCommitResult(coordinator, stored, signature);
  assert.equal(first.matchingReceipts, 4);
  assert.equal(resultCalls, 4);
  resultCalls = 0;
  const recovered = await authorizedCommitResult(coordinator, stored, signature);
  assert.equal(recovered.matchingReceipts, 4);
  assert.equal(recovered.receipts.length, 4);
  assert.equal(resultCalls, 0);
});

test("restart rejects tampered persisted result receipt evidence", async () => {
  const { coordinator, stored } = setup();
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  await authorizedCommitResult(coordinator, stored, signature);
  const checkpoint = structuredClone(stored.get(operation.operationId));
  checkpoint.resultReceipts[0] = {
    ...checkpoint.resultReceipts[0],
    payload: { ...checkpoint.resultReceipts[0].payload, resultDigest: "9".repeat(64) },
  };
  stored.set(operation.operationId, checkpoint);
  const resumed = createIndependentWitnessQuorumCoordinator({
    authoritySet, authorities: clients(),
    persistCheckpoint: async (value) => { stored.set(value.operationId, value); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  await assert.rejects(authorizedCommitResult(resumed, stored, signature),
    /WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/);
});

test("coordinator snapshots operation identity before awaiting authority network calls", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let observedHeight = null;
  const authorityClients = clients();
  for (let index = 0; index < authorityClients.length; index += 1) {
    authorityClients[index].commitIntent = async ({ operation: received }) => {
      await gate;
      observedHeight = received.consensusHeight;
      return { receipt: makeReceipt(index, intentExpected) };
    };
  }
  const stored = new Map();
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet, authorities: authorityClients,
    persistCheckpoint: async (checkpoint) => { stored.set(checkpoint.operationId, checkpoint); return true; },
    loadCheckpoint: async (operationId) => stored.get(operationId) ?? null,
  });
  const mutableOperation = { ...operation };
  const pending = authorizedCommitIntent(coordinator, { operation: mutableOperation, expectedReceipt: intentBinding });
  mutableOperation.consensusHeight += 1;
  release();
  await pending;
  assert.equal(observedHeight, operation.consensusHeight);
});


test("direct coordinator callers cannot forge or bypass verified v2 intent authorization", async () => {
  const { coordinator, checkpoints } = setup();
  await assert.rejects(
    coordinator.commitIntent({ operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED",
  );
  await assert.rejects(
    coordinator.commitIntent({
      operation,
      expectedReceipt: intentBinding,
      authorization: {
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        authoritySetVersion: authoritySet.version,
        expectedReceipt: intentBinding,
      },
    }),
    (error) => error.code === "WITNESS_V2_INTENT_AUTHORIZATION_REQUIRED",
  );
  assert.equal(checkpoints.length, 0);
});


test("coordinator rejects accessor-backed authority methods without executing getters", () => {
  const authorityClients = clients();
  let executed = 0;
  Object.defineProperty(authorityClients[0], "commitIntent", {
    enumerable: true,
    get() { executed += 1; throw new Error("authority method getter executed"); },
  });
  assert.throws(() => createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async () => true,
    loadCheckpoint: async () => null,
  }), { code: "WITNESS_PROVIDER_METHOD_INVALID" });
  assert.equal(executed, 0);
});

test("coordinator rejects accessor-backed authority receipts without executing getters", async () => {
  const authorityClients = clients();
  let executed = 0;
  authorityClients[0].commitIntent = async () => {
    const receipt = makeReceipt(0, intentExpected);
    Object.defineProperty(receipt.payload, "resultingGeneration", {
      enumerable: true,
      get() { executed += 1; throw new Error("receipt getter executed"); },
    });
    return { receipt };
  };
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: authorityClients,
    persistCheckpoint: async () => true,
    loadCheckpoint: async () => null,
  });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_AUTHORITY_RESPONSE_INVALID",
  );
  assert.equal(executed, 0);
});

test("coordinator rejects accessor-backed checkpoint records without executing getters", async () => {
  let executed = 0;
  let persisted = 0;
  const hostileCheckpoint = { operationId: operation.operationId };
  Object.defineProperty(hostileCheckpoint, "phase", {
    enumerable: true,
    get() { executed += 1; throw new Error("checkpoint getter executed"); },
  });
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: clients(),
    persistCheckpoint: async () => { persisted += 1; return true; },
    loadCheckpoint: async () => hostileCheckpoint,
  });
  await assert.rejects(
    authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding }),
    (error) => error.code === "WITNESS_CHECKPOINT_INVALID",
  );
  assert.equal(executed, 0);
  assert.equal(persisted, 0);
});


test("coordinator rejects accessor-backed RESULT checkpoint records without executing getters", async () => {
  const signature = validSignature();
  const cleanPrior = {
    phase: "INTENT_QUORUM_COMMITTED",
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    authoritySetVersion: authoritySet.version,
    operation,
    authorityIds: ["authority-1", "authority-2", "authority-3"],
    intentReceipts: [0, 1, 2].map((index) => makeReceipt(index, intentExpected)),
  };
  let executed = 0;
  const hostilePrior = { ...cleanPrior };
  Object.defineProperty(hostilePrior, "phase", {
    enumerable: true,
    get() { executed += 1; throw new Error("result checkpoint getter executed"); },
  });
  const coordinator = createIndependentWitnessQuorumCoordinator({
    authoritySet,
    authorities: clients(),
    persistCheckpoint: async () => true,
    loadCheckpoint: async () => hostilePrior,
  });
  const gate = createWitnessV2ResultAuthorization({
    authoritySet,
    quorumCoordinator: coordinator,
    loadOperationCheckpoint: async () => cleanPrior,
    persistOperationCheckpoint: async () => true,
  });
  await assert.rejects(
    gate.authorizeResult({ operation, message, signature }),
    (error) => error.code === "WITNESS_CHECKPOINT_INVALID",
  );
  assert.equal(executed, 0);
});


test("coordinator snapshots RESULT operation before checking its authorization capability", async () => {
  const { coordinator, stored } = setup();
  await authorizedCommitIntent(coordinator, { operation, expectedReceipt: intentBinding });
  const signature = validSignature();
  let executed = 0;
  const wrappedCoordinator = {
    async commitResult(input) {
      const hostileOperation = { ...input.operation };
      Object.defineProperty(hostileOperation, "chainId", {
        enumerable: true,
        get() { executed += 1; throw new Error("coordinator operation getter executed"); },
      });
      return coordinator.commitResult({ ...input, operation: hostileOperation });
    },
  };
  const gate = createWitnessV2ResultAuthorization({
    authoritySet,
    quorumCoordinator: wrappedCoordinator,
    loadOperationCheckpoint: async () => ({
      ...stored.get(operation.operationId),
      operation,
    }),
    persistOperationCheckpoint: async () => true,
  });
  await assert.rejects(
    gate.authorizeResult({ operation, message, signature }),
    (error) => error.code === "WITNESS_QUORUM_OPERATION_INVALID",
  );
  assert.equal(executed, 0);
});
