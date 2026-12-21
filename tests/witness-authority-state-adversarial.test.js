import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import {
  verifyWitnessAuthorityStateStatement,
  verifyWitnessAuthorityStateQuorum,
} from "../node/witness-authority-state.js";

const pairs = Array.from({ length: 5 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 10,
  authorities: pairs.slice(0, 4).map((pair, index) => ({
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
  chainId: "snn-witness-adversarial",
  validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-adversarial-01",
  consensusHeight: 101,
  consensusRound: 2,
  consensusOperationType: "precommit",
  operationId: "c".repeat(64),
  requestDigest: "d".repeat(64),
};

function statement(changes = {}) {
  const payload = {
    ...expected,
    authorityId: "authority-1",
    authorityKeyId: "key-1",
    generation: 8,
    journalDigest: "e".repeat(64),
    fenceEpoch: 3,
    signerStatus: "ACTIVE",
    operationPhase: "INTENT_COMMITTED",
    resultDigest: null,
    statementSequence: 15,
    auditCheckpoint: "audit-checkpoint-15",
    resultCode: "STATE_OK",
    ...changes,
  };
  let signature;
  try {
    const bytes = Buffer.concat([
      Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n", "utf8"),
      canonicalizeWitnessReceiptPayload(payload),
    ]);
    signature = sign(null, bytes, pairs[0].privateKey).toString("hex");
  } catch (error) {
    // Invalid numeric payloads are rejected by the verifier before signature checking.
    // They cannot be canonically signed, so use a structurally valid placeholder signature.
    if (error?.message !== "WITNESS_RECEIPT_NUMBER_INVALID") throw error;
    signature = "0".repeat(128);
  }
  return { payload, signature };
}

function invalidSet(mutator) {
  const set = structuredClone(authoritySet);
  mutator(set);
  return set;
}

const cases = [
  ["01 rejects a missing authority set", () => ({ set: null, signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["02 rejects unknown authority-set fields", () => ({ set: { ...structuredClone(authoritySet), unexpected: true }, signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["03 rejects a zero authority-set version", () => ({ set: invalidSet((s) => { s.version = 0; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["04 rejects a fractional authority-set version", () => ({ set: invalidSet((s) => { s.version = 1.5; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["05 rejects a three-member set under the v1 four-authority contract", () => ({ set: invalidSet((s) => { s.authorities.pop(); }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["06 rejects a five-member set under the v1 four-authority contract", () => ({ set: invalidSet((s) => { const p = pairs[4]; s.authorities.push({ authorityId: "authority-5", keyId: "key-5", publicKey: p.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"), revoked: false }); }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["07 rejects duplicate authority IDs", () => ({ set: invalidSet((s) => { s.authorities[1].authorityId = s.authorities[0].authorityId; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["08 rejects duplicate authority key IDs", () => ({ set: invalidSet((s) => { s.authorities[1].keyId = s.authorities[0].keyId; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["09 rejects duplicate authority public keys", () => ({ set: invalidSet((s) => { s.authorities[1].publicKey = s.authorities[0].publicKey; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["10 rejects malformed authority identifiers", () => ({ set: invalidSet((s) => { s.authorities[0].authorityId = "authority id"; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["11 rejects malformed authority key identifiers", () => ({ set: invalidSet((s) => { s.authorities[0].keyId = "key id"; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["12 rejects revoked members in a pinned v1 authority set", () => ({ set: invalidSet((s) => { s.authorities[0].revoked = true; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["13 rejects unknown fields on authority entries", () => ({ set: invalidSet((s) => { s.authorities[0].role = "primary"; }), signed: statement() }), "WITNESS_AUTHORITY_SET_INVALID"],
  ["14 rejects a valid but unauthorized authority signing key", () => ({ set: invalidSet((s) => { s.authorities[0].publicKey = pairs[4].publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"); }), signed: statement() }), "WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID"],
  ["15 rejects unknown signed payload fields", () => ({ set: authoritySet, signed: statement({ extraField: "must-not-be-ignored" }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["16 rejects missing signed payload fields", () => { const s = statement(); delete s.payload.auditCheckpoint; return { set: authoritySet, signed: s }; }, "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["17 rejects malformed challenge hashes", () => ({ set: authoritySet, signed: statement({ challenge: "not-a-hash" }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["18 rejects unknown consensus operation types", () => ({ set: authoritySet, signed: statement({ consensusOperationType: "commit-now" }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["19 rejects negative consensus heights", () => ({ set: authoritySet, signed: statement({ consensusHeight: -1 }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["20 rejects fractional consensus rounds", () => ({ set: authoritySet, signed: statement({ consensusRound: 1.25 }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["21 rejects unsafe integer generations", () => ({ set: authoritySet, signed: statement({ generation: Number.MAX_SAFE_INTEGER + 1 }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["22 rejects uppercase/non-canonical journal digests", () => ({ set: authoritySet, signed: statement({ journalDigest: "E".repeat(64) }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["23 rejects zero fencing epochs", () => ({ set: authoritySet, signed: statement({ fenceEpoch: 0 }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["24 rejects unknown signer states", () => ({ set: authoritySet, signed: statement({ signerStatus: "MAYBE_ACTIVE" }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["25 rejects unknown operation phases", () => ({ set: authoritySet, signed: statement({ operationPhase: "PENDING_MAYBE" }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["26 rejects result digests on non-result terminal phases", () => ({ set: authoritySet, signed: statement({ resultDigest: "f".repeat(64) }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["27 rejects zero statement sequence numbers", () => ({ set: authoritySet, signed: statement({ statementSequence: 0 }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
  ["28 rejects oversized audit checkpoint identifiers", () => ({ set: authoritySet, signed: statement({ auditCheckpoint: "x".repeat(257) }) }), "WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID"],
];

for (const [name, build, code] of cases) {
  test(name, () => {
    const value = build();
    assert.throws(() => verifyWitnessAuthorityStateStatement({
      statement: value.signed,
      authoritySet: value.set,
      expected,
      highestAcceptedSequence: 0,
    }), (error) => error.code === code);
  });
}

test("quorum verifier rejects high-water entries for identities outside the pinned authority set", () => {
  const statements = [0, 1, 2].map((index) => {
    const payload = {
      ...expected,
      authorityId: authoritySet.authorities[index].authorityId,
      authorityKeyId: authoritySet.authorities[index].keyId,
      generation: 8,
      journalDigest: "e".repeat(64),
      fenceEpoch: 3,
      signerStatus: "ACTIVE",
      operationPhase: "INTENT_COMMITTED",
      resultDigest: null,
      statementSequence: 15,
      auditCheckpoint: `audit-${index}`,
      resultCode: "STATE_OK",
    };
    return {
      payload,
      signature: sign(null, Buffer.concat([
        Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n", "utf8"),
        canonicalizeWitnessReceiptPayload(payload),
      ]), pairs[index].privateKey).toString("hex"),
    };
  });
  assert.throws(() => verifyWitnessAuthorityStateQuorum({
    statements,
    authoritySet,
    expected,
    highestAcceptedSequences: {
      "authority-1": 0, "authority-2": 0, "authority-3": 0, "attacker": 0,
    },
  }), (error) => error.code === "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
});

test("verifier requires an exact expected-request schema", () => {
  const valid = statement();
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: valid,
    authoritySet,
    expected: { ...expected, unboundField: "must-not-be-ignored" },
    highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_EXPECTATION_INVALID");

  const missing = { ...expected };
  delete missing.requestDigest;
  assert.throws(() => verifyWitnessAuthorityStateStatement({
    statement: valid,
    authoritySet,
    expected: missing,
    highestAcceptedSequence: 0,
  }), (error) => error.code === "WITNESS_AUTHORITY_STATE_EXPECTATION_INVALID");
});

