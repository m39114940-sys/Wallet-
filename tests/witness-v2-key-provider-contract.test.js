import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWitnessV2KeyProvider } from "../node/witness-v2-key-provider-contract.js";

const identity = {
  chainId: "snn-test",
  validatorPublicKey: "a".repeat(64),
  signerInstanceId: "signer-1",
  keyId: "validator-key-1",
};
const message = "SNN-VOTE-v1|snn-test|prevote|1|0|NIL";
const operation = {
  ...identity,
  operationId: "b".repeat(64),
  fenceEpoch: 7,
  message,
  messageDigest: createHash("sha256").update(message).digest("hex"),
};

test("rejects a legacy signMessage-only provider", () => {
  assert.throws(() => createWitnessV2KeyProvider({
    ...identity,
    provider: { publicKey: identity.validatorPublicKey, signMessage: async () => "0".repeat(128) },
  }), /operation-bound provider/);
});

test("rejects mismatched chain, signer, digest, and stale fence before provider call", async () => {
  let calls = 0;
  const adapter = createWitnessV2KeyProvider({
    ...identity,
    provider: {
      publicKey: identity.validatorPublicKey,
      async signOnce() { calls += 1; return {}; },
      async getOperationStatus() { calls += 1; return {}; },
    },
  });
  await assert.rejects(adapter.signOnce({ ...operation, chainId: "other" }), { code: "WITNESS_V2_KEY_OPERATION_INVALID" });
  await assert.rejects(adapter.signOnce({ ...operation, signerInstanceId: "other" }), { code: "WITNESS_V2_KEY_OPERATION_INVALID" });
  await assert.rejects(adapter.signOnce({ ...operation, messageDigest: "c".repeat(64) }), { code: "WITNESS_V2_KEY_OPERATION_INVALID" });
  await assert.rejects(adapter.signOnce({ ...operation, fenceEpoch: 0 }), { code: "WITNESS_V2_KEY_OPERATION_INVALID" });
  await assert.rejects(adapter.signOnce({ ...operation, keyId: "other-key" }), { code: "WITNESS_V2_KEY_OPERATION_INVALID" });
  assert.equal(calls, 0);
});

test("does not fall back or retry when the provider outcome is unknown", async () => {
  let calls = 0;
  let legacyCalls = 0;
  const adapter = createWitnessV2KeyProvider({
    ...identity,
    provider: {
      publicKey: identity.validatorPublicKey,
      async signOnce() { calls += 1; const error = new Error("timeout"); error.code = "ETIMEDOUT"; throw error; },
      async getOperationStatus() { return { status: "NOT_FOUND" }; },
      async signMessage() { legacyCalls += 1; },
    },
  });
  await assert.rejects(adapter.signOnce(operation), { code: "ETIMEDOUT" });
  assert.equal(calls, 1);
  assert.equal(legacyCalls, 0);
});

test("rejects provider status bound to another operation", async () => {
  const adapter = createWitnessV2KeyProvider({
    ...identity,
    provider: {
      publicKey: identity.validatorPublicKey,
      async signOnce() { return {}; },
      async getOperationStatus() {
        return {
          chainId: operation.chainId,
          validatorPublicKey: operation.validatorPublicKey,
          signerInstanceId: operation.signerInstanceId,
          operationId: "d".repeat(64),
          fenceEpoch: operation.fenceEpoch,
          keyId: operation.keyId,
          messageDigest: operation.messageDigest,
          status: "NOT_FOUND",
        };
      },
    },
  });
  await assert.rejects(adapter.getOperationStatus(operation), { code: "WITNESS_V2_KEY_STATUS_BINDING_MISMATCH" });
});

test("rejects hidden/accessor fields in provider responses", async () => {
  const adapter = createWitnessV2KeyProvider({
    ...identity,
    provider: {
      publicKey: identity.validatorPublicKey,
      async signOnce() {
        const response = {
          chainId: operation.chainId,
          validatorPublicKey: operation.validatorPublicKey,
          operationId: operation.operationId,
          fenceEpoch: operation.fenceEpoch,
          keyId: operation.keyId,
          messageDigest: operation.messageDigest,
          status: "NOT_FOUND",
        };
        Object.defineProperty(response, "extra", { enumerable: false, value: true });
        return response;
      },
      async getOperationStatus() { return {}; },
    },
  });
  await assert.rejects(adapter.signOnce(operation), { code: "WITNESS_V2_KEY_STATUS_INVALID" });
});

test("rejects signature bytes that do not verify for the pinned key and message", async () => {
  const adapter = createWitnessV2KeyProvider({
    ...identity,
    provider: {
      publicKey: identity.validatorPublicKey,
      async signOnce() {
        return {
          chainId: operation.chainId,
          validatorPublicKey: operation.validatorPublicKey,
          signerInstanceId: operation.signerInstanceId,
          operationId: operation.operationId,
          fenceEpoch: operation.fenceEpoch,
          keyId: operation.keyId,
          messageDigest: operation.messageDigest,
          status: "SIGNED",
          signature: "0".repeat(128),
        };
      },
      async getOperationStatus() { return {}; },
    },
  });
  await assert.rejects(adapter.signOnce(operation), { code: "WITNESS_V2_KEY_SIGNATURE_INVALID" });
});


test("rejects an accessor-backed status without executing the getter", async () => {
  let getterExecuted = false;
  const adapter = createWitnessV2KeyProvider({
    ...identity,
    provider: {
      publicKey: identity.validatorPublicKey,
      async signOnce() {
        const response = {
          chainId: operation.chainId,
          validatorPublicKey: operation.validatorPublicKey,
          signerInstanceId: operation.signerInstanceId,
          operationId: operation.operationId,
          fenceEpoch: operation.fenceEpoch,
          keyId: operation.keyId,
          messageDigest: operation.messageDigest,
        };
        Object.defineProperty(response, "status", {
          enumerable: true,
          get() {
            getterExecuted = true;
            throw new Error("untrusted status getter executed");
          },
        });
        return response;
      },
      async getOperationStatus() { return {}; },
    },
  });
  await assert.rejects(adapter.signOnce(operation), { code: "WITNESS_V2_KEY_STATUS_INVALID" });
  assert.equal(getterExecuted, false);
});


test("rejects accessor-backed provider identity and methods without executing getters", () => {
  let publicKeyGetter = false;
  const publicKeyProvider = {
    get publicKey() { publicKeyGetter = true; return identity.validatorPublicKey; },
    async signOnce() {},
    async getOperationStatus() {},
  };
  assert.throws(() => createWitnessV2KeyProvider({ ...identity, provider: publicKeyProvider }), /pinned publicKey/);
  assert.equal(publicKeyGetter, false);

  let methodGetter = false;
  const methodProvider = { publicKey: identity.validatorPublicKey };
  Object.defineProperty(methodProvider, "signOnce", {
    enumerable: true,
    get() { methodGetter = true; return async () => ({}); },
  });
  methodProvider.getOperationStatus = async () => ({});
  assert.throws(() => createWitnessV2KeyProvider({ ...identity, provider: methodProvider }), /methods must be data properties/);
  assert.equal(methodGetter, false);
});

test("supports class-based providers with prototype data methods", async () => {
  class Provider {
    constructor() { this.publicKey = identity.validatorPublicKey; }
    async signOnce() { return { chainId: operation.chainId, validatorPublicKey: operation.validatorPublicKey, signerInstanceId: operation.signerInstanceId, operationId: operation.operationId, fenceEpoch: operation.fenceEpoch, keyId: operation.keyId, messageDigest: operation.messageDigest, status: "NOT_FOUND" }; }
    async getOperationStatus() { return { chainId: operation.chainId, validatorPublicKey: operation.validatorPublicKey, signerInstanceId: operation.signerInstanceId, operationId: operation.operationId, fenceEpoch: operation.fenceEpoch, keyId: operation.keyId, messageDigest: operation.messageDigest, status: "NOT_FOUND" }; }
  }
  const adapter = createWitnessV2KeyProvider({ ...identity, provider: new Provider() });
  const result = await adapter.getOperationStatus(operation);
  assert.equal(result.status, "NOT_FOUND");
});
