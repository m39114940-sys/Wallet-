import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  decryptValidatorData,
  encryptValidatorData,
} from "../node/validator-data-encryption.js";

const key = randomBytes(32);
const keyId = "kms-validator-data-v1";
const context = {
  chainId: "snn-testnet",
  validatorId: "validator-42",
  recordType: "operator-profile",
  schemaVersion: 1,
};
const plaintext = JSON.stringify({
  contactReference: "vault://operators/42/contact",
  endpoint: "https://validator.example.invalid",
  recoveryPolicy: "two-person-approval",
});

function encrypt(overrides = {}) {
  return encryptValidatorData({
    plaintext,
    key,
    keyId,
    context,
    ...overrides,
  });
}

test("AES-256-GCM round-trips validator data with authenticated context", () => {
  const envelope = encrypt();
  assert.equal(envelope.algorithm, "aes-256-gcm");
  assert.equal(envelope.version, 1);
  assert.equal(decryptValidatorData({ envelope, key, keyId, context }), plaintext);
  assert.notEqual(envelope.ciphertext, Buffer.from(plaintext).toString("base64url"));
});

test("fresh encryption uses a new nonce and ciphertext", () => {
  const first = encrypt();
  const second = encrypt();
  assert.notEqual(first.nonce, second.nonce);
  assert.notEqual(first.ciphertext, second.ciphertext);
});

test("ciphertext cannot be moved to another validator or chain", () => {
  const envelope = encrypt();
  assert.throws(() => decryptValidatorData({
    envelope,
    key,
    keyId,
    context: { ...context, validatorId: "validator-43" },
  }), /VALIDATOR_DATA_ENVELOPE_CONTEXT_MISMATCH/);
  assert.throws(() => decryptValidatorData({
    envelope,
    key,
    keyId,
    context: { ...context, chainId: "snn-mainnet" },
  }), /VALIDATOR_DATA_ENVELOPE_CONTEXT_MISMATCH/);
});

test("wrong key, wrong key identifier, and modified ciphertext fail closed", () => {
  const envelope = encrypt();
  assert.throws(() => decryptValidatorData({
    envelope, key: randomBytes(32), keyId, context,
  }), /VALIDATOR_DATA_AUTHENTICATION_FAILED/);
  assert.throws(() => decryptValidatorData({
    envelope, key, keyId: "rotated-key-v2", context,
  }), /VALIDATOR_DATA_ENVELOPE_CONTEXT_MISMATCH/);
  const changed = {
    ...envelope,
    ciphertext: (envelope.ciphertext[0] === "A" ? "B" : "A") + envelope.ciphertext.slice(1),
  };
  assert.throws(() => decryptValidatorData({
    envelope: changed, key, keyId, context,
  }), /VALIDATOR_DATA_AUTHENTICATION_FAILED/);
});

test("modified authentication tag and metadata are rejected", () => {
  const envelope = encrypt();
  const changedTag = {
    ...envelope,
    authTag: (envelope.authTag[0] === "A" ? "B" : "A") + envelope.authTag.slice(1),
  };
  assert.throws(() => decryptValidatorData({
    envelope: changedTag, key, keyId, context,
  }), /VALIDATOR_DATA_AUTHENTICATION_FAILED/);
  assert.throws(() => decryptValidatorData({
    envelope: { ...envelope, schemaVersion: 2 }, key, keyId, context,
  }), /VALIDATOR_DATA_ENVELOPE_CONTEXT_MISMATCH/);
});

test("rejects malformed keys, contexts, envelopes, and oversized plaintext", () => {
  assert.throws(() => encryptValidatorData({
    plaintext, key: randomBytes(16), keyId, context,
  }), /VALIDATOR_DATA_KEY_MUST_BE_32_BYTES/);
  assert.throws(() => encryptValidatorData({
    plaintext, key, keyId, context: { ...context, schemaVersion: 0 },
  }), /VALIDATOR_DATA_CONTEXT_INVALID/);
  assert.throws(() => encryptValidatorData({
    plaintext: "x".repeat(1_048_577), key, keyId, context,
  }), /VALIDATOR_DATA_PLAINTEXT_TOO_LARGE/);
  assert.throws(() => decryptValidatorData({
    envelope: { ...encrypt(), unexpected: true }, key, keyId, context,
  }), /VALIDATOR_DATA_ENVELOPE_CONTEXT_MISMATCH/);
});

test("rejects oversized encoded ciphertext before decoding", () => {
  const envelope = encrypt();
  const oversizedCiphertext = {
    ...envelope,
    ciphertext: "A".repeat(1_398_103),
  };
  assert.throws(() => decryptValidatorData({
    envelope: oversizedCiphertext, key, keyId, context,
  }), /VALIDATOR_DATA_ENVELOPE_LENGTH_INVALID/);
});

test("rejects oversized fixed-size nonce and authentication tag before decoding", () => {
  const envelope = encrypt();
  assert.throws(() => decryptValidatorData({
    envelope: { ...envelope, nonce: "A".repeat(17) }, key, keyId, context,
  }), /VALIDATOR_DATA_ENVELOPE_LENGTH_INVALID/);
  assert.throws(() => decryptValidatorData({
    envelope: { ...envelope, authTag: "A".repeat(23) }, key, keyId, context,
  }), /VALIDATOR_DATA_ENVELOPE_LENGTH_INVALID/);
});


test("accepts the exact maximum plaintext and encoded ciphertext boundary", () => {
  const maximumPlaintext = "x".repeat(1_048_576);
  const envelope = encrypt({ plaintext: maximumPlaintext });
  assert.equal(envelope.ciphertext.length, 1_398_102);
  assert.equal(
    decryptValidatorData({ envelope, key, keyId, context }),
    maximumPlaintext,
  );
});
