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
  communityAuthorityId: "authority-1",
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

function setup({ provider, failSubmittingCheckpoint = false, failResultCheckpoint = false, corruptIntent = false, failResultAuthorization = false, hostileCheckpoint = false, hostileResultCertificate = false } = {}) {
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
  let failResultCheckpointOnce = failResultCheckpoint;
  const keyProvider = provider ?? {
    async invoke({ message: exactMessage }) {
      invocations += 1;
      return sign(null, Buffer.from(exactMessage, "utf8"), validator.privateKey).toString("hex");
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
        const certificate = {
          authoritySetVersion: authoritySet.version,
          authorityIds: ["authority-1", "authority-2", "authority-3"],
          matchingReceipts: 3,
          threshold: 3,
          operationId: operation.operationId,
          operationType: "SIGNATURE_RESULT",
          receipts,
        };
        if (hostileResultCertificate) {
          Object.defineProperty(certificate, "threshold", {
            enumerable: true,
            get() { throw new Error("untrusted result certificate getter"); },
          });
        }
        return certificate;
      },
    },
    async loadOperationCheckpoint() {
      if (!hostileCheckpoint) return structuredClone(checkpoint);
      const hostile = { ...checkpoint };
      Object.defineProperty(hostile, "phase", {
        enumerable: true,
        get() { throw new Error("untrusted checkpoint getter"); },
      });
      return hostile;
    },
    async persistOperationCheckpoint({ expected, next }) {
      if (failSubmittingCheckpoint && next.phase === "KEY_INVOCATION_SUBMITTING") return false;
      if (failResultCheckpointOnce && next.phase === "KEY_INVOCATION_COMPLETED") {
        failResultCheckpointOnce = false;
        return false;
      }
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
  const state = setup({ provider: { async invoke() { calls += 1; throw new Error("connection lost"); } } });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_OUTCOME_UNKNOWN");
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(calls, 1);
});


test("unknown key outcome is recovered from an authoritative SIGNED status without a second invocation", async () => {
  let invokeCalls = 0;
  let statusCalls = 0;
  const signature = sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");
  const provider = {
    async invoke() {
      invokeCalls += 1;
      throw new Error("response lost after provider commit");
    },
    async getOperationStatus(request) {
      statusCalls += 1;
      assert.equal(request.operationId, operation.operationId);
      assert.equal(request.requestDigest, operation.requestDigest);
      return {
        chainId: operation.chainId,
        validatorPublicKey: operation.validatorPublicKey,
        signerInstanceId: operation.signerInstanceId,
        operationId: operation.operationId,
        fenceEpoch: operation.fenceEpoch,
        messageDigest,
        status: "SIGNED",
        signature,
      };
    },
  };
  const state = setup({ provider });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  const recovered = await state.gate.invoke({ operation, message });
  assert.equal(recovered.signature, signature);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
  assert.equal(invokeCalls, 1);
  assert.equal(statusCalls, 1);
});

test("unknown key outcome retries only the same operation after authoritative NOT_FOUND", async () => {
  let invokeCalls = 0;
  let statusCalls = 0;
  const provider = {
    async invoke(request) {
      invokeCalls += 1;
      assert.equal(request.operationId, operation.operationId);
      assert.equal(request.requestDigest, operation.requestDigest);
      if (invokeCalls === 1) throw new Error("connection lost");
      return sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");
    },
    async getOperationStatus(request) {
      statusCalls += 1;
      assert.equal(request.operationId, operation.operationId);
      return {
        chainId: operation.chainId,
        validatorPublicKey: operation.validatorPublicKey,
        signerInstanceId: operation.signerInstanceId,
        operationId: operation.operationId,
        fenceEpoch: operation.fenceEpoch,
        messageDigest,
        status: "NOT_FOUND",
      };
    },
  };
  const state = setup({ provider });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  const recovered = await state.gate.invoke({ operation, message });
  assert.equal(recovered.signature.length, 128);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
  assert.equal(invokeCalls, 2);
  assert.equal(statusCalls, 1);
});

test("PENDING or mismatched key-provider status keeps the operation unresolved", async () => {
  let invokeCalls = 0;
  const provider = {
    async invoke() { invokeCalls += 1; throw new Error("timeout"); },
    async getOperationStatus() {
      return {
        chainId: operation.chainId,
        validatorPublicKey: operation.validatorPublicKey,
        signerInstanceId: operation.signerInstanceId,
        operationId: operation.operationId,
        fenceEpoch: operation.fenceEpoch,
        messageDigest,
        status: "PENDING",
      };
    },
  };
  const state = setup({ provider });
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  await assert.rejects(state.gate.invoke({ operation, message }), /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/);
  assert.equal(invokeCalls, 1);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_OUTCOME_UNKNOWN");
});


test("rejects an accessor-backed key invocation method without executing its getter", () => {
  let getterExecuted = false;
  const provider = {
    get invoke() {
      getterExecuted = true;
      throw new Error("untrusted key provider getter");
    },
    async getOperationStatus() {
      return {};
    },
  };
  assert.throws(() => setup({ provider }), /operation-bound key provider/);
  assert.equal(getterExecuted, false);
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
  const state = setup({ provider: { async invoke() { return "0".repeat(128); } } });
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
      async invoke({ message: exactMessage }) {
        providerCalls += 1;
        return sign(null, Buffer.from(exactMessage, "utf8"), validator.privateKey).toString("hex");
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


test("a concurrent duplicate cannot invoke the key while the first operation is in flight", async () => {
  let enteredResolve;
  let releaseResolve;
  const entered = new Promise((resolve) => { enteredResolve = resolve; });
  const release = new Promise((resolve) => { releaseResolve = resolve; });
  let providerCalls = 0;
  const provider = {
    async invoke({ operationId, requestDigest, message: exactMessage }) {
      providerCalls += 1;
      assert.equal(operationId, operation.operationId);
      assert.equal(requestDigest, operation.requestDigest);
      assert.equal(exactMessage, message);
      enteredResolve();
      await release;
      return sign(null, Buffer.from(exactMessage, "utf8"), validator.privateKey).toString("hex");
    },
  };
  const state = setup({ provider });

  // Hold the first provider call open after its durable SUBMITTING checkpoint.
  const first = state.gate.invoke({ operation, message });
  await entered;

  // A second process/request sees the ambiguous in-flight state. Without an
  // authoritative provider status API it must stop, not call the key again.
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/,
  );
  assert.equal(providerCalls, 1);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_SUBMITTING");

  releaseResolve();
  const result = await first;
  assert.equal(result.signature.length, 128);
  assert.equal(providerCalls, 1);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
});

test("a concurrent duplicate cannot invoke the key while the first operation is submitting", async () => {
  let releaseProvider;
  let announceProviderEntered;
  const providerEntered = new Promise((resolve) => { announceProviderEntered = resolve; });
  const providerRelease = new Promise((resolve) => { releaseProvider = resolve; });
  let providerCalls = 0;
  const signature = sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");
  const state = setup({
    provider: {
      async invoke() {
        providerCalls += 1;
        announceProviderEntered();
        await providerRelease;
        return signature;
      },
    },
  });

  const first = state.gate.invoke({ operation, message });
  await providerEntered;
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    /WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN/,
  );
  assert.equal(providerCalls, 1);
  releaseProvider();
  const completed = await first;
  assert.equal(completed.signature, signature);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
  assert.equal(providerCalls, 1);
});

test("a lost durable result checkpoint recovers the provider's signed outcome without a second key call", async () => {
  let invokeCalls = 0;
  let statusCalls = 0;
  const signature = sign(null, Buffer.from(message, "utf8"), validator.privateKey).toString("hex");
  const provider = {
    async invoke(request) {
      invokeCalls += 1;
      assert.equal(request.operationId, operation.operationId);
      return signature;
    },
    async getOperationStatus(request) {
      statusCalls += 1;
      assert.equal(request.operationId, operation.operationId);
      assert.equal(request.requestDigest, operation.requestDigest);
      return {
        chainId: operation.chainId,
        validatorPublicKey: operation.validatorPublicKey,
        signerInstanceId: operation.signerInstanceId,
        operationId: operation.operationId,
        fenceEpoch: operation.fenceEpoch,
        messageDigest,
        status: "SIGNED",
        signature,
      };
    },
  };
  const state = setup({ provider, failResultCheckpoint: true });
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    /WITNESS_V2_KEY_RESULT_CHECKPOINT_NOT_DURABLE/,
  );
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_SUBMITTING");
  assert.equal(invokeCalls, 1);

  const recovered = await state.gate.invoke({ operation, message });
  assert.equal(recovered.signature, signature);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
  assert.equal(invokeCalls, 1);
  assert.equal(statusCalls, 1);
});

test("an accessor-backed operation is rejected without executing its getter", async () => {
  const state = setup();
  let getterExecuted = false;
  const hostileOperation = { ...operation };
  Object.defineProperty(hostileOperation, "messageDigest", {
    enumerable: true,
    get() {
      getterExecuted = true;
      throw new Error("untrusted operation getter");
    },
  });
  await assert.rejects(
    state.gate.invoke({ operation: hostileOperation, message }),
    /WITNESS_V2_OPERATION_INVALID/,
  );
  assert.equal(getterExecuted, false);
  assert.equal(state.getInvocations(), 0);
});


test("an accessor-backed durable checkpoint is rejected before key-provider access", async () => {
  const state = setup({ hostileCheckpoint: true });
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    (error) => error.code === "WITNESS_V2_OPERATION_CHECKPOINT_INVALID",
  );
  assert.equal(state.getInvocations(), 0);
});


test("an accessor-backed RESULT certificate is rejected without executing getters", async () => {
  const state = setup({ hostileResultCertificate: true });
  await assert.rejects(
    state.gate.invoke({ operation, message }),
    (error) => error.code === "WITNESS_V2_RESULT_AUTHORIZATION_INVALID",
  );
  assert.equal(state.getInvocations(), 1);
  assert.equal(state.getCheckpoint().phase, "KEY_INVOCATION_COMPLETED");
});


test("accessor-backed request wrapper is rejected without executing getters", async () => {
  const state = setup();
  let getterExecuted = false;
  const hostileRequest = {};
  Object.defineProperty(hostileRequest, "operation", {
    enumerable: true,
    get() { getterExecuted = true; throw new Error("untrusted request getter"); },
  });
  Object.defineProperty(hostileRequest, "message", { enumerable: true, value: message });
  await assert.rejects(
    state.gate.invoke(hostileRequest),
    (error) => error.code === "WITNESS_V2_REQUEST_INVALID",
  );
  assert.equal(getterExecuted, false);
  assert.equal(state.getInvocations(), 0);
});
