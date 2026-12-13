import { createHash } from "node:crypto";
import { computeWitnessAuthorityTransitionDigest } from "./witness-authority-transition.js";
import { assertVerifiedWitnessPreflightQuorum } from "./witness-authority-preflight.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validateOperation(operation) {
  const operationKeys = [
    "chainId", "validatorPublicKey", "signerInstanceId", "operationId",
    "requestDigest", "operationType", "consensusHeight", "consensusRound",
    "messageDigest", "fenceEpoch",
  ].sort().join("|");
  if (!operation || typeof operation !== "object" || Array.isArray(operation) ||
      Object.keys(operation).sort().join("|") !== operationKeys) {
    fail("WITNESS_TRANSITION_OPERATION_INVALID");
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
    fail("WITNESS_TRANSITION_OPERATION_INVALID");
  }
  const expectedRequestDigest = createHash("sha256").update(JSON.stringify([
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
  if (operation.requestDigest !== expectedRequestDigest) {
    fail("WITNESS_TRANSITION_REQUEST_DIGEST_INVALID");
  }
}

function validatePreflight(operation, preflight) {
  assertVerifiedWitnessPreflightQuorum(preflight);
  if (!preflight || typeof preflight !== "object" || Array.isArray(preflight) ||
      !Number.isSafeInteger(preflight.authoritySetVersion) || preflight.authoritySetVersion < 1 ||
      preflight.threshold !== 3 || !Number.isSafeInteger(preflight.matchingStatements) ||
      preflight.matchingStatements < 3 || preflight.matchingStatements > 4 ||
      !Array.isArray(preflight.authorityIds) || preflight.authorityIds.length !== preflight.matchingStatements ||
      new Set(preflight.authorityIds).size !== preflight.authorityIds.length ||
      preflight.authorityIds.some((id) => !ID.test(id ?? "")) ||
      !HASH.test(preflight.journalDigest ?? "") ||
      !Number.isSafeInteger(preflight.generation) || preflight.generation < 0 ||
      preflight.fenceEpoch !== operation.fenceEpoch ||
      preflight.signerStatus !== "ACTIVE" || preflight.operationPhase !== "RESERVED" ||
      !Array.isArray(preflight.statements) || preflight.statements.length !== preflight.matchingStatements) {
    fail("WITNESS_TRANSITION_PREFLIGHT_INVALID");
  }
  const statementIds = new Set();
  for (const statement of preflight.statements) {
    const p = statement?.payload;
    if (!p || p.authoritySetVersion !== preflight.authoritySetVersion ||
        p.chainId !== operation.chainId ||
        p.validatorPublicKey !== operation.validatorPublicKey ||
        p.signerInstanceId !== operation.signerInstanceId ||
        p.operationId !== operation.operationId ||
        p.requestDigest !== operation.requestDigest ||
        p.consensusHeight !== operation.consensusHeight ||
        p.consensusRound !== operation.consensusRound ||
        p.consensusOperationType !== operation.operationType ||
        p.generation !== preflight.generation ||
        p.journalDigest !== preflight.journalDigest ||
        p.fenceEpoch !== preflight.fenceEpoch ||
        p.signerStatus !== "ACTIVE" || p.operationPhase !== "RESERVED" ||
        p.resultDigest !== null || !preflight.authorityIds.includes(p.authorityId)) {
      fail("WITNESS_TRANSITION_PREFLIGHT_BINDING_INVALID");
    }
    if (statementIds.has(p.authorityId)) fail("WITNESS_TRANSITION_PREFLIGHT_BINDING_INVALID");
    statementIds.add(p.authorityId);
  }
  if (statementIds.size !== preflight.authorityIds.length ||
      [...statementIds].some((id) => !preflight.authorityIds.includes(id))) {
    fail("WITNESS_TRANSITION_PREFLIGHT_BINDING_INVALID");
  }
}

function transitionInput(operation, phase, previousGeneration, previousJournalDigest, resultDigest) {
  return {
    chainId: operation.chainId,
    validatorPublicKey: operation.validatorPublicKey,
    signerInstanceId: operation.signerInstanceId,
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    consensusOperationType: operation.operationType,
    consensusHeight: operation.consensusHeight,
    consensusRound: operation.consensusRound,
    fenceEpoch: operation.fenceEpoch,
    phase,
    previousGeneration,
    previousJournalDigest,
    resultDigest,
  };
}

function baseReceipt(operation, authoritySetVersion, previousGeneration, previousJournalDigest, resultDigest, digest) {
  return Object.freeze({
    protocol: "SNN-WITNESS-RECEIPT-v1",
    authoritySetVersion,
    chainId: operation.chainId,
    validatorPublicKey: operation.validatorPublicKey,
    signerInstanceId: operation.signerInstanceId,
    operationId: operation.operationId,
    requestDigest: operation.requestDigest,
    previousGeneration,
    resultingGeneration: digest.resultingGeneration,
    previousJournalDigest,
    resultingJournalDigest: digest.resultingJournalDigest,
    resultDigest,
    fenceEpoch: operation.fenceEpoch,
    terminalStatus: "COMMITTED",
  });
}

export function deriveWitnessIntentReceiptExpectation({ operation, preflight }) {
  validateOperation(operation);
  validatePreflight(operation, preflight);
  const transition = computeWitnessAuthorityTransitionDigest(transitionInput(
    operation, "INTENT_COMMITTED", preflight.generation, preflight.journalDigest, null,
  ));
  return Object.freeze({
    ...baseReceipt(operation, preflight.authoritySetVersion, preflight.generation,
      preflight.journalDigest, null, transition),
    operationType: "INTENT",
    resultCode: "INTENT_COMMITTED",
  });
}

export function deriveWitnessResultReceiptExpectation({ operation, intentExpectation, signature }) {
  validateOperation(operation);
  if (!intentExpectation || intentExpectation.operationType !== "INTENT" ||
      intentExpectation.terminalStatus !== "COMMITTED" ||
      intentExpectation.operationId !== operation.operationId ||
      intentExpectation.requestDigest !== operation.requestDigest ||
      intentExpectation.chainId !== operation.chainId ||
      intentExpectation.validatorPublicKey !== operation.validatorPublicKey ||
      intentExpectation.signerInstanceId !== operation.signerInstanceId ||
      intentExpectation.fenceEpoch !== operation.fenceEpoch ||
      !Number.isSafeInteger(intentExpectation.resultingGeneration) ||
      !HASH.test(intentExpectation.resultingJournalDigest ?? "") ||
      !HASH.test(intentExpectation.previousJournalDigest ?? "") ||
      !Number.isSafeInteger(intentExpectation.authoritySetVersion) ||
      intentExpectation.authoritySetVersion < 1 ||
      typeof signature !== "string" || !/^[0-9a-f]{128}$/.test(signature)) {
    fail("WITNESS_TRANSITION_INTENT_EXPECTATION_INVALID");
  }
  const resultDigest = createHash("sha256").update(Buffer.from(signature, "hex")).digest("hex");
  const transition = computeWitnessAuthorityTransitionDigest(transitionInput(
    operation, "RESULT_COMMITTED", intentExpectation.resultingGeneration,
    intentExpectation.resultingJournalDigest, resultDigest,
  ));
  return Object.freeze({
    ...baseReceipt(operation, intentExpectation.authoritySetVersion,
      intentExpectation.resultingGeneration, intentExpectation.resultingJournalDigest,
      resultDigest, transition),
    operationType: "SIGNATURE_RESULT",
    resultCode: "SIGNATURE_COMMITTED",
  });
}

