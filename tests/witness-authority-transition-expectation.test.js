import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveWitnessIntentReceiptExpectation,
  deriveWitnessResultReceiptExpectation,
} from "../node/witness-authority-transition-expectation.js";

const operation = {
  chainId: "snn-testnet",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-01",
  operationId: "b".repeat(64),
  requestDigest: "a5b53de170d5f7f1563043938de21f00f2ca177d3204fa774d79322e515dc15e",
  operationType: "prevote",
  consensusHeight: 12,
  consensusRound: 0,
  messageDigest: "d".repeat(64),
  fenceEpoch: 3,
};
const preflight = {
  authoritySetVersion: 2,
  generation: 7,
  journalDigest: "e".repeat(64),
  fenceEpoch: 3,
  signerStatus: "ACTIVE",
  operationPhase: "RESERVED",
  threshold: 3,
  matchingStatements: 3,
  authorityIds: ["authority-a", "authority-b", "authority-c"],
  statements: ["authority-a", "authority-b", "authority-c"].map((authorityId) => ({
    payload: {
      authoritySetVersion: 2,
      authorityId,
      chainId: operation.chainId,
      validatorPublicKey: operation.validatorPublicKey,
      signerInstanceId: operation.signerInstanceId,
      operationId: operation.operationId,
      requestDigest: operation.requestDigest,
      consensusHeight: operation.consensusHeight,
      consensusRound: operation.consensusRound,
      consensusOperationType: operation.operationType,
      generation: 7,
      journalDigest: "e".repeat(64),
      fenceEpoch: 3,
      signerStatus: "ACTIVE",
      operationPhase: "RESERVED",
      resultDigest: null,
    },
  })),
};

test("derives intent expectation from authenticated common preflight state", () => {
  const expected = deriveWitnessIntentReceiptExpectation({ operation, preflight });
  assert.equal(expected.operationType, "INTENT");
  assert.equal(expected.previousGeneration, 7);
  assert.equal(expected.resultingGeneration, 8);
  assert.equal(expected.previousJournalDigest, "e".repeat(64));
  assert.equal(expected.resultingJournalDigest,
    "6e01b60f43c4c82e19fb331f9fac49c881bd3639192983bb6100b300bcb5f854");
  assert.equal(expected.resultDigest, null);
  assert.equal(expected.terminalStatus, "COMMITTED");
});

test("derives result expectation from exact intent checkpoint and signature bytes", () => {
  const intentExpectation = deriveWitnessIntentReceiptExpectation({ operation, preflight });
  const expected = deriveWitnessResultReceiptExpectation({
    operation, intentExpectation, signature: "f".repeat(128),
  });
  assert.equal(expected.operationType, "SIGNATURE_RESULT");
  assert.equal(expected.previousGeneration, 8);
  assert.equal(expected.resultingGeneration, 9);
  assert.equal(expected.previousJournalDigest, intentExpectation.resultingJournalDigest);
  assert.equal(expected.resultDigest.length, 64);
  assert.equal(expected.terminalStatus, "COMMITTED");
});

test("rejects uncommitted, stale, or mismatched preflight evidence", () => {
  assert.throws(() => deriveWitnessIntentReceiptExpectation({
    operation, preflight: { ...preflight, operationPhase: "ABSENT" },
  }), (error) => error.code === "WITNESS_TRANSITION_PREFLIGHT_INVALID");
  const changed = {
    ...preflight,
    statements: preflight.statements.map((s, i) => ({
      payload: { ...s.payload, ...(i === 0 ? { journalDigest: "9".repeat(64) } : {}) },
    })),
  };
  assert.throws(() => deriveWitnessIntentReceiptExpectation({ operation, preflight: changed }),
    (error) => error.code === "WITNESS_TRANSITION_PREFLIGHT_BINDING_INVALID");
});

test("rejects result expectation when operation or signature differs", () => {
  const intentExpectation = deriveWitnessIntentReceiptExpectation({ operation, preflight });
  assert.throws(() => deriveWitnessResultReceiptExpectation({
    operation: { ...operation, operationId: "9".repeat(64) },
    intentExpectation,
    signature: "f".repeat(128),
  }), (error) => error.code === "WITNESS_TRANSITION_INTENT_EXPECTATION_INVALID");
  assert.throws(() => deriveWitnessResultReceiptExpectation({
    operation, intentExpectation, signature: "not-hex",
  }), (error) => error.code === "WITNESS_TRANSITION_INTENT_EXPECTATION_INVALID");
});
