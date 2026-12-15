import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { deriveWitnessResultReceiptExpectation } from "../node/witness-authority-transition-expectation.js";
import { createWitnessV2ResultAuthorization, assertVerifiedWitnessV2ResultAuthorization } from "../node/witness-v2-result-authorization.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const validator = generateKeyPairSync("ed25519");
const message = "snn-result-gate exact signing message";
const authoritySet = {
  version: 4,
  communityAuthorityId: "authority-1",
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const operation = {
  chainId: "snn-testnet",
  validatorPublicKey: validator.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
  signerInstanceId: "signer-result-01",
  operationId: "b".repeat(64),
  operationType: "prevote",
  consensusHeight: 8,
  consensusRound: 1,
  messageDigest: createHash("sha256").update(message, "utf8").digest("hex"),
  fenceEpoch: 2,
};
operation.requestDigest = createHash("sha256").update(JSON.stringify([
  "SNN-WITNESS-OPERATION-v1", operation.chainId, operation.validatorPublicKey,
  operation.signerInstanceId, operation.operationId, operation.operationType,
  operation.consensusHeight, operation.consensusRound, operation.messageDigest,
  operation.fenceEpoch,
]), "utf8").digest("hex");

function makeReceipt(payload, index) {
  const signature = sign(null, Buffer.concat([
    Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
    canonicalizeWitnessReceiptPayload(payload),
  ]), pairs[index].privateKey).toString("hex");
  return { payload, signature };
}

const intentPayload = {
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
  previousJournalDigest: "d".repeat(64),
  resultingJournalDigest: "e".repeat(64),
  resultDigest: null,
  fenceEpoch: operation.fenceEpoch,
  terminalStatus: "COMMITTED",
  resultCode: "INTENT_COMMITTED",
};
const intentReceipts = [0, 1, 2].map((index) => makeReceipt({
  ...intentPayload,
  authorityId: authoritySet.authorities[index].authorityId,
  authorityKeyId: authoritySet.authorities[index].keyId,
  auditCheckpoint: `sha256:${String(index + 1).repeat(64)}`,
}, index));

function setup({ tamper = false, priorPhase = "INTENT_QUORUM_COMMITTED", priorResultDigest = undefined } = {}) {
  let checkpoint = {
    phase: priorPhase,
    ...(priorResultDigest ? { resultDigest: priorResultDigest } : {}),
    operation,
    authoritySetVersion: authoritySet.version,
    authorityIds: ["authority-1", "authority-2", "authority-3"],
    receipts: intentReceipts,
  };
  let commits = 0;
  const gate = createWitnessV2ResultAuthorization({
    authoritySet,
    quorumCoordinator: {
      async commitResult({ operation: receivedOperation, expectedReceipt }) {
        assert.equal(Object.isFrozen(receivedOperation), true);
        assert.equal(receivedOperation.operationId, operation.operationId);
        commits += 1;
        const receipts = [0, 1, 2].map((index) => makeReceipt({
          ...expectedReceipt,
          authorityId: authoritySet.authorities[index].authorityId,
          authorityKeyId: authoritySet.authorities[index].keyId,
          auditCheckpoint: `sha256:${String(index + 5).repeat(64)}`,
        }, index));
        if (tamper) receipts[1].signature = "0".repeat(128);
        return {
          authoritySetVersion: authoritySet.version,
          authorityIds: ["authority-1", "authority-2", "authority-3"],
          matchingReceipts: 3,
          threshold: 3,
          operationId: operation.operationId,
          operationType: "SIGNATURE_RESULT",
          receipts,
        };
      },
    },
    async loadOperationCheckpoint() { return structuredClone(checkpoint); },
    async persistOperationCheckpoint({ expected, next }) {
      if (checkpoint.phase !== expected) return false;
      checkpoint = structuredClone(next);
      return true;
    },
  });
  return { gate, getCheckpoint: () => checkpoint, getCommits: () => commits };
}

const signature = sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");

test("result gate verifies and durably records a signed 3-of-4 result quorum", async () => {
  const state = setup();
  const certificate = await state.gate.authorizeResult({ operation, message, signature });
  assert.equal(certificate.matchingReceipts, 3);
  assert.equal(state.getCheckpoint().phase, "RESULT_QUORUM_COMMITTED");
  assert.equal(state.getCheckpoint().resultDigest,
    createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex"));
});

test("result gate rejects an invalid validator signature before contacting authorities", async () => {
  const state = setup();
  await assert.rejects(
    state.gate.authorizeResult({ operation, message, signature: "00".repeat(64) }),
    /WITNESS_V2_VALIDATOR_SIGNATURE_INVALID/,
  );
  assert.equal(state.getCommits(), 0);
});

test("result gate rejects a forged coordinator receipt", async () => {
  const state = setup({ tamper: true });
  await assert.rejects(
    state.gate.authorizeResult({ operation, message, signature }),
    /WITNESS_RECEIPT_SIGNATURE_INVALID/,
  );
  assert.equal(state.getCheckpoint().phase, "RESULT_SUBMITTING");
});

test("result gate returns the verified saved certificate without resubmitting", async () => {
  const state = setup();
  const first = await state.gate.authorizeResult({ operation, message, signature });
  const second = await state.gate.authorizeResult({ operation, message, signature });
  assert.equal(state.getCommits(), 1);
  assert.deepEqual(second.authorityIds, first.authorityIds);
});

test("result gate never permits a different signature for an unresolved operation", async () => {
  const otherSignature = sign(null, Buffer.from(message, "utf8"), pairs[3].privateKey).toString("hex");
  const otherDigest = createHash("sha256").update(Buffer.from(otherSignature, "hex")).digest("hex");
  const state = setup({ priorPhase: "RESULT_SUBMITTING", priorResultDigest: otherDigest });
  await assert.rejects(
    state.gate.authorizeResult({ operation, message, signature }),
    /WITNESS_V2_RESULT_SIGNATURE_CONFLICT/,
  );
  assert.equal(state.getCommits(), 0);
});

test("result expectation binds the exact signature bytes", () => {
  const expected = deriveWitnessResultReceiptExpectation({
    operation,
    intentExpectation: {
      ...intentPayload,
      authoritySetVersion: authoritySet.version,
    },
    signature,
  });
  assert.equal(expected.resultDigest,
    createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex"));
});


test("result gate rejects accessor-backed operation fields without executing getters", async () => {
  const state = setup();
  let executed = 0;
  const hostile = { ...operation };
  Object.defineProperty(hostile, "chainId", {
    enumerable: true,
    get() { executed += 1; throw new Error("operation getter executed"); },
  });
  await assert.rejects(
    state.gate.authorizeResult({ operation: hostile, message, signature }),
    (error) => error.code === "WITNESS_V2_OPERATION_INVALID",
  );
  assert.equal(executed, 0);
  assert.equal(state.getCommits(), 0);
});


test("exported RESULT capability verifier does not execute hostile operation getters", () => {
  let executed = 0;
  const hostileOperation = {};
  Object.defineProperty(hostileOperation, "operationId", {
    enumerable: true,
    get() { executed += 1; throw new Error("operationId getter executed"); },
  });
  assert.throws(() => assertVerifiedWitnessV2ResultAuthorization({
    authorization: {},
    operation: hostileOperation,
    signatureDigest: "a".repeat(64),
    expectedReceipt: {},
    authoritySetVersion: 4,
  }), (error) => error.code === "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED");
  assert.equal(executed, 0);
});
