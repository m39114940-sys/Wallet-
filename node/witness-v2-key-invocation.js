// Fail-closed at-most-once key invocation boundary for Witness v2.
// This does not provide provider-side idempotency or an anti-rollback backend.
// Its checkpoint callbacks must be backed by the independent monotonic trust
// domain specified in docs/security/witness-v2-signer-integration-contract.md.
import { createHash } from "node:crypto";
import { verifyText } from "../chain/crypto.js";
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";
import { clonePlainData, readDataMethod } from "./witness-safe-record.js";
import { deriveWitnessResultReceiptExpectation } from "./witness-authority-transition-expectation.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function snapshot(value, code) {
  try {
    const copy = structuredClone(value);
    if (!copy || typeof copy !== "object" || Array.isArray(copy) ||
        Object.getPrototypeOf(copy) !== Object.prototype) fail(code);
    return Object.freeze(copy);
  } catch {
    fail(code);
  }
}

function validateOperation(operation) {
  const operationKeys = [
    "chainId", "validatorPublicKey", "signerInstanceId", "operationId",
    "requestDigest", "operationType", "consensusHeight", "consensusRound",
    "messageDigest", "fenceEpoch",
  ].sort().join("|");
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      Object.keys(operation).sort().join("|") !== operationKeys) {
    fail("WITNESS_V2_OPERATION_INVALID");
  }
  if (!ID.test(operation.chainId ?? "") ||
      !HASH.test(operation.validatorPublicKey ?? "") ||
      !ID.test(operation.signerInstanceId ?? "") ||
      !HASH.test(operation.operationId ?? "") ||
      !HASH.test(operation.requestDigest ?? "") ||
      !["proposal", "prevote", "precommit"].includes(operation.operationType) ||
      !Number.isSafeInteger(operation.consensusHeight) || operation.consensusHeight < 1 ||
      !Number.isSafeInteger(operation.consensusRound) || operation.consensusRound < 0 ||
      !HASH.test(operation.messageDigest ?? "") ||
      !Number.isSafeInteger(operation.fenceEpoch) || operation.fenceEpoch < 1) {
    fail("WITNESS_V2_OPERATION_INVALID");
  }
  const expectedDigest = createHash("sha256").update(JSON.stringify([
    "SNN-WITNESS-OPERATION-v1",
    operation.chainId,
    operation.validatorPublicKey,
    operation.signerInstanceId,
    operation.operationId,
    operation.operationType,
    operation.consensusHeight,
    operation.consensusRound,
    operation.messageDigest,
    operation.fenceEpoch,
  ]), "utf8").digest("hex");
  if (expectedDigest !== operation.requestDigest) fail("WITNESS_V2_REQUEST_DIGEST_INVALID");
}

function verifyIntentCheckpoint(operation, checkpoint, authoritySet) {
  if (!checkpoint || !["INTENT_QUORUM_COMMITTED", "KEY_INVOCATION_SUBMITTING", "KEY_INVOCATION_OUTCOME_UNKNOWN"].includes(checkpoint.phase) ||
      checkpoint.operation?.operationId !== operation.operationId ||
      checkpoint.operation?.requestDigest !== operation.requestDigest ||
      checkpoint.operation?.chainId !== operation.chainId ||
      checkpoint.operation?.validatorPublicKey !== operation.validatorPublicKey ||
      checkpoint.operation?.signerInstanceId !== operation.signerInstanceId ||
      checkpoint.operation?.operationType !== operation.operationType ||
      checkpoint.operation?.consensusHeight !== operation.consensusHeight ||
      checkpoint.operation?.consensusRound !== operation.consensusRound ||
      checkpoint.operation?.messageDigest !== operation.messageDigest ||
      checkpoint.operation?.fenceEpoch !== operation.fenceEpoch ||
      checkpoint.authoritySetVersion !== authoritySet.version) {
    fail("WITNESS_V2_INTENT_CHECKPOINT_REQUIRED");
  }
  const receipts = checkpoint.receipts ?? checkpoint.intentReceipts;
  const first = receipts?.[0]?.payload;
  if (!first || first.operationType !== "INTENT" ||
      first.resultCode !== "INTENT_COMMITTED" ||
      first.terminalStatus !== "COMMITTED" || first.resultDigest !== null ||
      first.authoritySetVersion !== authoritySet.version ||
      first.chainId !== operation.chainId ||
      first.validatorPublicKey !== operation.validatorPublicKey ||
      first.signerInstanceId !== operation.signerInstanceId ||
      first.operationId !== operation.operationId ||
      first.requestDigest !== operation.requestDigest ||
      first.fenceEpoch !== operation.fenceEpoch ||
      !Number.isSafeInteger(first.previousGeneration) ||
      !Number.isSafeInteger(first.resultingGeneration) ||
      first.resultingGeneration !== first.previousGeneration + 1 ||
      !HASH.test(first.previousJournalDigest ?? "") ||
      !HASH.test(first.resultingJournalDigest ?? "")) {
    fail("WITNESS_V2_INTENT_CHECKPOINT_INVALID");
  }
  const expected = {
    protocol: "SNN-WITNESS-RECEIPT-v1",
    authoritySetVersion: authoritySet.version,
    chainId: operation.chainId,
    validatorPublicKey: operation.validatorPublicKey,
    signerInstanceId: operation.signerInstanceId,
    operationType: "INTENT",
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    previousGeneration: first.previousGeneration,
    resultingGeneration: first.resultingGeneration,
    previousJournalDigest: first.previousJournalDigest,
    resultingJournalDigest: first.resultingJournalDigest,
    resultDigest: null,
    fenceEpoch: operation.fenceEpoch,
    terminalStatus: "COMMITTED",
    resultCode: "INTENT_COMMITTED",
  };
  const verified = verifyWitnessReceiptQuorum({
    receipts,
    authoritySet,
    expected,
  });
  if (!Array.isArray(checkpoint.authorityIds) ||
      verified.authorityIds.join("|") !== checkpoint.authorityIds.slice().sort().join("|")) {
    fail("WITNESS_V2_INTENT_CHECKPOINT_INVALID");
  }
  return Object.freeze({
    receipts,
    authorityIds: verified.authorityIds,
    expected,
  });
}

async function authorizeAndValidateResult(
  resultAuthorization, loadOperationCheckpoint, operation, message, signature, checkpoint, authoritySet,
) {
  let certificate;
  try {
    certificate = await resultAuthorization.authorizeResult({ operation, message, signature });
  } catch {
    fail("WITNESS_V2_RESULT_AUTHORIZATION_PENDING");
  }
  const pinnedIds = new Set(authoritySet.authorities.map((entry) => entry.authorityId));
  if (!certificate || certificate.threshold !== 3 ||
      !Number.isSafeInteger(certificate.matchingReceipts) ||
      certificate.matchingReceipts < 3 || certificate.matchingReceipts > 4 ||
      certificate.authoritySetVersion !== authoritySet.version ||
      certificate.operationId !== operation.operationId ||
      certificate.operationType !== "SIGNATURE_RESULT" ||
      !Array.isArray(certificate.authorityIds) ||
      certificate.authorityIds.length !== certificate.matchingReceipts ||
      new Set(certificate.authorityIds).size !== certificate.authorityIds.length ||
      certificate.authorityIds.some((id) => !pinnedIds.has(id)) ||
      !Array.isArray(certificate.receipts) ||
      certificate.receipts.length !== certificate.matchingReceipts) {
    fail("WITNESS_V2_RESULT_AUTHORIZATION_INVALID");
  }
  // Do not trust an injected result gate's summary. Re-verify both phases from
  // the exact saved INTENT evidence and the exact validator signature bytes.
  const intent = verifyIntentCheckpoint(operation, {
    ...checkpoint,
    phase: "INTENT_QUORUM_COMMITTED",
  }, authoritySet);
  const expectedResult = deriveWitnessResultReceiptExpectation({
    operation,
    intentExpectation: intent.expected,
    signature,
  });
  const verified = verifyWitnessReceiptQuorum({
    receipts: certificate.receipts,
    authoritySet,
    expected: expectedResult,
  });
  if (verified.matchingReceipts !== certificate.matchingReceipts ||
      verified.authorityIds.join("|") !== certificate.authorityIds.slice().sort().join("|")) {
    fail("WITNESS_V2_RESULT_AUTHORIZATION_INVALID");
  }

  // A valid certificate is not enough: independently reload the durable signer
  // checkpoint and require the exact RESULT transition to be committed there
  // before releasing signature bytes. This prevents a substitute/misconfigured
  // result gate from returning valid receipts without persisting finality.
  let durable;
  try {
    durable = clonePlainData(await loadOperationCheckpoint(operation.operationId), {
      code: "WITNESS_V2_RESULT_CHECKPOINT_INVALID",
    });
  } catch {
    fail("WITNESS_V2_RESULT_CHECKPOINT_NOT_DURABLE");
  }
  if (!durable || durable.phase !== "RESULT_QUORUM_COMMITTED" ||
      !operationMatches(durable.operation, operation) ||
      durable.authoritySetVersion !== authoritySet.version ||
      durable.messageDigest !== operation.messageDigest ||
      durable.signature !== signature ||
      durable.signatureDigest !== expectedResult.resultDigest ||
      durable.resultDigest !== expectedResult.resultDigest ||
      !Array.isArray(durable.resultReceipts) ||
      !Array.isArray(durable.resultAuthorityIds)) {
    fail("WITNESS_V2_RESULT_CHECKPOINT_NOT_DURABLE");
  }
  const durableIntent = verifyIntentCheckpoint(operation, {
    ...durable,
    phase: "INTENT_QUORUM_COMMITTED",
  }, authoritySet);
  const durableExpected = deriveWitnessResultReceiptExpectation({
    operation,
    intentExpectation: durableIntent.expected,
    signature,
  });
  const durableVerified = verifyWitnessReceiptQuorum({
    receipts: durable.resultReceipts,
    authoritySet,
    expected: durableExpected,
  });
  if (durableVerified.matchingReceipts !== verified.matchingReceipts ||
      durableVerified.authorityIds.join("|") !== durable.resultAuthorityIds.slice().sort().join("|") ||
      JSON.stringify(durable.resultReceipts) !== JSON.stringify(certificate.receipts)) {
    fail("WITNESS_V2_RESULT_CHECKPOINT_INVALID");
  }
  return Object.freeze({
    ...certificate,
    authorityIds: durableVerified.authorityIds,
    receipts: durable.resultReceipts,
  });
}

function operationMatches(left, right) {
  return left && right &&
    left.chainId === right.chainId &&
    left.validatorPublicKey === right.validatorPublicKey &&
    left.signerInstanceId === right.signerInstanceId &&
    left.operationId === right.operationId &&
    left.operationType === right.operationType &&
    left.consensusHeight === right.consensusHeight &&
    left.consensusRound === right.consensusRound &&
    left.requestDigest === right.requestDigest &&
    left.messageDigest === right.messageDigest &&
    left.fenceEpoch === right.fenceEpoch;
}

export function createWitnessV2KeyInvocation({
  authoritySet,
  keyProvider,
  resultAuthorization,
  loadOperationCheckpoint,
  persistOperationCheckpoint,
}) {
  let invokeKey;
  let getKeyStatus = null;
  try {
    invokeKey = readDataMethod(keyProvider, "invoke");
    try { getKeyStatus = readDataMethod(keyProvider, "getOperationStatus"); } catch {}
  } catch {
    throw new TypeError("four pinned authorities, an operation-bound key provider, result authorization and durable checkpoint callbacks are required");
  }
  if (!authoritySet || !Number.isSafeInteger(authoritySet.version) ||
      !Array.isArray(authoritySet.authorities) || authoritySet.authorities.length !== 4 ||
      typeof resultAuthorization?.authorizeResult !== "function" ||
      typeof loadOperationCheckpoint !== "function" ||
      typeof persistOperationCheckpoint !== "function") {
    throw new TypeError("four pinned authorities, an operation-bound key provider, result authorization and durable checkpoint callbacks are required");
  }
  const pinnedAuthoritySet = Object.freeze({
    version: authoritySet.version,
    communityAuthorityId: authoritySet.communityAuthorityId,
    authorities: Object.freeze(authoritySet.authorities.map((entry) =>
      Object.freeze({ ...entry }))),
  });

  return Object.freeze({
    async invoke(input) {
      const operation = snapshot(input?.operation, "WITNESS_V2_OPERATION_INVALID");
      validateOperation(operation);
      const message = input?.message;
      if (typeof message !== "string") fail("WITNESS_V2_MESSAGE_INVALID");
      const messageDigest = createHash("sha256").update(message, "utf8").digest("hex");
      if (messageDigest !== operation.messageDigest) fail("WITNESS_V2_MESSAGE_DIGEST_MISMATCH");

      const prior = await loadOperationCheckpoint(operation.operationId);
      if (prior && !operationMatches(prior.operation, operation)) {
        fail("WITNESS_V2_OPERATION_CHECKPOINT_CONFLICT");
      }
      if (["KEY_INVOCATION_COMPLETED", "RESULT_SUBMITTING", "RESULT_QUORUM_COMMITTED"].includes(prior?.phase)) {
        if (prior.messageDigest !== messageDigest ||
            typeof prior.signature !== "string" || !SIGNATURE.test(prior.signature) ||
            prior.signatureDigest !== createHash("sha256").update(Buffer.from(prior.signature, "hex")).digest("hex") ||
            (prior.resultDigest !== undefined && prior.resultDigest !== prior.signatureDigest) ||
            !(await verifyText(operation.validatorPublicKey, message, prior.signature))) {
          fail("WITNESS_V2_COMPLETED_KEY_RESULT_INVALID");
        }
        await authorizeAndValidateResult(
          resultAuthorization, loadOperationCheckpoint, operation, message, prior.signature, prior, pinnedAuthoritySet,
        );
        return Object.freeze({
          operationId: operation.operationId,
          signature: prior.signature,
          signatureDigest: prior.signatureDigest,
        });
      }
      const providerRequest = Object.freeze({
        operation,
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        fenceEpoch: operation.fenceEpoch,
        messageDigest,
        message,
      });
      const recoveringUnknown = prior?.phase === "KEY_INVOCATION_SUBMITTING" ||
        prior?.phase === "KEY_INVOCATION_OUTCOME_UNKNOWN";
      let recoveredSignature = null;
      if (recoveringUnknown) {
        // A timeout is not proof that the key provider did nothing. Resolve the
        // exact same operation through the provider's authoritative status API.
        // If status is NOT_FOUND, retry only the identical operation ID/digest;
        // the provider contract must atomically make signOnce idempotent.
        if (getKeyStatus === null) {
          fail("WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN");
        }
        let status;
        try {
          status = clonePlainData(await getKeyStatus.call(keyProvider, providerRequest), {
            code: "WITNESS_V2_KEY_PROVIDER_STATUS_INVALID",
          });
        } catch {
          fail("WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN");
        }
        const expectedStatusKeys = status?.status === "SIGNED"
          ? "chainId|fenceEpoch|messageDigest|operationId|signature|signerInstanceId|status|validatorPublicKey"
          : "chainId|fenceEpoch|messageDigest|operationId|signerInstanceId|status|validatorPublicKey";
        if (!status || typeof status !== "object" || Array.isArray(status) ||
            Object.keys(status).sort().join("|") !== expectedStatusKeys ||
            status.chainId !== operation.chainId ||
            status.validatorPublicKey !== operation.validatorPublicKey ||
            status.signerInstanceId !== operation.signerInstanceId ||
            status.operationId !== operation.operationId ||
            status.fenceEpoch !== operation.fenceEpoch ||
            status.messageDigest !== messageDigest ||
            !["NOT_FOUND", "PENDING", "SIGNED"].includes(status.status)) {
          fail("WITNESS_V2_KEY_PROVIDER_STATUS_INVALID");
        }
        if (status.status === "PENDING") {
          fail("WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN");
        }
        if (status.status === "SIGNED") {
          if (typeof status.signature !== "string" || !SIGNATURE.test(status.signature) ||
              !(await verifyText(operation.validatorPublicKey, message, status.signature))) {
            fail("WITNESS_V2_KEY_PROVIDER_SIGNATURE_INVALID");
          }
          recoveredSignature = status.signature;
        }
      }
      if (prior?.phase === "KEY_INVOCATION_FAILED") {
        fail("WITNESS_V2_KEY_INVOCATION_FAILED");
      }

      const intent = verifyIntentCheckpoint(operation, prior, pinnedAuthoritySet);
      const expectedCheckpointPhase = recoveringUnknown ? prior.phase : "INTENT_QUORUM_COMMITTED";
      const savedIntent = await persistOperationCheckpoint(Object.freeze({
        expected: expectedCheckpointPhase,
        next: Object.freeze({
          ...prior,
          phase: "KEY_INVOCATION_SUBMITTING",
          operation,
          authoritySetVersion: pinnedAuthoritySet.version,
          authorityIds: intent.authorityIds,
          receipts: intent.receipts,
          messageDigest,
        }),
      }));
      if (savedIntent !== true) fail("WITNESS_V2_KEY_CHECKPOINT_NOT_DURABLE");

      let signature = recoveredSignature;
      if (signature === null) {
        try {
          // For an UNKNOWN operation, this is an exact idempotent retry only
          // after authoritative NOT_FOUND. Never mint a replacement operation.
          signature = await invokeKey.call(keyProvider, providerRequest);
        } catch {
          // The outcome remains ambiguous. Persist UNKNOWN best-effort and
          // require status reconciliation on the next attempt.
          try {
            await persistOperationCheckpoint(Object.freeze({
              expected: "KEY_INVOCATION_SUBMITTING",
              next: Object.freeze({
                ...prior,
                phase: "KEY_INVOCATION_OUTCOME_UNKNOWN",
                operation,
                authoritySetVersion: pinnedAuthoritySet.version,
                authorityIds: intent.authorityIds,
                receipts: intent.receipts,
                messageDigest,
              }),
            }));
          } catch {}
          fail("WITNESS_V2_KEY_INVOCATION_OUTCOME_UNKNOWN");
        }
      }

      if (typeof signature !== "string" || !SIGNATURE.test(signature) ||
          !(await verifyText(operation.validatorPublicKey, message, signature))) {
        try {
          await persistOperationCheckpoint(Object.freeze({
            expected: "KEY_INVOCATION_SUBMITTING",
            next: Object.freeze({
              ...prior,
              phase: "KEY_INVOCATION_FAILED",
              operation,
              authoritySetVersion: pinnedAuthoritySet.version,
              authorityIds: intent.authorityIds,
              receipts: intent.receipts,
              messageDigest,
              failureCode: "SIGNER_KEY_PROVIDER_SIGNATURE_INVALID",
            }),
          }));
        } catch {}
        fail("WITNESS_V2_KEY_PROVIDER_SIGNATURE_INVALID");
      }

      const signatureDigest = createHash("sha256")
        .update(Buffer.from(signature, "hex"))
        .digest("hex");
      const savedResult = await persistOperationCheckpoint(Object.freeze({
        expected: "KEY_INVOCATION_SUBMITTING",
        next: Object.freeze({
          ...prior,
          phase: "KEY_INVOCATION_COMPLETED",
          operation,
          authoritySetVersion: pinnedAuthoritySet.version,
          authorityIds: intent.authorityIds,
          receipts: intent.receipts,
          messageDigest,
          signature,
          signatureDigest,
        }),
      }));
      if (savedResult !== true) fail("WITNESS_V2_KEY_RESULT_CHECKPOINT_NOT_DURABLE");

      // A known key result is never released to consensus until the independent
      // RESULT quorum is durably committed. A retry resumes RESULT, not key use.
      await authorizeAndValidateResult(
        resultAuthorization, loadOperationCheckpoint, operation, message, signature, prior, pinnedAuthoritySet,
      );
      return Object.freeze({
        operationId: operation.operationId,
        signature,
        signatureDigest,
      });
    },
  });
}
