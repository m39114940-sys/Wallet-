import test from "node:test";
import assert from "node:assert/strict";
import { computeWitnessAuthorityTransitionDigest } from "../node/witness-authority-transition.js";

const base = {
  chainId: "snn-testnet",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-01",
  operationId: "b".repeat(64),
  requestDigest: "c".repeat(64),
  consensusOperationType: "prevote",
  consensusHeight: 12,
  consensusRound: 0,
  fenceEpoch: 3,
  phase: "INTENT_COMMITTED",
  previousGeneration: 7,
  previousJournalDigest: "e".repeat(64),
  resultDigest: null,
};

test("matches the published deterministic intent-transition vector", () => {
  assert.deepEqual(computeWitnessAuthorityTransitionDigest(base), {
    resultingGeneration: 8,
    resultingJournalDigest: "6e01b60f43c4c82e19fb331f9fac49c881bd3639192983bb6100b300bcb5f854",
  });
});

test("result transition binds the exact signature digest and follows intent generation", () => {
  const intent = computeWitnessAuthorityTransitionDigest(base);
  const result = computeWitnessAuthorityTransitionDigest({
    ...base,
    phase: "RESULT_COMMITTED",
    previousGeneration: intent.resultingGeneration,
    previousJournalDigest: intent.resultingJournalDigest,
    resultDigest: "f".repeat(64),
  });
  assert.equal(result.resultingGeneration, intent.resultingGeneration + 1);
  assert.notEqual(result.resultingJournalDigest, intent.resultingJournalDigest);
  assert.notEqual(result.resultingJournalDigest,
    computeWitnessAuthorityTransitionDigest({
      ...base,
      phase: "RESULT_COMMITTED",
      previousGeneration: intent.resultingGeneration,
      previousJournalDigest: intent.resultingJournalDigest,
      resultDigest: "9".repeat(64),
    }).resultingJournalDigest);
});

test("every operation identity and predecessor field is digest-bound", () => {
  for (const [key, value] of [
    ["chainId", "snn-mainnet"],
    ["validatorPublicKey", "9".repeat(64)],
    ["signerInstanceId", "signer-02"],
    ["operationId", "8".repeat(64)],
    ["requestDigest", "7".repeat(64)],
    ["consensusOperationType", "precommit"],
    ["consensusHeight", 13],
    ["consensusRound", 1],
    ["fenceEpoch", 4],
    ["previousGeneration", 8],
    ["previousJournalDigest", "6".repeat(64)],
  ]) {
    assert.notEqual(
      computeWitnessAuthorityTransitionDigest({ ...base, [key]: value }).resultingJournalDigest,
      computeWitnessAuthorityTransitionDigest(base).resultingJournalDigest,
      key,
    );
  }
});

test("rejects malformed or incomplete transition identities", () => {
  assert.throws(() => computeWitnessAuthorityTransitionDigest({ ...base, extra: true }),
    (error) => error.code === "WITNESS_TRANSITION_FIELDS_INVALID");
  assert.throws(() => computeWitnessAuthorityTransitionDigest({ ...base, resultDigest: "f".repeat(64) }),
    (error) => error.code === "WITNESS_TRANSITION_INPUT_INVALID");
  assert.throws(() => computeWitnessAuthorityTransitionDigest({
    ...base, phase: "RESULT_COMMITTED",
  }), (error) => error.code === "WITNESS_TRANSITION_INPUT_INVALID");
  assert.throws(() => computeWitnessAuthorityTransitionDigest({
    ...base, previousGeneration: Number.MAX_SAFE_INTEGER,
  }), (error) => error.code === "WITNESS_TRANSITION_GENERATION_EXHAUSTED");
});
