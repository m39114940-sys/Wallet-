// Authenticated encryption for sensitive validator records at rest.
// The 256-bit data-encryption key must come from an external KMS/HSM or secret
// manager. This module never generates, persists, logs, or derives that key.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { TextDecoder } from "node:util";

const ALGORITHM = "aes-256-gcm";
const VERSION = 1;
const MAX_PLAINTEXT_BYTES = 1_048_576;
// Bound encoded input before Buffer.from() so an untrusted envelope cannot
// force an arbitrarily large allocation before the decoded-size check.
const MAX_CIPHERTEXT_BASE64URL_CHARS = Math.ceil(MAX_PLAINTEXT_BYTES * 4 / 3);
const NONCE_BASE64URL_CHARS = 16; // 12 bytes, unpadded base64url.
const AUTH_TAG_BASE64URL_CHARS = 22; // 16 bytes, unpadded base64url.
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]*$/;
const ENVELOPE_KEYS = [
  "version", "algorithm", "keyId", "chainId", "validatorId",
  "recordType", "schemaVersion", "nonce", "ciphertext", "authTag",
];

export class ValidatorDataEncryptionError extends Error {
  constructor(code) {
    super(code);
    this.name = "ValidatorDataEncryptionError";
    this.code = code;
  }
}

function fail(code) {
  throw new ValidatorDataEncryptionError(code);
}

function validateContext(context) {
  const keys = ["chainId", "validatorId", "recordType", "schemaVersion"];
  if (!context || typeof context !== "object" || Array.isArray(context) ||
      Object.keys(context).sort().join("|") !== keys.slice().sort().join("|") ||
      !ID.test(context.chainId ?? "") ||
      !ID.test(context.validatorId ?? "") ||
      !ID.test(context.recordType ?? "") ||
      !Number.isSafeInteger(context.schemaVersion) || context.schemaVersion < 1) {
    fail("VALIDATOR_DATA_CONTEXT_INVALID");
  }
}

function validateKey(key, keyId) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    fail("VALIDATOR_DATA_KEY_MUST_BE_32_BYTES");
  }
  if (typeof keyId !== "string" || !ID.test(keyId)) {
    fail("VALIDATOR_DATA_KEY_ID_INVALID");
  }
}

function aadFor(context, keyId) {
  // Fixed-order, length-delimited JSON prevents ambiguous context concatenation.
  return Buffer.from(JSON.stringify([
    "SNN-VALIDATOR-DATA", VERSION, ALGORITHM, keyId,
    context.chainId, context.validatorId, context.recordType, context.schemaVersion,
  ]), "utf8");
}

function decodeCanonicalBase64Url(value, field, maxEncodedLength, exactEncodedLength = null) {
  if (typeof value !== "string" || !BASE64URL.test(value)) {
    fail("VALIDATOR_DATA_ENVELOPE_FIELD_INVALID:" + field);
  }
  // Check encoded length before decoding to prevent attacker-controlled
  // allocations. Fixed-size GCM fields are rejected before decoding as well.
  if (value.length > maxEncodedLength ||
      (exactEncodedLength !== null && value.length !== exactEncodedLength)) {
    fail("VALIDATOR_DATA_ENVELOPE_LENGTH_INVALID");
  }
  const decoded = Buffer.from(value, "base64url");
  if (decoded.toString("base64url") !== value) {
    fail("VALIDATOR_DATA_ENVELOPE_ENCODING_INVALID:" + field);
  }
  return decoded;
}

function validateEnvelope(envelope, context, keyId) {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
      Object.keys(envelope).sort().join("|") !== ENVELOPE_KEYS.slice().sort().join("|") ||
      envelope.version !== VERSION || envelope.algorithm !== ALGORITHM ||
      envelope.keyId !== keyId ||
      envelope.chainId !== context.chainId ||
      envelope.validatorId !== context.validatorId ||
      envelope.recordType !== context.recordType ||
      envelope.schemaVersion !== context.schemaVersion) {
    fail("VALIDATOR_DATA_ENVELOPE_CONTEXT_MISMATCH");
  }
  const nonce = decodeCanonicalBase64Url(
    envelope.nonce, "nonce", NONCE_BASE64URL_CHARS, NONCE_BASE64URL_CHARS,
  );
  const ciphertext = decodeCanonicalBase64Url(
    envelope.ciphertext, "ciphertext", MAX_CIPHERTEXT_BASE64URL_CHARS,
  );
  const authTag = decodeCanonicalBase64Url(
    envelope.authTag, "authTag", AUTH_TAG_BASE64URL_CHARS, AUTH_TAG_BASE64URL_CHARS,
  );
  if (nonce.length !== 12 || authTag.length !== 16 ||
      ciphertext.length > MAX_PLAINTEXT_BYTES) {
    fail("VALIDATOR_DATA_ENVELOPE_LENGTH_INVALID");
  }
  return { nonce, ciphertext, authTag };
}

/**
 * Encrypt a UTF-8 validator record using AES-256-GCM.
 * Context is authenticated as AAD, so ciphertext cannot be moved to another
 * chain, validator, record type, schema version, or key identifier.
 */
export function encryptValidatorData({ plaintext, key, keyId, context }) {
  validateContext(context);
  validateKey(key, keyId);
  if (typeof plaintext !== "string") fail("VALIDATOR_DATA_PLAINTEXT_INVALID");
  const input = Buffer.from(plaintext, "utf8");
  if (input.length > MAX_PLAINTEXT_BYTES) fail("VALIDATOR_DATA_PLAINTEXT_TOO_LARGE");

  const nonce = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: 16 });
  cipher.setAAD(aadFor(context, keyId));
  const ciphertext = Buffer.concat([cipher.update(input), cipher.final()]);
  return Object.freeze({
    version: VERSION,
    algorithm: ALGORITHM,
    keyId,
    chainId: context.chainId,
    validatorId: context.validatorId,
    recordType: context.recordType,
    schemaVersion: context.schemaVersion,
    nonce: nonce.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    authTag: cipher.getAuthTag().toString("base64url"),
  });
}

/**
 * Decrypt only when the caller supplies the same external key and exact context.
 * Authentication failure is fail-closed; no plaintext is returned.
 */
export function decryptValidatorData({ envelope, key, keyId, context }) {
  validateContext(context);
  validateKey(key, keyId);
  const { nonce, ciphertext, authTag } = validateEnvelope(envelope, context, keyId);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: 16 });
    decipher.setAAD(aadFor(context, keyId));
    decipher.setAuthTag(authTag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plaintext.length > MAX_PLAINTEXT_BYTES) fail("VALIDATOR_DATA_PLAINTEXT_TOO_LARGE");
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } catch (error) {
    if (error instanceof ValidatorDataEncryptionError) throw error;
    fail("VALIDATOR_DATA_AUTHENTICATION_FAILED");
  }
}
