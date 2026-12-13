import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createWitnessV2KeyInvocation } from "../node/witness-v2-key-invocation.js";
import { createWitnessV2ResultAuthorization } from "../node/witness-v2-result-authorization.js";
import { deriveWitnessResultReceiptExpectation } from "../node/witness-authority-transition-expectation.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 5,
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const validator = generateKeyPairSync("ed25519");
const validatorPublicKey = validator.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const message = "SNN-VOTE-v1|snn-testnet|prevote|10|2|ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff";
const messageDigest = createHash("sha256").update(message, "utf8").digest("hex");
const operation = {
  chainId: "snn-testnet",
  validatorPublicKey,
  signerInstanceId: "signer-key-01",
  operationId: "a".repeat(64),
  operationType: "prevote",
  consensusHeight: 10,
  consensusRound: 2,
  messageDigest,
  fenceEpoch: 3,
};
operation.requestDigest = createHash("sha256").update(JSON.stringify([
  "SNN-WITNESS-OPERATION-v1", operation.chainId, operation.validatorPublicKey,
  operation.signerInstanceId, operation.operationId, operation.operationType,
  operation.consensusHeight, operation.consensusRound, operation.messageDigest,
  operation.fenceEpoch,
]), "utf8").digest("hex");

function receipt(payload, index) {
  return {
    payload,
    signature: sign(null, Buffer.concat([
      Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
      canonicalizeWitnessReceiptPayload(payload),
    ]), pairs[index].privateKey).toString("hex"),
  };
}

const intentBase = {
  protocol: "SNN-WITNESS-RECEIPT-v1",
  authoritySetVersion: authoritySet.version,
  chainId: operation.chainId,
  validatorPublicKey: operation.validatorPublicKey,
  signerInstanceId: operation.signerInstanceId,
  operationType: "INTENT",
  operationId: operation.operationId,
  requestDigest: operation.requestDigest,
  previousGeneration: 6,
  resultingGeneration: 7,
  previousJournalDigest: "b".repeat(64),
  resultingJournalDigest: "c".repeat(64),
  resultDigest: null,
  fenceEpoch: operation.fenceEpoch,
  terminalStatus: "COMMITTED",
  resultCode: "INTENT_COMMITTED",
};
const intentReceipts = [0, 1, 2].map((index) => receipt({
  ...intentBase,
  authorityId: authoritySet.authorities[index].authorityId,
  authorityKeyId: authoritySet.authorities[index].keyId,
  auditCheckpoint: `sha256:${String(index + 1).repeat(64)}`,
}, index));

function setup({ provider, failSubmittingCheckpoint = false, corruptIntent = false, failResultAuthorization = false } = {}) {
  let checkpoint = {
    phase: "INTENT_QUORUM_COMMITTED",
    operation,
    authoritySetVersion: authoritySet.version,
    authorityIds: ["authority-1", "authority-2", "authority-3"],
    receipts: structuredClone(intentReceipts),
  };
  if (corruptIntent) checkpoint.receipts[0].signature = "0".repeat(128);
  let invocations = 0;
  let resultCalls = 0;
  const providerResults = new Map();
  const keyProvider = provider ?? {
    protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
    async invokeOnce(input) {
      invocations += 1;
      const signature = sign(null, Buffer.from(input.message, "utf8"), validator.privateKey).toString("hex");
      const result = {
        status: "COMPLETED",
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest,
        signature,
      };
      providerResults.set(input.operationId, result);
      return result;
    },
    async resolveOperation(input) {
      return providerResults.get(input.operationId) ?? {
        status: "NOT_FOUND",
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest,
        signature: null,
      };
    },
  };
  const gate = createWitnessV2KeyInvocation({
    authoritySet,
    keyProvider,
    resultAuthorization: {
      async authorizeResult({ operation: resultOperation, message: resultMessage, signature }) {
        resultCalls += 1;
        assert.equal(resultOperation.operationId, operation.operationId);
        assert.equal(resultMessage, message);
        assert.equal(signature.length, 128);
        if (failResultAuthorization) throw new Error("result quorum unavailable");
        const expectedResult = deriveWitnessResultReceiptExpectation({
          operation,
          intentExpectation: { ...intentBase, authoritySetVersion: authoritySet.version },
          signature,
        });
        const receipts = [0, 1, 2].map((index) => receipt({
          ...expectedResult,
          authorityId: authoritySet.authorities[index].authorityId,
          authorityKeyId: authoritySet.authorities[index].keyId,
          auditCheckpoint: `sha256:${String(index + 5).repeat(64)}`,
        }, index));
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
      if (failSubmittingCheckpoint && next.phase === "KEY_INVOCATION_SUBMITTING") return false;
      if (checkpoint.phase !== expected) return false;
      checkpoint = structuredClone(next);
      return true;
    },
  });
  return { gate, getCheckpoint: () => checkpoint, getInvocations: () => invocations, getResultCalls: () => resultCalls };
}

test("key invocation requires a verified INTENT quorum and durably checkpoints before calling the provider", async () => {
  const state = setup();
  const result = await state.gate.invoke({ operation, message });
  assert.equal(result.signature.length, 128);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
  assert.equal(state.getInvocations(), 1);
});

test("a completed key invocation is returned from the checkpoint without a second provider call", async () => {
  const state = setup();
  const first = await state.gate.invoke({ operation, message });
  const second = await state.gate.invoke({ operation, message });
  assert.equal(second.signature, first.signature);
  assert.equal(state.getInvocations(), 1);
});

test("unknown provider outcome is persisted and never blindly retried", async () => {
  let calls = 0;
  const state = setup({ provider: {
    protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
    async invokeOnce() { calls += 1; throw new Error("connection lost"); },
    async resolveOperation(input) {
      return {
        status: "NOT_FOUND", operationId: input.operationId,
        requestDigest: input.requestDigest, fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest, signature: null,
      };
    },
  } });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_OUTCOME_UNKNOWN");
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(calls, 1);
});

test("a failed durable pre-invocation checkpoint prevents key-provider access", async () => {
  const state = setup({ failSubmittingCheckpoint: true });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_CHECKPOINT_NOT_DURABLE/);
  assert.equal(state.getInvocations(), 0);
});

test("forged INTENT evidence is rejected before the key provider is invoked", async () => {
  const state = setup({ corruptIntent: true });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_RECEIPT_SIGNATURE_INVALID/);
  assert.equal(state.getInvocations(), 0);
});

test("a provider signature for the wrong key or message is never released", async () => {
  const state = setup({ provider: {
    protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
    async invokeOnce(input) {
      return {
        status: "COMPLETED", operationId: input.operationId,
        requestDigest: input.requestDigest, fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest, signature: "0".repeat(128),
      };
    },
    async resolveOperation(input) {
      return {
        status: "NOT_FOUND", operationId: input.operationId,
        requestDigest: input.requestDigest, fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest, signature: null,
      };
    },
  } });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_PROVIDER_SIGNATURE_INVALID/);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_FAILED");
});

test("key invocation releases a signature only after a real verified RESULT quorum", async () => {
  let checkpoint = {
    phase: "INTENT_QUORUM_COMMITTED",
    operation,
    authoritySetVersion: authoritySet.version,
    authorityIds: ["authority-1", "authority-2", "authority-3"],
    receipts: structuredClone(intentReceipts),
  };
  let providerCalls = 0;
  const load = async () => structuredClone(checkpoint);
  const persist = async ({ expected, next }) => {
    if (checkpoint.phase !== expected) return false;
    checkpoint = structuredClone(next);
    return true;
  };
  const resultAuthorization = createWitnessV2ResultAuthorization({
    authoritySet,
    quorumCoordinator: {
      async commitResult({ expectedReceipt }) {
        assert.equal(checkpoint.phase, "RESULT_SUBMITTING");
        const receipts = [0, 1, 2].map((index) => receipt({
          ...expectedReceipt,
          authorityId: authoritySet.authorities[index].authorityId,
          authorityKeyId: authoritySet.authorities[index].keyId,
          auditCheckpoint: `sha256:${String(index + 5).repeat(64)}`,
        }, index));
        const certificate = {
          authoritySetVersion: authoritySet.version,
          authorityIds: ["authority-1", "authority-2", "authority-3"],
          matchingReceipts: 3,
          threshold: 3,
          operationId: operation.operationId,
          operationType: "SIGNATURE_RESULT",
          receipts,
        };
        checkpoint = {
          ...checkpoint,
          phase: "RESULT_QUORUM_COMMITTED",
          resultDigest: expectedReceipt.resultDigest,
          resultAuthorityIds: certificate.authorityIds,
          resultReceipts: certificate.receipts,
        };
        return certificate;
      },
    },
    loadOperationCheckpoint: load,
    persistOperationCheckpoint: persist,
  });
  const gate = createWitnessV2KeyInvocation({
    authoritySet,
    resultAuthorization,
    keyProvider: {
      protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
      async invokeOnce(input) {
        providerCalls += 1;
        return {
          status: "COMPLETED",
          operationId: input.operationId,
          requestDigest: input.requestDigest,
          fenceEpoch: input.fenceEpoch,
          messageDigest: input.messageDigest,
          signature: sign(null, Buffer.from(input.message, "utf8"), validator.privateKey).toString("hex"),
        };
      },
      async resolveOperation(input) {
        return {
          status: "NOT_FOUND", operationId: input.operationId,
          requestDigest: input.requestDigest, fenceEpoch: input.fenceEpoch,
          messageDigest: input.messageDigest, signature: null,
        };
      },
    },
    loadOperationCheckpoint: load,
    persistOperationCheckpoint: persist,
  });
  const first = await gate.invoke({ operation, message });
  assert.equal(checkpoint.phase, "RESULT_QUORUM_COMMITTED");
  assert.equal(first.signature.length, 128);
  const second = await gate.invoke({ operation, message });
  assert.equal(second.signature, first.signature);
  assert.equal(providerCalls, 1);
});

test("signature is withheld until the RESULT authorization gate succeeds", async () => {
  const state = setup({ failResultAuthorization: true });
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    /WITNESS_V2_RESULT_AUTHORIZATION_PENDING/,
  );
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
  assert.equal(state.getInvocations(), 1);
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    /WITNESS_V2_RESULT_AUTHORIZATION_PENDING/,
  );
  assert.equal(state.getInvocations(), 1);
  assert.equal(state.getResultCalls(), 2);
});

test("message bytes must match the operation's precommitted message digest", async () => {
  const state = setup();
  await assert.rejects(state.gate.invoke({ operation, message: message + "x" }), /WITNESS_V2_MESSAGE_DIGEST_MISMATCH/);
  assert.equal(state.getInvocations(), 0);
});

test("recovers a lost provider response by resolving the same durable operation ID", async () => {
  let calls = 0;
  const results = new Map();
  const provider = {
    protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
    async invokeOnce(input) {
      calls += 1;
      const result = {
        status: "COMPLETED",
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest,
        signature: sign(null, Buffer.from(input.message, "utf8"), validator.privateKey).toString("hex"),
      };
      results.set(input.operationId, result);
      // Simulate the key service committing successfully while its response is lost.
      throw new Error("response channel dropped after commit");
    },
    async resolveOperation(input) {
      return results.get(input.operationId) ?? {
        status: "NOT_FOUND",
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest,
        signature: null,
      };
    },
  };
  const state = setup({ provider });
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/,
  );
  const recovered = await state.gate.invoke({ operation, message });
  assert.equal(recovered.signature.length, 128);
  assert.equal(calls, 1);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
});

test("refuses providers that do not declare the fenced idempotent operation contract", () => {
  assert.throws(() => createWitnessV2KeyInvocation({
    authoritySet,
    keyProvider: { async invoke() {} },
    resultAuthorization: { async authorizeResult() {} },
    async loadOperationCheckpoint() { return null; },
    async persistOperationCheckpoint() { return true; },
  }), /four pinned authorities, key provider, result authorization and durable checkpoint callbacks are required/);
});

test("does not recover a provider result from an old fencing epoch", async () => {
  let calls = 0;
  const state = setup({ provider: {
    protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
    async invokeOnce() { calls += 1; throw new Error("response lost"); },
    async resolveOperation(input) {
      return {
        status: "COMPLETED",
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        fenceEpoch: input.fenceEpoch - 1,
        messageDigest: input.messageDigest,
        signature: sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex"),
      };
    },
  } });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(calls, 1);
});

test("does not checkpoint a malformed signature recovered from provider lookup", async () => {
  const state = setup({ provider: {
    protocol: "SNN-KEY-PROVIDER-IDEMPOTENT-FENCE-v1",
    async invokeOnce() { throw new Error("response lost"); },
    async resolveOperation(input) {
      return {
        status: "COMPLETED",
        operationId: input.operationId,
        requestDigest: input.requestDigest,
        fenceEpoch: input.fenceEpoch,
        messageDigest: input.messageDigest,
        signature: "0".repeat(128),
      };
    },
  } });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_OUTCOME_UNKNOWN");
});
