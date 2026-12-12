import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { createWitnessAuthorityStateIssuer } from "../node/witness-authority-state-issuer.js";
import { verifyWitnessAuthorityStateStatement, verifyWitnessAuthorityStateQuorum } from "../node/witness-authority-state.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 4,
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`, keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const request = {
  challenge: "a".repeat(64), chainId: "snn-testnet", validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-01", consensusHeight: 12, consensusRound: 2,
  consensusOperationType: "precommit", operationId: "c".repeat(64), requestDigest: "d".repeat(64),
};
const backendState = {
  chainId: request.chainId,
  validatorPublicKey: request.validatorPublicKey,
  signerInstanceId: request.signerInstanceId,
  operationId: request.operationId,
  requestDigest: request.requestDigest,
  consensusHeight: request.consensusHeight,
  consensusRound: request.consensusRound,
  consensusOperationType: request.consensusOperationType,
  generation: 21, journalDigest: "e".repeat(64), fenceEpoch: 7,
  signerStatus: "ACTIVE", operationPhase: "INTENT_COMMITTED", resultDigest: null,
  auditCheckpoint: "audit-seq-21", resultCode: "STATE_OK",
};

function issuer(index, sequence, overrides = {}) {
  return createWitnessAuthorityStateIssuer({
    authorityId: authoritySet.authorities[index].authorityId,
    keyId: authoritySet.authorities[index].keyId,
    authoritySetVersion: authoritySet.version,
    privateKey: pairs[index].privateKey,
    readAndAllocateStatementSequence: async () => ({
      state: structuredClone(backendState), statementSequence: sequence,
    }),
    ...overrides,
  });
}

test("authority issuer signs a challenge-bound state statement accepted by verifier", async () => {
  const statement = await issuer(0, 9).issue(request);
  const verified = verifyWitnessAuthorityStateStatement({
    statement, authoritySet, expected: {
      protocol: "SNN-WITNESS-AUTHORITY-STATE-v1", authoritySetVersion: authoritySet.version, ...request,
    }, highestAcceptedSequence: 8,
  });
  assert.equal(verified.authorityId, "authority-1");
  assert.equal(verified.generation, 21);
  assert.equal(verified.operationPhase, "INTENT_COMMITTED");
});

test("authority issuer signs independently and three statements form a quorum", async () => {
  const statements = await Promise.all([issuer(0, 9), issuer(1, 15), issuer(2, 4)].map((item) => item.issue(request)));
  const quorum = verifyWitnessAuthorityStateQuorum({
    statements, authoritySet,
    expected: { protocol: "SNN-WITNESS-AUTHORITY-STATE-v1", authoritySetVersion: authoritySet.version, ...request },
    highestAcceptedSequences: { "authority-1": 8, "authority-2": 14, "authority-3": 3 },
  });
  assert.equal(quorum.matchingStatements, 3);
  assert.equal(quorum.generation, 21);
});

test("authority issuer requires an atomic authoritative snapshot and monotonic sequence allocator", async () => {
  const bad = issuer(0, 9, { readAndAllocateStatementSequence: async () => ({
    state: { ...backendState, generation: -1 }, statementSequence: 9,
  }) });
  await assert.rejects(bad.issue(request), (error) => error.code === "WITNESS_AUTHORITY_STATE_BACKEND_INVALID");
  const wrongOperation = issuer(0, 9, { readAndAllocateStatementSequence: async () => ({
    state: { ...backendState, operationId: "f".repeat(64) }, statementSequence: 9,
  }) });
  await assert.rejects(wrongOperation.issue(request), (error) => error.code === "WITNESS_AUTHORITY_STATE_BACKEND_INVALID");
  const noSequence = issuer(0, 0);
  await assert.rejects(noSequence.issue(request), (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_ALLOCATION_INVALID");
  const missingSnapshot = createWitnessAuthorityStateIssuer({
    authorityId: "authority-1", keyId: "key-1", authoritySetVersion: 4,
    privateKey: pairs[0].privateKey, readAuthoritativeState: async () => backendState,
    allocateStatementSequence: async () => 9,
  });
  assert.throws(() => missingSnapshot, /atomic authoritative snapshot\/sequence allocator/);
});

test("authority issuer rejects malformed and unbound challenge requests", async () => {
  const service = issuer(0, 9);
  await assert.rejects(service.issue({ ...request, challenge: "not-a-hash" }),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_REQUEST_INVALID");
  await assert.rejects(service.issue({ ...request, chainId: "other-chain" }),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_REQUEST_INVALID" || error.code === "WITNESS_AUTHORITY_STATE_BACKEND_INVALID");
});

test("signature covers every statement field", async () => {
  const statement = await issuer(0, 9).issue(request);
  const tampered = { ...statement, payload: { ...statement.payload, fenceEpoch: 8 } };
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: tampered, authoritySet,
    expected: { protocol: "SNN-WITNESS-AUTHORITY-STATE-v1", authoritySetVersion: authoritySet.version, ...request },
    highestAcceptedSequence: 8,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID");
  assert.equal(verify(null, Buffer.concat([
    Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n"), canonicalizeWitnessReceiptPayload(statement.payload),
  ]), pairs[0].publicKey, Buffer.from(statement.signature, "hex")), true);
});
