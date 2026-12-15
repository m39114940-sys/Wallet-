// Witness v2 key-provider fence-attestation verifier.
// Verifies supplied canonical evidence against caller-pinned trust and expected context.
// It does not prove atomic enforcement by a provider or persist anti-rollback state.
import { createHash, createPublicKey, verify } from "node:crypto";
import { canonicalizeWitnessV2Value, parseCanonicalWitnessV2Json } from "./witness-v2-canonical-json.js";

const DOMAIN = Buffer.from("SNN-WITNESS-KEY-FENCE-ATTESTATION-v2\n", "utf8");
const PROTOCOL = "SNN-WITNESS-KEY-FENCE-ATTESTATION-v2";
const FIELDS = [
  "protocol", "keyProviderId", "keyId", "keyProviderKeySetVersion", "challenge",
  "chainId", "validatorPublicKey", "signerInstanceId", "ownerId",
  "activeOwnerEpoch", "activeFenceEpoch", "operationId", "requestDigest",
  "providerSequence", "fenceEnforced", "idempotencyEnforced", "attestationDigest",
];
const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-f]{128}$/;
const ASCII_ID = /^[\x21-\x7e]+$/;

function fail(code) { throw new Error(code); }
function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("WITNESS_V2_PROVIDER_SCHEMA_INVALID");
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) {
    fail("WITNESS_V2_PROVIDER_SCHEMA_INVALID");
  }
}
function safePositive(value) { return Number.isSafeInteger(value) && value > 0; }
function safeNonNegative(value) { return Number.isSafeInteger(value) && value >= 0; }
function digestPayload(payload) {
  const unsigned = Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "attestationDigest"));
  return createHash("sha256").update(canonicalizeWitnessV2Value(unsigned)).digest("hex");
}
function rawEd25519PublicKey(hex) {
  return createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(hex, "hex")]),
    format: "der", type: "spki",
  });
}

/**
 * input: exact canonical UTF-8 attestation payload bytes (not an envelope).
 * signatureHex: detached Ed25519 signature over DOMAIN || canonical payload.
 * trustPolicy: locally pinned { version, keys: [{ keyId, publicKeyHex, revoked? }] }.
 * expected: authenticated ownership/operation context and lastProviderSequence.
 */
export function verifyWitnessV2KeyFenceAttestation(input, signatureHex, trustPolicy, expected) {
  const payload = parseCanonicalWitnessV2Json(input);
  exactKeys(payload, FIELDS);
  if (payload.protocol !== PROTOCOL ||
      typeof payload.keyProviderId !== "string" || payload.keyProviderId.length === 0 ||
      typeof payload.keyId !== "string" || !ASCII_ID.test(payload.keyId) ||
      !safePositive(payload.keyProviderKeySetVersion) ||
      typeof payload.challenge !== "string" || !HEX_32.test(payload.challenge) ||
      typeof payload.chainId !== "string" || payload.chainId.length === 0 ||
      typeof payload.validatorPublicKey !== "string" || !HEX_32.test(payload.validatorPublicKey) ||
      typeof payload.signerInstanceId !== "string" || payload.signerInstanceId.length === 0 ||
      typeof payload.ownerId !== "string" || payload.ownerId.length === 0 ||
      !safePositive(payload.activeOwnerEpoch) || !safePositive(payload.activeFenceEpoch) ||
      typeof payload.operationId !== "string" || !HEX_32.test(payload.operationId) ||
      typeof payload.requestDigest !== "string" || !HEX_32.test(payload.requestDigest) ||
      !safePositive(payload.providerSequence) ||
      typeof payload.fenceEnforced !== "boolean" || typeof payload.idempotencyEnforced !== "boolean" ||
      typeof payload.attestationDigest !== "string" || !HEX_32.test(payload.attestationDigest)) {
    fail("WITNESS_V2_PROVIDER_SCHEMA_INVALID");
  }
  if (digestPayload(payload) !== payload.attestationDigest) fail("WITNESS_V2_PROVIDER_DIGEST_MISMATCH");
  if (!trustPolicy || !safePositive(trustPolicy.version) || !Array.isArray(trustPolicy.keys) ||
      payload.keyProviderKeySetVersion !== trustPolicy.version) {
    fail("WITNESS_V2_PROVIDER_TRUST_POLICY_INVALID");
  }
  const matching = trustPolicy.keys.filter((key) => key?.keyId === payload.keyId);
  if (matching.length !== 1 || typeof matching[0].publicKeyHex !== "string" ||
      !/^[0-9a-f]{64}$/.test(matching[0].publicKeyHex) ||
      (matching[0].revoked !== undefined && typeof matching[0].revoked !== "boolean")) {
    fail("WITNESS_V2_PROVIDER_KEY_NOT_TRUSTED");
  }
  if (matching[0].revoked === true) fail("WITNESS_V2_PROVIDER_KEY_REVOKED");
  if (typeof signatureHex !== "string" || !HEX_64.test(signatureHex)) fail("WITNESS_V2_PROVIDER_SIGNATURE_INVALID");
  const valid = verify(null, Buffer.concat([DOMAIN, canonicalizeWitnessV2Value(payload)]),
    rawEd25519PublicKey(matching[0].publicKeyHex), Buffer.from(signatureHex, "hex"));
  if (!valid) fail("WITNESS_V2_PROVIDER_SIGNATURE_INVALID");

  const fields = ["keyProviderId", "challenge", "chainId", "validatorPublicKey", "signerInstanceId",
    "ownerId", "activeOwnerEpoch", "activeFenceEpoch", "operationId", "requestDigest"];
  if (!expected || typeof expected !== "object") fail("WITNESS_V2_PROVIDER_EXPECTED_CONTEXT_REQUIRED");
  for (const field of fields) {
    if (!Object.hasOwn(expected, field) || payload[field] !== expected[field]) {
      fail(field === "challenge" ? "WITNESS_V2_CHALLENGE_MISMATCH" :
        field === "activeOwnerEpoch" ? "WITNESS_V2_OWNER_EPOCH_MISMATCH" :
        field === "activeFenceEpoch" ? "WITNESS_V2_FENCE_EPOCH_MISMATCH" :
        "WITNESS_V2_PROVIDER_CONTEXT_MISMATCH");
    }
  }
  if (!safeNonNegative(expected.lastProviderSequence) || payload.providerSequence <= expected.lastProviderSequence) {
    fail("WITNESS_V2_PROVIDER_SEQUENCE_ROLLBACK");
  }
  if (payload.fenceEnforced !== true) fail("WITNESS_V2_FENCE_NOT_ENFORCED");
  if (payload.idempotencyEnforced !== true) fail("WITNESS_V2_IDEMPOTENCY_NOT_ENFORCED");
  return Object.freeze({
    payload: Object.freeze({ ...payload }),
    attestationDigest: payload.attestationDigest,
    providerSequence: payload.providerSequence,
    keyProviderKeySetVersion: trustPolicy.version,
  });
}
