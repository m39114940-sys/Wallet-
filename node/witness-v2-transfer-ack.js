// Witness v2 transfer-acknowledgement evidence verifier (proposal schema only).
// This validates one signed acknowledgement; it does not execute or commit a transfer.
import { createHash, createPublicKey, verify } from "node:crypto";
import { canonicalizeWitnessV2Value, parseCanonicalWitnessV2Json } from "./witness-v2-canonical-json.js";

const DOMAIN = Buffer.from("SNN-WITNESS-TRANSFER-ACK-v2\n", "utf8");
const PROTOCOL = "SNN-WITNESS-TRANSFER-ACK-v2";
const FIELDS = [
  "protocol", "chainId", "validatorPublicKey", "signerInstanceId", "authoritySetVersion",
  "authorityId", "authorityKeyId", "transferId", "ownershipRecordDigest",
  "previousOwnershipRecordDigest", "oldOwnerId", "newOwnerId", "oldOwnerEpoch",
  "newOwnerEpoch", "oldFenceEpoch", "newFenceEpoch", "keyProviderId",
  "keyProviderAttestationDigest", "providerSequence", "authorityControlSequence",
  "operationLogHighWatermark", "journalDigest", "statementSequence", "issuedAtUnixMs",
  "acknowledgementDigest",
];
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-f]{128}$/;
const ASCII_ID = /^[\x21-\x7e]+$/;
const fail = (code) => { throw new Error(code); };
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const nonNegative = (n) => Number.isSafeInteger(n) && n >= 0;
const nonEmpty = (s) => typeof s === "string" && s.length > 0;

function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("WITNESS_V2_TRANSFER_ACK_SCHEMA_INVALID");
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) {
    fail("WITNESS_V2_TRANSFER_ACK_SCHEMA_INVALID");
  }
}
function rawPublicKey(hex) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]),
    format: "der", type: "spki",
  });
}
function computeDigest(payload) {
  const unsigned = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "acknowledgementDigest"));
  return createHash("sha256").update(canonicalizeWitnessV2Value(unsigned)).digest("hex");
}

/**
 * Verify one canonical acknowledgement against locally pinned authority trust and
 * independently verified ownership/provider transition context. Detached signature
 * is over DOMAIN || canonical payload. expected must never be built from this payload.
 */
export function verifyWitnessV2TransferAcknowledgement(input, signatureHex, trustPolicy, expected) {
  const payload = parseCanonicalWitnessV2Json(input);
  exactKeys(payload, FIELDS);
  if (payload.protocol !== PROTOCOL || !nonEmpty(payload.chainId) ||
      typeof payload.validatorPublicKey !== "string" || !HEX_32.test(payload.validatorPublicKey) ||
      !nonEmpty(payload.signerInstanceId) || !positive(payload.authoritySetVersion) ||
      !nonEmpty(payload.authorityId) || typeof payload.authorityKeyId !== "string" || !ASCII_ID.test(payload.authorityKeyId) ||
      !nonEmpty(payload.transferId) || typeof payload.ownershipRecordDigest !== "string" || !HEX_32.test(payload.ownershipRecordDigest) ||
      !(payload.previousOwnershipRecordDigest === null ||
        (typeof payload.previousOwnershipRecordDigest === "string" && HEX_32.test(payload.previousOwnershipRecordDigest))) ||
      !nonEmpty(payload.oldOwnerId) || !nonEmpty(payload.newOwnerId) ||
      !positive(payload.oldOwnerEpoch) || !positive(payload.newOwnerEpoch) || payload.newOwnerEpoch <= payload.oldOwnerEpoch ||
      !positive(payload.oldFenceEpoch) || !positive(payload.newFenceEpoch) || payload.newFenceEpoch <= payload.oldFenceEpoch ||
      !nonEmpty(payload.keyProviderId) || typeof payload.keyProviderAttestationDigest !== "string" || !HEX_32.test(payload.keyProviderAttestationDigest) ||
      !positive(payload.providerSequence) || !positive(payload.authorityControlSequence) ||
      !nonNegative(payload.operationLogHighWatermark) || typeof payload.journalDigest !== "string" || !HEX_32.test(payload.journalDigest) ||
      !positive(payload.statementSequence) || !nonNegative(payload.issuedAtUnixMs) ||
      typeof payload.acknowledgementDigest !== "string" || !HEX_32.test(payload.acknowledgementDigest)) {
    fail("WITNESS_V2_TRANSFER_ACK_SCHEMA_INVALID");
  }
  if (payload.previousOwnershipRecordDigest === null) fail("WITNESS_V2_TRANSFER_ACK_INITIAL_ENROLLMENT_REQUIRES_SEPARATE_CEREMONY");
  if (computeDigest(payload) !== payload.acknowledgementDigest) fail("WITNESS_V2_TRANSFER_ACK_DIGEST_MISMATCH");
  if (!trustPolicy || !positive(trustPolicy.version) || !Array.isArray(trustPolicy.keys) ||
      payload.authoritySetVersion !== trustPolicy.version) fail("WITNESS_V2_TRANSFER_ACK_TRUST_POLICY_INVALID");
  const matches = trustPolicy.keys.filter((key) => key?.authorityId === payload.authorityId && key?.keyId === payload.authorityKeyId);
  if (matches.length !== 1 || typeof matches[0].publicKeyHex !== "string" || !HEX_32.test(matches[0].publicKeyHex)) {
    fail("WITNESS_V2_TRANSFER_ACK_AUTHORITY_NOT_TRUSTED");
  }
  if (matches[0].revoked === true) fail("WITNESS_V2_TRANSFER_ACK_AUTHORITY_REVOKED");
  if (matches[0].revoked !== undefined && typeof matches[0].revoked !== "boolean") fail("WITNESS_V2_TRANSFER_ACK_TRUST_POLICY_INVALID");
  if (typeof signatureHex !== "string" || !HEX_64.test(signatureHex) ||
      !verify(null, Buffer.concat([DOMAIN, canonicalizeWitnessV2Value(payload)]), rawPublicKey(matches[0].publicKeyHex), Buffer.from(signatureHex, "hex"))) {
    fail("WITNESS_V2_TRANSFER_ACK_SIGNATURE_INVALID");
  }
  const bound = ["chainId", "validatorPublicKey", "signerInstanceId", "transferId", "ownershipRecordDigest",
    "previousOwnershipRecordDigest", "oldOwnerId", "newOwnerId", "oldOwnerEpoch", "newOwnerEpoch",
    "oldFenceEpoch", "newFenceEpoch", "keyProviderId", "keyProviderAttestationDigest", "providerSequence"];
  if (!expected || typeof expected !== "object") fail("WITNESS_V2_TRANSFER_ACK_EXPECTED_CONTEXT_REQUIRED");
  for (const field of bound) {
    if (!Object.hasOwn(expected, field) || payload[field] !== expected[field]) {
      fail(field.includes("Epoch") ? "WITNESS_V2_TRANSFER_ACK_EPOCH_MISMATCH" :
        field.includes("Digest") ? "WITNESS_V2_TRANSFER_ACK_DIGEST_BINDING_MISMATCH" :
        "WITNESS_V2_TRANSFER_ACK_CONTEXT_MISMATCH");
    }
  }
  if (!nonNegative(expected.lastAuthorityControlSequence) || payload.authorityControlSequence <= expected.lastAuthorityControlSequence) {
    fail("WITNESS_V2_TRANSFER_ACK_CONTROL_SEQUENCE_ROLLBACK");
  }
  if (!nonNegative(expected.lastStatementSequence) || payload.statementSequence <= expected.lastStatementSequence) {
    fail("WITNESS_V2_TRANSFER_ACK_STATEMENT_SEQUENCE_ROLLBACK");
  }
  if (!nonNegative(expected.minimumOperationLogHighWatermark) || payload.operationLogHighWatermark < expected.minimumOperationLogHighWatermark) {
    fail("WITNESS_V2_TRANSFER_ACK_OPERATION_LOG_ROLLBACK");
  }
  return Object.freeze({
    payload: Object.freeze({ ...payload }),
    acknowledgementDigest: payload.acknowledgementDigest,
    authorityId: payload.authorityId,
    authorityControlSequence: payload.authorityControlSequence,
    statementSequence: payload.statementSequence,
  });
}
