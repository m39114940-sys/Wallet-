// Witness v2 ownership-record envelope verifier.
// This verifies a supplied, locally pinned trust policy and expected state only.
// It does not provision trust roots, persist anti-rollback state, or authorize signing.
import { createHash, createPublicKey, verify } from "node:crypto";
import {
  canonicalizeWitnessV2Value,
  parseCanonicalWitnessV2Json,
} from "./witness-v2-canonical-json.js";

const DOMAIN = Buffer.from("SNN-WITNESS-OWNERSHIP-RECORD-v2\n", "utf8");
const PROTOCOL = "SNN-WITNESS-OWNERSHIP-RECORD-v2";
const PAYLOAD_FIELDS = [
  "protocol", "chainId", "validatorPublicKey", "signerInstanceId", "ownerId",
  "ownerEpoch", "fenceEpoch", "transferId", "authoritySetVersion",
  "keyProviderId", "controlSequence", "previousRecordDigest", "recordDigest",
  "controlKeySetVersion",
];
const ENVELOPE_FIELDS = ["protocol", "payload", "signatures"];
const SIGNATURE_FIELDS = ["keyId", "signature"];
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-f]{128}$/;\nconst ASCII_KEY_ID = /^[\\x21-\\x7e]+$/;

function fail(code) {
  throw new Error(code);
}

function exactKeys(value, expected, code) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(code);
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) fail(code);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function positiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function digestPayload(payload) {
  const unsigned = Object.fromEntries(
    Object.entries(payload).filter(([key]) => key !== "recordDigest"),
  );
  return canonicalizeWitnessV2Value(unsigned);
}

function validatePolicy(policy) {
  if (!policy || typeof policy !== "object" ||
      !positiveSafeInteger(policy.version) ||
      !positiveSafeInteger(policy.threshold) ||
      !Array.isArray(policy.keys) || policy.keys.length === 0 ||
      policy.threshold > policy.keys.length) {
    fail("WITNESS_V2_CONTROL_TRUST_POLICY_INVALID");
  }
  const byId = new Map();
  const publicKeys = new Set();
  let activeKeys = 0;
  for (const key of policy.keys) {
    if (!key || typeof key.keyId !== "string" || !ASCII_KEY_ID.test(key.keyId) ||
        typeof key.publicKeyHex !== "string" || !HEX_32.test(key.publicKeyHex) ||
        (key.revoked !== undefined && typeof key.revoked !== "boolean")) {
      fail("WITNESS_V2_CONTROL_TRUST_POLICY_INVALID");
    }
    if (byId.has(key.keyId) || publicKeys.has(key.publicKeyHex)) {
      fail("WITNESS_V2_CONTROL_TRUST_POLICY_INVALID");
    }
    const revoked = key.revoked === true;
    byId.set(key.keyId, { publicKeyHex: key.publicKeyHex, revoked });
    if (!revoked) activeKeys += 1;
    publicKeys.add(key.publicKeyHex);
  }
  if (policy.threshold > activeKeys) fail("WITNESS_V2_CONTROL_TRUST_POLICY_INVALID");
  return byId;
}

function validateExpected(payload, expected) {
  if (!expected || typeof expected !== "object") {
    fail("WITNESS_V2_EXPECTED_OWNERSHIP_STATE_REQUIRED");
  }
  const fields = [
    "chainId", "validatorPublicKey", "signerInstanceId", "ownerId",
    "ownerEpoch", "fenceEpoch", "transferId", "authoritySetVersion",
    "keyProviderId", "controlSequence", "previousRecordDigest",
  ];
  for (const field of fields) {
    if (!Object.hasOwn(expected, field) || payload[field] !== expected[field]) {
      const code = field === "ownerEpoch" ? "WITNESS_V2_OWNER_EPOCH_MISMATCH" :
        field === "fenceEpoch" ? "WITNESS_V2_FENCE_EPOCH_MISMATCH" :
        field === "previousRecordDigest" || field === "controlSequence" ?
          "WITNESS_V2_OWNERSHIP_SEQUENCE_MISMATCH" :
          "WITNESS_V2_OWNERSHIP_CONTEXT_MISMATCH";
      fail(code);
    }
  }
  if (payload.previousRecordDigest === null && expected.initialEnrollmentAuthorized !== true) {
    fail("WITNESS_V2_INITIAL_ENROLLMENT_NOT_AUTHORIZED");
  }
  if (payload.previousRecordDigest !== null && !HEX_32.test(payload.previousRecordDigest)) {
    fail("WITNESS_V2_PREDECESSOR_DIGEST_INVALID");
  }
}

function validatePayload(payload, policy, expected) {
  exactKeys(payload, PAYLOAD_FIELDS, "WITNESS_V2_OWNERSHIP_SCHEMA_INVALID");
  if (payload.protocol !== PROTOCOL ||
      !nonEmptyString(payload.chainId) ||
      typeof payload.validatorPublicKey !== "string" || !HEX_32.test(payload.validatorPublicKey) ||
      !nonEmptyString(payload.signerInstanceId) ||
      !nonEmptyString(payload.ownerId) ||
      !positiveSafeInteger(payload.ownerEpoch) ||
      !positiveSafeInteger(payload.fenceEpoch) ||
      !nonEmptyString(payload.transferId) ||
      !positiveSafeInteger(payload.authoritySetVersion) ||
      !nonEmptyString(payload.keyProviderId) ||
      !positiveSafeInteger(payload.controlSequence) ||
      !(payload.previousRecordDigest === null ||
        (typeof payload.previousRecordDigest === "string" && HEX_32.test(payload.previousRecordDigest))) ||
      typeof payload.recordDigest !== "string" || !HEX_32.test(payload.recordDigest) ||
      payload.controlKeySetVersion !== policy.version) {
    fail("WITNESS_V2_OWNERSHIP_SCHEMA_INVALID");
  }
  const computed = createHash("sha256").update(digestPayload(payload)).digest("hex");
  if (computed !== payload.recordDigest) fail("WITNESS_V2_OWNERSHIP_DIGEST_MISMATCH");
  validateExpected(payload, expected);
}

function verifySignatures(payload, signatures, trustKeys, threshold) {
  if (!Array.isArray(signatures) || signatures.length < threshold ||
      signatures.length > trustKeys.size) {
    fail("WITNESS_V2_OWNERSHIP_THRESHOLD_NOT_MET");
  }
  const seen = new Set();
  let previousKeyId = null;
  const bytes = Buffer.concat([DOMAIN, canonicalizeWitnessV2Value(payload)]);
  for (const entry of signatures) {
    exactKeys(entry, SIGNATURE_FIELDS, "WITNESS_V2_OWNERSHIP_SIGNATURE_SCHEMA_INVALID");
    if (typeof entry.keyId !== "string" || !ASCII_KEY_ID.test(entry.keyId) || typeof entry.signature !== "string" ||
        !HEX_64.test(entry.signature)) {
      fail("WITNESS_V2_OWNERSHIP_SIGNATURE_SCHEMA_INVALID");
    }
    if (seen.has(entry.keyId)) fail("WITNESS_V2_DUPLICATE_CONTROL_KEY");
    if (previousKeyId !== null && Buffer.compare(Buffer.from(previousKeyId, "ascii"), Buffer.from(entry.keyId, "ascii")) >= 0) {
      fail("WITNESS_V2_CONTROL_SIGNATURE_ORDER_INVALID");
    }
    seen.add(entry.keyId);
    previousKeyId = entry.keyId;
    const trustedKey = trustKeys.get(entry.keyId);
    if (!trustedKey) fail("WITNESS_V2_UNKNOWN_CONTROL_KEY");
    if (trustedKey.revoked) fail("WITNESS_V2_REVOKED_CONTROL_KEY");
    const publicKey = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(trustedKey.publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    });
    if (!verify(null, bytes, publicKey, Buffer.from(entry.signature, "hex"))) {
      fail("WITNESS_V2_OWNERSHIP_SIGNATURE_INVALID");
    }
  }
  if (seen.size < threshold) fail("WITNESS_V2_OWNERSHIP_THRESHOLD_NOT_MET");
}

/**
 * Verify canonical envelope bytes against caller-pinned trust and expected state.
 * expected must come from authenticated local policy/state, never from the envelope.
 */
export function verifyWitnessV2OwnershipRecord(input, policy, expected) {
  const envelope = parseCanonicalWitnessV2Json(input);
  exactKeys(envelope, ENVELOPE_FIELDS, "WITNESS_V2_OWNERSHIP_ENVELOPE_INVALID");
  if (envelope.protocol !== PROTOCOL) fail("WITNESS_V2_OWNERSHIP_ENVELOPE_INVALID");
  const trustKeys = validatePolicy(policy);
  validatePayload(envelope.payload, policy, expected);
  verifySignatures(envelope.payload, envelope.signatures, trustKeys, policy.threshold);
  return Object.freeze({
    payload: Object.freeze({ ...envelope.payload }),
    recordDigest: envelope.payload.recordDigest,
    controlKeySetVersion: policy.version,
  });
}
