// Fail-closed post-signature Witness v2 result authorization.
// This verifies and durably checkpoints a signature-result quorum. It does not
// invoke a private key and is not a substitute for provider-side idempotency.
import {
  deriveWitnessResultReceiptExpectation,
} from "./witness-authority-transition-expectation.js";
import { verifyWitnessReceiptQuorum } from "./witness-authority-receipts.js";
import { verifyText, sha256Hex } from "../chain/crypto.js";
import { clonePlainData, readOwnDataProperties, readOwnDataProperty, readDataMethod } from "./witness-safe-record.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;

// Only this module can mint the capability accepted by the coordinator.
const VERIFIED_RESULT_AUTHORIZATIONS = new WeakSet();

export function assertVerifiedWitnessV2ResultAuthorization(input) {
  const request = readOwnDataProperties(
    input,
    ["authorization", "operation", "signatureDigest", "expectedReceipt", "authoritySetVersion"],
    [],
    "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED",
  );
  const authorization = request.authorization;
  const operationId = readOwnDataProperty(request.operation, "operationId", "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED");
  const requestDigest = readOwnDataProperty(request.operation, "requestDigest", "WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED");
  if (!authorization || typeof authorization !== "object" ||
      !VERIFIED_RESULT_AUTHORIZATIONS.has(authorization) ||
      authorization.operationId !== operationId ||
      authorization.requestDigest !== requestDigest ||
      authorization.signatureDigest !== request.signatureDigest ||
      authorization.authoritySetVersion !== request.authoritySetVersion ||
      authorization.expectedReceipt !== request.expectedReceipt) {
    fail("WITNESS_V2_RESULT_AUTHORIZATION_REQUIRED");
  }
}


function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function snapshot(value, code) {
  try {
    const copy = clonePlainData(value, { code });
    if (!copy || typeof copy !== "object" || Array.isArray(copy) ||
        (Object.getPrototypeOf(copy) !== Object.prototype && Object.getPrototypeOf(copy) !== null)) fail(code);
    return copy;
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
}

function intentExpectation(operation, receipts, authoritySet) {
  if (!Array.isArray(receipts) || receipts.length < 3 || receipts.length > 4) {
    fail("WITNESS_V2_INTENT_CERTIFICATE_INVALID");
  }
  const payload = receipts[0]?.payload;
  if (!payload || payload.operationType !== "INTENT" ||
      payload.resultCode !== "INTENT_COMMITTED" ||
      payload.terminalStatus !== "COMMITTED" || payload.resultDigest !== null ||
      payload.authoritySetVersion !== authoritySet.version ||
      payload.chainId !== operation.chainId ||
      payload.validatorPublicKey !== operation.validatorPublicKey ||
      payload.signerInstanceId !== operation.signerInstanceId ||
      payload.operationId !== operation.operationId ||
      payload.requestDigest !== operation.requestDigest ||
      payload.fenceEpoch !== operation.fenceEpoch ||
      !Number.isSafeInteger(payload.previousGeneration) ||
      !Number.isSafeInteger(payload.resultingGeneration) ||
      payload.resultingGeneration !== payload.previousGeneration + 1 ||
      !HASH.test(payload.previousJournalDigest ?? "") ||
      !HASH.test(payload.resultingJournalDigest ?? "")) {
    fail("WITNESS_V2_INTENT_CERTIFICATE_INVALID");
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
    previousGeneration: payload.previousGeneration,
    resultingGeneration: payload.resultingGeneration,
    previousJournalDigest: payload.previousJournalDigest,
    resultingJournalDigest: payload.resultingJournalDigest,
    resultDigest: null,
    fenceEpoch: operation.fenceEpoch,
    terminalStatus: "COMMITTED",
    resultCode: "INTENT_COMMITTED",
  };
  const verified = verifyWitnessReceiptQuorum({ receipts, authoritySet, expected });
  return {
    expected,
    intentExpectation: Object.freeze({
      ...expected,
      authoritySetVersion: authoritySet.version,
      resultingGeneration: payload.resultingGeneration,
      resultingJournalDigest: payload.resultingJournalDigest,
      previousJournalDigest: payload.previousJournalDigest,
    }),
    authorityIds: verified.authorityIds,
  };
}

function validateCertificate(certificate, authoritySet, operation, expected) {
  if (!certificate || certificate.threshold !== 3 ||
      !Number.isSafeInteger(certificate.matchingReceipts) ||
      certificate.matchingReceipts < 3 || certificate.matchingReceipts > 4 ||
      certificate.authoritySetVersion !== authoritySet.version ||
      certificate.operationId !== operation.operationId ||
      certificate.operationType !== "SIGNATURE_RESULT" ||
      !Array.isArray(certificate.authorityIds) ||
      certificate.authorityIds.length !== certificate.matchingReceipts ||
      new Set(certificate.authorityIds).size !== certificate.authorityIds.length ||
      !Array.isArray(certificate.receipts) ||
      certificate.receipts.length !== certificate.matchingReceipts) {
    fail("WITNESS_V2_RESULT_CERTIFICATE_INVALID");
  }
  const verified = verifyWitnessReceiptQuorum({
    receipts: certificate.receipts,
    authoritySet,
    expected,
  });
  if (verified.matchingReceipts !== certificate.matchingReceipts ||
      verified.authorityIds.join("|") !== certificate.authorityIds.slice().sort().join("|")) {
    fail("WITNESS_V2_RESULT_CERTIFICATE_INVALID");
  }
  return verified;
}

export function createWitnessV2ResultAuthorization({
  authoritySet,
  quorumCoordinator,
  loadOperationCheckpoint,
  persistOperationCheckpoint,
}) {
  const pinnedAuthoritySet = snapshot(authoritySet, "WITNESS_AUTHORITY_SET_INVALID");
  let commitResultCall;
  try {
    commitResultCall = readDataMethod(quorumCoordinator, "commitResult");
  } catch {
    throw new TypeError("four pinned authorities, result coordinator and durable checkpoint callbacks are required");
  }
  if (!Number.isSafeInteger(pinnedAuthoritySet.version) ||
      !Array.isArray(pinnedAuthoritySet.authorities) || pinnedAuthoritySet.authorities.length !== 4 ||
      typeof loadOperationCheckpoint !== "function" ||
      typeof persistOperationCheckpoint !== "function") {
    throw new TypeError("four pinned authorities, result coordinator and durable checkpoint callbacks are required");
  }
  const authorityIds = pinnedAuthoritySet.authorities.map((entry) => entry.authorityId);
  if (authorityIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(authorityIds).size !== 4) {
    throw new TypeError("authority set must contain four unique authority IDs");
  }

  return Object.freeze({
    async authorizeResult(input) {
      const request = readOwnDataProperties(
        input, ["operation", "signature", "message"], [], "WITNESS_V2_RESULT_REQUEST_INVALID",
      );
      const operation = snapshot(request.operation, "WITNESS_V2_OPERATION_INVALID");
      validateOperation(operation);
      const signature = request.signature;
      const message = request.message;
      if (typeof signature !== "string" || !SIGNATURE.test(signature) ||
          typeof message !== "string") {
        fail("WITNESS_V2_SIGNATURE_INVALID");
      }
      if (sha256Hex(message) !== operation.messageDigest) {
        fail("WITNESS_V2_MESSAGE_DIGEST_MISMATCH");
      }
      if (!(await verifyText(operation.validatorPublicKey, message, signature))) {
        fail("WITNESS_V2_VALIDATOR_SIGNATURE_INVALID");
      }
      const loadedPrior = await loadOperationCheckpoint(operation.operationId);
      const prior = loadedPrior === null || loadedPrior === undefined
        ? loadedPrior
        : snapshot(loadedPrior, "WITNESS_V2_INTENT_CHECKPOINT_INVALID");
      if (!prior || prior.operation?.operationId !== operation.operationId ||
          prior.operation?.requestDigest !== operation.requestDigest ||
          prior.authoritySetVersion !== pinnedAuthoritySet.version ||
          !["INTENT_QUORUM_COMMITTED", "KEY_INVOCATION_COMPLETED", "RESULT_SUBMITTING", "RESULT_QUORUM_COMMITTED"].includes(prior.phase)) {
        fail("WITNESS_V2_INTENT_CHECKPOINT_REQUIRED");
      }
      const intent = intentExpectation(operation, prior.receipts ?? prior.intentReceipts, pinnedAuthoritySet);
      if (!Array.isArray(prior.authorityIds) ||
          intent.authorityIds.join("|") !== prior.authorityIds.slice().sort().join("|")) {
        fail("WITNESS_V2_INTENT_CHECKPOINT_INVALID");
      }
      const expectedReceipt = deriveWitnessResultReceiptExpectation({
        operation,
        intentExpectation: intent.intentExpectation,
        signature,
      });
      const resultDigest = expectedReceipt.resultDigest;

      if (prior.phase === "RESULT_QUORUM_COMMITTED") {
        if (prior.resultDigest !== resultDigest || prior.signatureDigest !== resultDigest ||
            prior.signature !== signature) fail("WITNESS_V2_RESULT_SIGNATURE_CONFLICT");
        const certificate = {
          authoritySetVersion: pinnedAuthoritySet.version,
          authorityIds: prior.resultAuthorityIds,
          matchingReceipts: prior.resultReceipts?.length,
          threshold: 3,
          operationId: operation.operationId,
          operationType: "SIGNATURE_RESULT",
          receipts: prior.resultReceipts,
        };
        validateCertificate(certificate, pinnedAuthoritySet, operation, expectedReceipt);
        return Object.freeze(certificate);
      }
      if (prior.phase === "KEY_INVOCATION_COMPLETED" && prior.signatureDigest !== resultDigest) {
        fail("WITNESS_V2_RESULT_SIGNATURE_CONFLICT");
      }
      if (prior.phase === "RESULT_SUBMITTING" &&
          (prior.resultDigest !== resultDigest || prior.signatureDigest !== resultDigest ||
           prior.signature !== signature)) {
        fail("WITNESS_V2_RESULT_SIGNATURE_CONFLICT");
      }
      if (prior.phase !== "RESULT_SUBMITTING") {
        const saved = await persistOperationCheckpoint(Object.freeze({
          expected: prior.phase,
          next: Object.freeze({
            ...prior,
            phase: "RESULT_SUBMITTING",
            resultDigest,
            signature,
            signatureDigest: resultDigest,
            messageDigest: operation.messageDigest,
          }),
        }));
        if (saved !== true) fail("WITNESS_V2_RESULT_CHECKPOINT_NOT_DURABLE");
      }

      // Retries after an unknown outcome must reuse the same operation ID and
      // exact signature bytes. A changed signature is rejected above.
      const authorization = Object.freeze({
        operationId: operation.operationId,
        requestDigest: operation.requestDigest,
        signatureDigest: resultDigest,
        authoritySetVersion: pinnedAuthoritySet.version,
        expectedReceipt,
      });
      VERIFIED_RESULT_AUTHORIZATIONS.add(authorization);
      const certificate = snapshot(await commitResultCall({
        operation,
        signature,
        expectedReceipt,
        authorization,
      }), "WITNESS_V2_RESULT_CERTIFICATE_INVALID");
      validateCertificate(certificate, pinnedAuthoritySet, operation, expectedReceipt);
      // The coordinator may share this checkpoint store and have already committed
      // RESULT_QUORUM_COMMITTED. Re-read before writing to avoid a false CAS failure.
      const loadedCurrent = await loadOperationCheckpoint(operation.operationId);
      const current = loadedCurrent === null || loadedCurrent === undefined
        ? loadedCurrent
        : snapshot(loadedCurrent, "WITNESS_V2_RESULT_CHECKPOINT_INVALID");
      if (current?.phase === "RESULT_QUORUM_COMMITTED") {
        if (current.resultDigest !== resultDigest ||
            current.signatureDigest !== resultDigest ||
            current.signature !== signature ||
            current.operation?.operationId !== operation.operationId ||
            current.operation?.requestDigest !== operation.requestDigest) {
          fail("WITNESS_V2_RESULT_CHECKPOINT_CONFLICT");
        }
        const persistedCertificate = {
          authoritySetVersion: pinnedAuthoritySet.version,
          authorityIds: current.resultAuthorityIds,
          matchingReceipts: current.resultReceipts?.length,
          threshold: 3,
          operationId: operation.operationId,
          operationType: "SIGNATURE_RESULT",
          receipts: current.resultReceipts,
        };
        validateCertificate(persistedCertificate, pinnedAuthoritySet, operation, expectedReceipt);
        return Object.freeze(persistedCertificate);
      }
      if (current?.phase !== "RESULT_SUBMITTING") {
        fail("WITNESS_V2_RESULT_CHECKPOINT_CONFLICT");
      }
      const saved = await persistOperationCheckpoint(Object.freeze({
        expected: "RESULT_SUBMITTING",
        next: Object.freeze({
          ...current,
          phase: "RESULT_QUORUM_COMMITTED",
          resultDigest,
          resultAuthorityIds: certificate.authorityIds,
          resultReceipts: certificate.receipts,
        }),
      }));
      if (saved !== true) fail("WITNESS_V2_RESULT_CHECKPOINT_NOT_DURABLE");
      return certificate;
    },
  });
}
