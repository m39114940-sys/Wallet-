import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { verifyWitnessAuthorityStateStatement, verifyWitnessAuthorityStateQuorum } from "../node/witness-authority-state.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 3,
  communityAuthorityId: "authority-1",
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
    Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n"),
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

test("accepts three matching independently signed authority state statements", () => {
  const result = verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(1), makeStatement(2)],
    authoritySet, expected,
    highestAcceptedSequences: {
      "authority-1": 7, "authority-2": 7, "authority-3": 7,
    },
  });
  assert.equal(result.matchingStatements, 3);
  assert.deepEqual(result.authorityIds, ["authority-1", "authority-2", "authority-3"]);
  assert.equal(result.generation, 11);
});

test("rejects a validly signed conflicting fourth authority state", () => {
  const statements = [
    makeStatement(0), makeStatement(1), makeStatement(2),
    makeStatement(3, { generation: 12, journalDigest: "9".repeat(64) }),
  ];
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements, authoritySet, expected,
    highestAcceptedSequences: {
      "authority-1": 0, "authority-2": 0, "authority-3": 0, "authority-4": 0,
    },
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_CONFLICT");
});

test("rejects state quorum when fewer than three statements are available", () => {
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(1)], authoritySet, expected,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED");
});

test("rejects duplicate authority state statements", () => {
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(0), makeStatement(1)],
    authoritySet, expected,
    highestAcceptedSequences: { "authority-1": 0, "authority-2": 0 },
  }), (error) => error.code === "WITNESS_DUPLICATE_AUTHORITY");
});

test("does not trust inherited sequence high-water marks", () => {
  const inherited = Object.create({ "authority-1": 100 });
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(1), makeStatement(2)],
    authoritySet, expected, highestAcceptedSequences: inherited,
  }), (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
});


test("requires a durable sequence high-water mark for every responding authority", () => {
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(1), makeStatement(2)],
    authoritySet, expected,
    highestAcceptedSequences: { "authority-1": 0, "authority-2": 0 },
  }), (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");
});

test("rejects invalid durable sequence high-water marks", () => {
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(1), makeStatement(2)],
    authoritySet, expected,
    highestAcceptedSequences: { "authority-1": -1, "authority-2": 0, "authority-3": 0 },
  }), (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
});


test("state verifier rejects accessor-backed signed payloads without executing getters", () => {
  let executed = 0;
  const hostile = makeStatement();
  Object.defineProperty(hostile.payload, "generation", {
    enumerable: true,
    get() { executed += 1; throw new Error("payload getter executed"); },
  });
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: hostile, authoritySet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_ENVELOPE_INVALID");
  assert.equal(executed, 0);
});

test("state verifier rejects accessor-backed verifier request and authority-set records", () => {
  let requestGetter = 0;
  const hostileRequest = {
    statement: makeStatement(), authoritySet, expected, highestAcceptedSequence: 0,
  };
  Object.defineProperty(hostileRequest, "expected", {
    enumerable: true,
    get() { requestGetter += 1; return expected; },
  });
  assert.throws(() => verifyWitnessAuthorityStateStatement(hostileRequest),
    (error) => error.code === "WITNESS_AUTHORITY_STATE_INPUT_INVALID");
  assert.equal(requestGetter, 0);

  let keyGetter = 0;
  const hostileSet = structuredClone(authoritySet);
  Object.defineProperty(hostileSet.authorities[0], "publicKey", {
    enumerable: true,
    get() { keyGetter += 1; return authoritySet.authorities[0].publicKey; },
  });
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: makeStatement(), authoritySet: hostileSet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_SET_INVALID");
  assert.equal(keyGetter, 0);
});

test("state quorum rejects accessor-backed sequence map and statements before reading them", () => {
  let executed = 0;
  const highWater = {
    "authority-1": 0, "authority-2": 0, "authority-3": 0,
  };
  Object.defineProperty(highWater, "authority-1", {
    enumerable: true,
    get() { executed += 1; return 0; },
  });
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(0), makeStatement(1), makeStatement(2)],
    authoritySet, expected, highestAcceptedSequences: highWater,
  }), (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  assert.equal(executed, 0);
});


test("state quorum requires the pinned community authority seat", () => {
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements: [makeStatement(1), makeStatement(2), makeStatement(3)],
    authoritySet, expected,
    highestAcceptedSequences: { "authority-2": 0, "authority-3": 0, "authority-4": 0 },
  }), (error) => error.code === "WITNESS_COMMUNITY_AUTHORITY_REQUIRED");
});

test("state verifier rejects a community authority identity not present in the pinned set", () => {
  const invalidSet = { ...authoritySet, communityAuthorityId: "unlisted-community" };
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: makeStatement(), authoritySet: invalidSet, expected, highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_COMMUNITY_AUTHORITY_NOT_PINNED");
});
