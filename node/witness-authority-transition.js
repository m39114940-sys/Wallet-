import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DOMAIN = "SNN-WITNESS-AUTHORITY-TRANSITION-v1";

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function validate(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.getPrototypeOf(input) !== Object.prototype) {
    fail("WITNESS_TRANSITION_INPUT_INVALID");
  }
  const required = [
    "chainId", "validatorPublicKey", "signerInstanceId", "operationId",
    "requestDigest", "consensusOperationType", "consensusHeight",
    "consensusRound", "fenceEpoch", "phase", "previousGeneration",
    "previousJournalDigest", "resultDigest",
  ];
  if (Object.keys(input).length !== required.length ||
      required.some((key) => !Object.hasOwn(input, key))) {
    fail("WITNESS_TRANSITION_FIELDS_INVALID");
  }
  if (!ID.test(input.chainId ?? "") ||
      !HASH.test(input.validatorPublicKey ?? "") ||
      !ID.test(input.signerInstanceId ?? "") ||
      !HASH.test(input.operationId ?? "") ||
      !HASH.test(input.requestDigest ?? "") ||
      !["proposal", "prevote", "precommit"].includes(input.consensusOperationType) ||
      !Number.isSafeInteger(input.consensusHeight) || input.consensusHeight < 1 ||
      !Number.isSafeInteger(input.consensusRound) || input.consensusRound < 0 ||
      !Number.isSafeInteger(input.fenceEpoch) || input.fenceEpoch < 1 ||
      !["INTENT_COMMITTED", "RESULT_COMMITTED"].includes(input.phase) ||
      !Number.isSafeInteger(input.previousGeneration) || input.previousGeneration < 0 ||
      !HASH.test(input.previousJournalDigest ?? "") ||
      !(input.resultDigest === null || HASH.test(input.resultDigest)) ||
      (input.phase === "INTENT_COMMITTED" && input.resultDigest !== null) ||
      (input.phase === "RESULT_COMMITTED" && !HASH.test(input.resultDigest ?? ""))) {
    fail("WITNESS_TRANSITION_INPUT_INVALID");
  }
  if (input.previousGeneration >= Number.MAX_SAFE_INTEGER) {
    fail("WITNESS_TRANSITION_GENERATION_EXHAUSTED");
  }
}

export function computeWitnessAuthorityTransitionDigest(input) {
  validate(input);
  const resultingGeneration = input.previousGeneration + 1;
  const canonical = JSON.stringify([
    DOMAIN,
    input.chainId,
    input.validatorPublicKey,
    input.signerInstanceId,
    input.operationId,
    input.requestDigest,
    input.consensusOperationType,
    input.consensusHeight,
    input.consensusRound,
    input.fenceEpoch,
    input.phase,
    input.previousGeneration,
    input.previousJournalDigest,
    input.resultDigest,
  ]);
  return Object.freeze({
    resultingGeneration,
    resultingJournalDigest: createHash("sha256").update(canonical, "utf8").digest("hex"),
  });
}
