// Verify authority-signed, challenge-bound Witness state statements.
// This is a verifier primitive only: callers must persist accepted sequence numbers
// in rollback-resistant signer storage and implement the authority endpoint separately.
import { createPublicKey, verify as verifySignature } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "./witness-authority-receipts.js";
import { clonePlainData, readOwnDataProperties } from "./witness-safe-record.js";

const DOMAIN = Buffer.from("SNN-WITNESS-AUTHORITY-STATE-v1\n", "utf8");
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const EXPECTED_KEYS = [
  "protocol", "authoritySetVersion", "challenge", "chainId", "validatorPublicKey",
  "signerInstanceId", "consensusHeight", "consensusRound", "consensusOperationType",
  "operationId", "requestDigest",
];
const KEYS = [
  "protocol", "authoritySetVersion", "authorityId", "authorityKeyId", "challenge",
  "chainId", "validatorPublicKey", "signerInstanceId", "consensusHeight",
  "consensusRound", "consensusOperationType", "operationId", "requestDigest",
  "generation", "journalDigest", "fenceEpoch", "signerStatus", "operationPhase",
  "resultDigest", "statementSequence", "auditCheckpoint", "resultCode",
].sort();

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === expected.slice().sort().join("|");
}

function keyFor(authority) {
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(authority.publicKey, "hex")]),
    format: "der",
    type: "spki",
  });
}

function validateAuthoritySet(set) {
  if (!exactKeys(set, ["version", "authorities"]) ||
      !Number.isSafeInteger(set.version) || set.version < 1 ||
      !Array.isArray(set.authorities) || set.authorities.length !== 4) {
    fail("WITNESS_AUTHORITY_SET_INVALID");
  }
  const ids = new Set();
  const keyIds = new Set();
  const publicKeys = new Set();
  const byId = new Map();
  for (const authority of set.authorities) {
    if (!exactKeys(authority, ["authorityId", "keyId", "publicKey", "revoked"]) ||
        !ID.test(authority.authorityId ?? "") || !ID.test(authority.keyId ?? "") ||
        !HASH.test(authority.publicKey ?? "") || authority.revoked !== false ||
        ids.has(authority.authorityId) || keyIds.has(authority.keyId) ||
        publicKeys.has(authority.publicKey)) fail("WITNESS_AUTHORITY_SET_INVALID");
    const prefix = Buffer.from("302a300506032b6570032100", "hex");
    try {
      createPublicKey({ key: Buffer.concat([prefix, Buffer.from(authority.publicKey, "hex")]), format: "der", type: "spki" });
    } catch {
      fail("WITNESS_AUTHORITY_SET_INVALID");
    }
    ids.add(authority.authorityId);
    keyIds.add(authority.keyId);
    publicKeys.add(authority.publicKey);
    byId.set(authority.authorityId, authority);
  }
  return byId;
}

function validatePayload(payload, authoritySet) {
  if (!exactKeys(payload, KEYS) ||
      payload.protocol !== "SNN-WITNESS-AUTHORITY-STATE-v1" ||
      payload.authoritySetVersion !== authoritySet.version ||
      !ID.test(payload.authorityId ?? "") || !ID.test(payload.authorityKeyId ?? "") ||
      !HASH.test(payload.challenge ?? "") ||
      !ID.test(payload.chainId ?? "") || !HASH.test(payload.validatorPublicKey ?? "") ||
      !ID.test(payload.signerInstanceId ?? "") ||
      !Number.isSafeInteger(payload.consensusHeight) || payload.consensusHeight < 1 ||
      !Number.isSafeInteger(payload.consensusRound) || payload.consensusRound < 0 ||
      !["proposal", "prevote", "precommit"].includes(payload.consensusOperationType) ||
      !HASH.test(payload.operationId ?? "") || !HASH.test(payload.requestDigest ?? "") ||
      !Number.isSafeInteger(payload.generation) || payload.generation < 0 ||
      !HASH.test(payload.journalDigest ?? "") ||
      !Number.isSafeInteger(payload.fenceEpoch) || payload.fenceEpoch < 1 ||
      !["ACTIVE", "FENCED", "QUARANTINED"].includes(payload.signerStatus) ||
      !["ABSENT", "RESERVED", "INTENT_COMMITTED", "RESULT_COMMITTED", "REJECTED"].includes(payload.operationPhase) ||
      !(payload.resultDigest === null || HASH.test(payload.resultDigest)) ||
      (payload.operationPhase === "RESULT_COMMITTED" && !HASH.test(payload.resultDigest ?? "")) ||
      (payload.operationPhase !== "RESULT_COMMITTED" && payload.resultDigest !== null) ||
      !Number.isSafeInteger(payload.statementSequence) || payload.statementSequence < 1 ||
      typeof payload.auditCheckpoint !== "string" || payload.auditCheckpoint.length < 1 ||
      payload.auditCheckpoint.length > 256 ||
      typeof payload.resultCode !== "string" || !/^[A-Z0-9_:-]{1,128}$/.test(payload.resultCode)) {
    fail("WITNESS_AUTHORITY_STATE_PAYLOAD_INVALID");
  }
}

export function verifyWitnessAuthorityStateStatement(input) {
  const request = readOwnDataProperties(
    input,
    ["statement", "authoritySet", "expected", "highestAcceptedSequence"],
    [],
    "WITNESS_AUTHORITY_STATE_INPUT_INVALID",
  );
  const statement = clonePlainData(request.statement, { code: "WITNESS_AUTHORITY_STATE_ENVELOPE_INVALID" });
  const authoritySet = clonePlainData(request.authoritySet, { code: "WITNESS_AUTHORITY_SET_INVALID" });
  const expected = clonePlainData(request.expected, { code: "WITNESS_AUTHORITY_STATE_EXPECTATION_INVALID" });
  const highestAcceptedSequence = request.highestAcceptedSequence;
  const authorities = validateAuthoritySet(authoritySet);
  if (!exactKeys(statement, ["payload", "signature"]) ||
      typeof statement.signature !== "string" || !SIGNATURE.test(statement.signature)) {
    fail("WITNESS_AUTHORITY_STATE_ENVELOPE_INVALID");
  }
  if (!Number.isSafeInteger(highestAcceptedSequence) || highestAcceptedSequence < 0) {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  }
  const payload = statement.payload;
  validatePayload(payload, authoritySet);
  const authority = authorities.get(payload.authorityId);
  if (!authority || authority.revoked !== false || authority.keyId !== payload.authorityKeyId) {
    fail("WITNESS_AUTHORITY_UNKNOWN_OR_REVOKED");
  }
  if (!Number.isSafeInteger(highestAcceptedSequence) || highestAcceptedSequence < 0 ||
      payload.statementSequence <= highestAcceptedSequence) {
    fail("WITNESS_AUTHORITY_STATE_REPLAY");
  }
  if (!exactKeys(expected, EXPECTED_KEYS)) {
    fail("WITNESS_AUTHORITY_STATE_EXPECTATION_INVALID");
  }
  for (const key of EXPECTED_KEYS) {
    if (!Object.hasOwn(expected, key) || payload[key] !== expected[key]) {
      fail("WITNESS_AUTHORITY_STATE_BINDING_MISMATCH");
    }
  }
  const bytes = Buffer.concat([
    DOMAIN,
    canonicalizeWitnessReceiptPayload(payload),
  ]);
  if (!verifySignature(null, bytes, keyFor(authority), Buffer.from(statement.signature, "hex"))) {
    fail("WITNESS_AUTHORITY_STATE_SIGNATURE_INVALID");
  }
  return Object.freeze({
    authorityId: payload.authorityId,
    authoritySetVersion: payload.authoritySetVersion,
    generation: payload.generation,
    journalDigest: payload.journalDigest,
    fenceEpoch: payload.fenceEpoch,
    signerStatus: payload.signerStatus,
    operationPhase: payload.operationPhase,
    resultDigest: payload.resultDigest,
    statementSequence: payload.statementSequence,
    payload: Object.freeze({ ...payload }),
  });
}

export function verifyWitnessAuthorityStateQuorum(input) {
  const request = readOwnDataProperties(
    input,
    ["statements", "authoritySet", "expected"],
    ["highestAcceptedSequences"],
    "WITNESS_AUTHORITY_STATE_INPUT_INVALID",
  );
  const statements = clonePlainData(request.statements, { code: "WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED" });
  const authoritySet = clonePlainData(request.authoritySet, { code: "WITNESS_AUTHORITY_SET_INVALID" });
  const expected = clonePlainData(request.expected, { code: "WITNESS_AUTHORITY_STATE_EXPECTATION_INVALID" });
  const highestAcceptedSequences = clonePlainData(
    request.highestAcceptedSequences ?? {},
    { code: "WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID" },
  );
  if (!Array.isArray(statements) || statements.length < 3 || statements.length > 4) {
    fail("WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED");
  }
  if (!highestAcceptedSequences || typeof highestAcceptedSequences !== "object" ||
      Array.isArray(highestAcceptedSequences) ||
      (Object.getPrototypeOf(highestAcceptedSequences) !== Object.prototype &&
       Object.getPrototypeOf(highestAcceptedSequences) !== null)) {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  }
  const pinnedAuthorities = validateAuthoritySet(authoritySet);
  if (Object.keys(highestAcceptedSequences).some((id) => !pinnedAuthorities.has(id))) {
    fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
  }
  const accepted = new Map();
  let common = null;
  for (const statement of statements) {
    const authorityId = statement?.payload?.authorityId;
    if (typeof authorityId !== "string" || !Object.hasOwn(highestAcceptedSequences, authorityId)) {
      fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INCOMPLETE");
    }
    const highest = highestAcceptedSequences[authorityId];
    if (!Number.isSafeInteger(highest) || highest < 0) {
      fail("WITNESS_AUTHORITY_SEQUENCE_STORE_INVALID");
    }
    const verified = verifyWitnessAuthorityStateStatement({
      statement, authoritySet, expected, highestAcceptedSequence: highest,
    });
    if (accepted.has(verified.authorityId)) fail("WITNESS_DUPLICATE_AUTHORITY");
    const projection = JSON.stringify([
      verified.authoritySetVersion,
      verified.generation,
      verified.journalDigest,
      verified.fenceEpoch,
      verified.signerStatus,
      verified.operationPhase,
      verified.resultDigest,
    ]);
    if (common !== null && projection !== common) fail("WITNESS_AUTHORITY_STATE_CONFLICT");
    common = projection;
    accepted.set(verified.authorityId, verified);
  }
  if (accepted.size < 3) fail("WITNESS_AUTHORITY_STATE_QUORUM_NOT_REACHED");
  const first = accepted.values().next().value;
  return Object.freeze({
    authoritySetVersion: first.authoritySetVersion,
    generation: first.generation,
    journalDigest: first.journalDigest,
    fenceEpoch: first.fenceEpoch,
    signerStatus: first.signerStatus,
    operationPhase: first.operationPhase,
    resultDigest: first.resultDigest,
    authorityIds: Object.freeze([...accepted.keys()].sort()),
    matchingStatements: accepted.size,
    threshold: 3,
    statements: Object.freeze([...accepted.values()]),
  });
}
