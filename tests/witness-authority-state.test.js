import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { verifyWitnessAuthorityStateStatement } from "../node/witness-authority-state.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 3,
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const expected = {
  protocol: "SNN-WITNESS-AUTHORITY-STATE-v1",
  authoritySetVersion: authoritySet.version,
  challenge: "a".repeat(64),
  chainId: "snn-testnet",
  validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-01",
  consensusHeight: 9,
  consensusRound: 1,
  consensusOperationType: "prevote",
  operationId: "c".repeat(64),
  requestDigest: "d".repeat(64),
};
function makeStatement(index = 0, changes = {}) {
  const payload = {
    ...expected,
    authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId,
    generation: 11,
    journalDigest: "e".repeat(64),
    fenceEpoch: 4,
    signerStatus: "ACTIVE",
    operationPhase: "INTENT_COMMITTED",
    resultDigest: null,
    statementSequence: 8,
    auditCheckpoint: "audit-8",
    resultCode: "STATE_OK",
    ...changes,
  };
  const bytes = Buffer.concat([
    Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\\n"),
    canonicalizeWitnessReceiptPayload(payload),
  ]);
  return {
    payload,
    signature: sign(null, bytes, pairs[index].privateKey).toString("hex"),
  };
}

test("verifies a challenge-bound authority state statement", () => {
  const result = verifyWitnessAuthorityStateStatement({
    statement: makeStatement(), authoritySet, expected, highestAcceptedSequence: 7,
  });
  assert.equal(result.authorityId, "authority-1");
  assert.equal(result.generation, 11);
  assert.equal(result.statementSequence, 8);
  assert.equal(result.operationPhase, "INTENT_COMMITTED");
});

test("rejects replayed or non-increasing authority statement sequence", () => {
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: makeStatement(), authoritySet, expected, highestAcceptedSequence: 8,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_REPLAY");
});

test("rejects a state statement bound to a different challenge", () => {
  const statement = makeStatement(0, { challenge: "f".repeat(64) });
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement, authoritySet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_BINDING_MISMATCH");
});

test("rejects a statement whose chain identity differs from the request", () => {
  const statement = makeStatement(0, { chainId: "snn-mainnet" });
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement, authoritySet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_BINDING_MISMATCH");
});

test("rejects payload tampering after the authority signs its state", () => {
  const statement = makeStatement();
  statement.payload.generation += 1;
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement, authoritySet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID");
});

test("rejects a revoked authority key", () => {
  const revokedSet = structuredClone(authoritySet);
  revokedSet.authorities[0].revoked = true;
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: makeStatement(), authoritySet: revokedSet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_SET_INVALID");
});

test("rejects invalid operation phase and result digest combinations", () => {
  const statement = makeStatement(0, {
    operationPhase: "RESULT_COMMITTED",
    resultDigest: null,
  });
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement, authoritySet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID");
});
