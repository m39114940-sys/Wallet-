// Verify independently signed Witness receipts before they can count toward quorum.
// This module is intentionally standalone: it does not activate signing or replace
// the existing unsigned Witness client. Callers must persist authority-set version
// and operation state in rollback-protected storage.
import { createPublicKey, verify as verifySignature } from "node:crypto";

const DOMAIN = Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8");
const PROTOCOL = "SNN-WITNESS-RECEIPT-v1";
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_KEY = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const PAYLOAD_KEYS = [
  "protocol", "authoritySetVersion", "authorityId", "authorityKeyId",
  "chainId", "validatorPublicKey", "signerInstanceId", "operationType",
  "operationId", "requestDigest", "previousGeneration", "resultingGeneration",
  "previousJournalDigest", "resultingJournalDigest", "resultDigest", "fenceEpoch",
  "terminalStatus", "resultCode", "auditCheckpoint",
].sort();
const CRITICAL_KEYS = [
  "protocol", "authoritySetVersion", "chainId", "validatorPublicKey",
  "signerInstanceId", "operationType", "operationId", "requestDigest",
  "previousGeneration", "resultingGeneration", "previousJournalDigest",
  "resultingJournalDigest", "resultDigest", "fenceEpoch", "terminalStatus", "resultCode",
].sort();

// The receipt schema intentionally permits only strings, null, and safe integers.
// That restricted domain makes this JCS-compatible serializer auditable and avoids
// implementation-dependent floating-point formatting for security-critical fields.
function assertUnicodeScalarString(value) {
  for (const character of value) {
    const point = character.codePointAt(0);
    if (point >= 0xd800 && point <= 0xdfff) {
      throw new Error("WITNESS_RECEIPT_UNICODE_INVALID");
    }
  }
}

function canonicalValue(value) {
  if (typeof value === "string") assertUnicodeScalarString(value);
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("WITNESS_RECEIPT_NUMBER_INVALID");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return "[" + value.map(canonicalValue).join(",") + "]";
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).sort();
    for (const key of keys) assertUnicodeScalarString(key);
    return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonicalValue(value[key])).join(",") + "}";
  }
  throw new Error("WITNESS_RECEIPT_VALUE_INVALID");
}

export function canonicalizeWitnessReceiptPayload(payload) {
  return Buffer.from(canonicalValue(payload), "utf8");
}

function exactKeys(value, expected) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === expected.slice().sort().join("|");
}

function validatePayload(payload, authoritySet) {
  if (!exactKeys(payload, PAYLOAD_KEYS) ||
      payload.protocol !== PROTOCOL ||
      payload.authoritySetVersion !== authoritySet.version ||
      !ID.test(payload.authorityId ?? "") ||
      !ID.test(payload.authorityKeyId ?? "") ||
      !ID.test(payload.chainId ?? "") ||
      !HEX_KEY.test(payload.validatorPublicKey ?? "") ||
      !ID.test(payload.signerInstanceId ?? "") ||
      !["ENROLL", "INTENT", "SIGNATURE_RESULT"].includes(payload.operationType) ||
      !HEX_KEY.test(payload.operationId ?? "") ||
      !HASH.test(payload.requestDigest ?? "") ||
      !(payload.previousGeneration === null ||
        (Number.isSafeInteger(payload.previousGeneration) && payload.previousGeneration >= 0)) ||
      !Number.isSafeInteger(payload.resultingGeneration) || payload.resultingGeneration < 0 ||
      !(payload.previousJournalDigest === null || HASH.test(payload.previousJournalDigest)) ||
      !HASH.test(payload.resultingJournalDigest ?? "") ||
      !(payload.resultDigest === null || HASH.test(payload.resultDigest)) ||
      (payload.operationType === "SIGNATURE_RESULT" && !HASH.test(payload.resultDigest ?? "")) ||
      (payload.operationType !== "SIGNATURE_RESULT" && payload.resultDigest !== null) ||
      !Number.isSafeInteger(payload.fenceEpoch) || payload.fenceEpoch < 1 ||
      !["COMMITTED", "REJECTED"].includes(payload.terminalStatus) ||
      typeof payload.resultCode !== "string" || payload.resultCode.length < 1 ||
      payload.resultCode.length > 128 || !/^[A-Z0-9_:-]+$/.test(payload.resultCode) ||
      typeof payload.auditCheckpoint !== "string" ||
      !/^sha256:[0-9a-f]{64}$/.test(payload.auditCheckpoint)) {
    throw new Error("WITNESS_RECEIPT_PAYLOAD_INVALID");
  }
  if (payload.operationType === "ENROLL") {
    if (payload.previousGeneration !== null || payload.previousJournalDigest !== null ||
        payload.resultingGeneration !== 0) throw new Error("WITNESS_RECEIPT_ENROLLMENT_INVALID");
  } else if (payload.previousGeneration === null ||
      payload.resultingGeneration !== payload.previousGeneration + 1 ||
      payload.previousJournalDigest === null) {
    throw new Error("WITNESS_RECEIPT_GENERATION_INVALID");
  }
}

function criticalProjection(payload) {
  return Object.fromEntries(CRITICAL_KEYS.map((key) => [key, payload[key]]));
}

function assertExpected(payload, expected) {
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
    throw new TypeError("expected operation binding is required");
  }
  for (const key of CRITICAL_KEYS) {
    if (!Object.hasOwn(expected, key) || canonicalValue(payload[key]) !== canonicalValue(expected[key])) {
      throw new Error("WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH");
    }
  }
}

function authorityKey(authority) {
  // Ed25519 raw 32-byte public key wrapped in the standard SubjectPublicKeyInfo DER.
  const prefix = Buffer.from("302a300506032b6570032100", "hex");
  return createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(authority.publicKey, "hex")]),
    format: "der",
    type: "spki",
  });
}

function validateAuthoritySet(authoritySet) {
  if (!exactKeys(authoritySet, ["version", "communityAuthorityId", "authorities"]) ||
      !Number.isSafeInteger(authoritySet.version) || authoritySet.version < 1 ||
      !ID.test(authoritySet.communityAuthorityId ?? "") ||
      !Array.isArray(authoritySet.authorities) || authoritySet.authorities.length !== 4) {
    throw new Error("WITNESS_AUTHORITY_SET_INVALID");
  }
  const ids = new Set();
  const keyIds = new Set();
  const publicKeys = new Set();
  const byId = new Map();
  for (const authority of authoritySet.authorities) {
    if (!exactKeys(authority, ["authorityId", "keyId", "publicKey", "revoked"]) ||
        !ID.test(authority.authorityId ?? "") ||
        !ID.test(authority.keyId ?? "") || !HEX_KEY.test(authority.publicKey ?? "") ||
        authority.revoked !== false || ids.has(authority.authorityId) ||
        keyIds.has(authority.keyId) || publicKeys.has(authority.publicKey)) {
      throw new Error("WITNESS_AUTHORITY_SET_INVALID");
    }
    // Validate key material before processing untrusted receipts.
    authorityKey({ publicKey: authority.publicKey });
    ids.add(authority.authorityId);
    keyIds.add(authority.keyId);
    publicKeys.add(authority.publicKey);
    byId.set(authority.authorityId, authority);
  }
  if (!byId.has(authoritySet.communityAuthorityId)) {
    throw new Error("WITNESS_COMMUNITY_AUTHORITY_NOT_PINNED");
  }
  return byId;
}

export function verifyWitnessReceiptQuorum({ receipts, authoritySet, expected }) {
  if (!Array.isArray(receipts) || receipts.length < 3 || receipts.length > 4) {
    throw new Error("WITNESS_QUORUM_NOT_REACHED");
  }
  const authorities = validateAuthoritySet(authoritySet);
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) {
    throw new TypeError("expected operation binding is required");
  }
  // auditCheckpoint is signed and validated as an authority-specific field,
  // but deliberately excluded from cross-authority equality: each independent
  // authority has its own database, sequence, and hash-chain history.
  const accepted = new Map();
  let binding = null;
  for (const envelope of receipts) {
    if (!exactKeys(envelope, ["payload", "signature"]) ||
        typeof envelope.signature !== "string" || !SIGNATURE.test(envelope.signature)) {
      throw new Error("WITNESS_RECEIPT_ENVELOPE_INVALID");
    }
    const payload = envelope.payload;
    validatePayload(payload, authoritySet);
    assertExpected(payload, expected);
    const authority = authorities.get(payload.authorityId);
    if (!authority || authority.revoked !== false || authority.keyId !== payload.authorityKeyId) {
      throw new Error("WITNESS_AUTHORITY_UNKNOWN_OR_REVOKED");
    }
    if (accepted.has(payload.authorityId)) throw new Error("WITNESS_DUPLICATE_AUTHORITY");
    const bytes = Buffer.concat([DOMAIN, canonicalizeWitnessReceiptPayload(payload)]);
    const valid = verifySignature(null, bytes, authorityKey(authority), Buffer.from(envelope.signature, "hex"));
    if (!valid) throw new Error("WITNESS_RECEIPT_SIGNATURE_INVALID");
    const projection = canonicalValue(criticalProjection(payload));
    if (binding !== null && binding !== projection) throw new Error("WITNESS_QUORUM_CONFLICT");
    binding = projection;
    accepted.set(payload.authorityId, true);
  }
  if (accepted.size < 3) throw new Error("WITNESS_QUORUM_NOT_REACHED");
  if (!accepted.has(authoritySet.communityAuthorityId)) {
    throw new Error("WITNESS_COMMUNITY_AUTHORITY_REQUIRED");
  }
  return Object.freeze({
    authoritySetVersion: authoritySet.version,
    authorityIds: Object.freeze([...accepted.keys()].sort()),
    matchingReceipts: accepted.size,
    threshold: 3,
  });
}
