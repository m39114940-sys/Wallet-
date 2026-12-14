// Strict adapter for an operation-bound remote/HSM signing provider.
// This validates the provider boundary; it does not implement durable idempotency,
// fencing, or hardware custody. Those guarantees must be enforced by the provider itself.
import { sha256Hex, verifyText } from "../chain/crypto.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const OPERATION_KEYS = [
  "chainId", "fenceEpoch", "keyId", "message", "messageDigest",
  "operationId", "signerInstanceId", "validatorPublicKey",
];
const STATUS_KEYS = [
  "chainId", "fenceEpoch", "keyId", "messageDigest",
  "operationId", "signerInstanceId", "status", "validatorPublicKey",
];
const SIGNED_KEYS = [...STATUS_KEYS, "signature"];

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactPlainRecord(value, keys, code) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Object.getOwnPropertySymbols(value).length !== 0) fail(code);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.keys(descriptors).sort().join("|") !== [...keys].sort().join("|")) fail(code);
  for (const descriptor of Object.values(descriptors)) {
    if (!descriptor.enumerable || !("value" in descriptor)) fail(code);
  }
  return value;
}

// Resolve methods from own or prototype data descriptors without invoking getters.
// This permits ordinary class-based SDK clients while rejecting accessor-backed APIs.
function readProviderMethod(provider, name) {
  let current = provider;
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) {
      if (!("value" in descriptor) || typeof descriptor.value !== "function") {
        throw new TypeError("provider methods must be data properties");
      }
      return descriptor.value;
    }
    current = Object.getPrototypeOf(current);
  }
  throw new TypeError("an operation-bound provider with signOnce/getOperationStatus is required");
}

function validateOperation(input, identity) {
  exactPlainRecord(input, OPERATION_KEYS, "WITNESS_V2_KEY_OPERATION_INVALID");
  if (!ID.test(input.chainId ?? "") || input.chainId !== identity.chainId ||
      !HASH.test(input.validatorPublicKey ?? "") || input.validatorPublicKey !== identity.validatorPublicKey ||
      !ID.test(input.signerInstanceId ?? "") || input.signerInstanceId !== identity.signerInstanceId ||
      !ID.test(input.keyId ?? "") || input.keyId !== identity.keyId ||
      !HASH.test(input.operationId ?? "") ||
      !Number.isSafeInteger(input.fenceEpoch) || input.fenceEpoch < 1 ||
      typeof input.message !== "string" || input.message.length === 0 ||
      !HASH.test(input.messageDigest ?? "") ||
      sha256Hex(input.message) !== input.messageDigest) {
    fail("WITNESS_V2_KEY_OPERATION_INVALID");
  }
  return Object.freeze({
    chainId: input.chainId,
    validatorPublicKey: input.validatorPublicKey,
    signerInstanceId: input.signerInstanceId,
    operationId: input.operationId,
    fenceEpoch: input.fenceEpoch,
    keyId: input.keyId,
    messageDigest: input.messageDigest,
    message: input.message,
  });
}

function validateStatusRecord(record, operation) {
  // Inspect the own data descriptor before reading status. Accessing record.status
  // first would execute an attacker-controlled getter before schema validation.
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.getPrototypeOf(record) !== Object.prototype) {
    fail("WITNESS_V2_KEY_STATUS_INVALID");
  }
  const statusDescriptor = Object.getOwnPropertyDescriptor(record, "status");
  if (!statusDescriptor || !statusDescriptor.enumerable || !("value" in statusDescriptor)) {
    fail("WITNESS_V2_KEY_STATUS_INVALID");
  }
  const status = statusDescriptor.value;
  exactPlainRecord(
    record,
    status === "SIGNED" ? SIGNED_KEYS : STATUS_KEYS,
    "WITNESS_V2_KEY_STATUS_INVALID",
  );
  for (const key of ["chainId", "validatorPublicKey", "signerInstanceId", "operationId", "fenceEpoch", "keyId", "messageDigest"]) {
    if (record[key] !== operation[key]) fail("WITNESS_V2_KEY_STATUS_BINDING_MISMATCH");
  }
  if (!["NOT_FOUND", "PENDING", "SIGNED"].includes(status)) {
    fail("WITNESS_V2_KEY_STATUS_INVALID");
  }
  if (status !== "SIGNED") return Object.freeze({ ...record });
  if (!SIGNATURE.test(record.signature ?? "")) fail("WITNESS_V2_KEY_SIGNATURE_INVALID");
  return record;
}

async function validateSignedRecord(record, operation) {
  const validated = validateStatusRecord(record, operation);
  if (validated.status !== "SIGNED" ||
      !(await verifyText(operation.validatorPublicKey, operation.message, validated.signature))) {
    fail("WITNESS_V2_KEY_SIGNATURE_INVALID");
  }
  return Object.freeze({ ...validated });
}

export function createWitnessV2KeyProvider({ provider, chainId, validatorPublicKey, signerInstanceId, keyId }) {
  const identity = Object.freeze({ chainId, validatorPublicKey, signerInstanceId, keyId });
  if (!ID.test(chainId ?? "") || !HASH.test(validatorPublicKey ?? "") ||
      !ID.test(signerInstanceId ?? "") || !ID.test(keyId ?? "") || !provider ||
      typeof provider !== "object" || Array.isArray(provider)) {
    throw new TypeError("an operation-bound provider with a pinned key identity is required");
  }

  // Never read provider.publicKey or provider methods through ordinary property
  // access: a hostile SDK wrapper could execute getters during adapter creation.
  const publicKeyDescriptor = Object.getOwnPropertyDescriptor(provider, "publicKey");
  if (!publicKeyDescriptor || !("value" in publicKeyDescriptor) ||
      publicKeyDescriptor.value !== validatorPublicKey) {
    throw new TypeError("provider must expose the pinned publicKey as an own data property");
  }
  const signOnce = readProviderMethod(provider, "signOnce");
  const getOperationStatus = readProviderMethod(provider, "getOperationStatus");

  return Object.freeze({
    async signOnce(input) {
      const operation = validateOperation(input, identity);
      // A timeout is deliberately propagated as an unknown outcome. Never retry
      // with a new ID or fall back to signMessage().
      const result = await signOnce.call(provider, operation);
      return validateSignedRecord(result, operation);
    },
    async getOperationStatus(input) {
      const operation = validateOperation(input, identity);
      const status = await getOperationStatus.call(provider, operation);
      const validated = validateStatusRecord(status, operation);
      if (validated.status !== "SIGNED") return validated;
      return validateSignedRecord(validated, operation);
    },
  });
}
