import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson } from "../chain/crypto.js";
import { createWitnessMonotonicAnchor } from "../node/witness-monotonic-anchor-contract.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const receiptPublicKey = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
const identity = { anchorId: "anchor-east", chainId: "snn-test", keyId: "validator-key", namespace: "witness/key-1", receiptPublicKey };
const zero = "0".repeat(64);
const one = "1".repeat(64);
const two = "2".repeat(64);
const op = "a".repeat(64);
const domain = "SNN-WITNESS-MONOTONIC-ANCHOR-RECEIPT-v1";

function signed(payload) {
  const message = domain + "|" + canonicalJson(payload);
  return { ...payload, signature: sign(null, Buffer.from(message), privateKey).toString("hex") };
}
function readReceipt(sequence, stateDigest) {
  return signed({ anchorId: identity.anchorId, chainId: identity.chainId, keyId: identity.keyId,
    namespace: identity.namespace, sequence, stateDigest });
}
function casReceipt({ sequence, stateDigest, previousSequence, previousDigest, operationId = op, fenceEpoch = 4, status = "APPLIED" }) {
  return signed({ anchorId: identity.anchorId, chainId: identity.chainId, keyId: identity.keyId,
    namespace: identity.namespace, sequence, stateDigest, previousSequence, previousDigest,
    operationId, fenceEpoch, status });
}

test("accepts authenticated read and a correctly bound monotonic CAS receipt", async () => {
  let current = readReceipt(0, zero);
  const anchor = {
    // The read API always returns the read-receipt schema, even when the last
    // state transition was acknowledged by a richer CAS receipt.
    async read() { return readReceipt(current.sequence, current.stateDigest); },
    async compareAndSwap(input) {
      assert.equal(input.expectedSequence, 0);
      assert.equal(input.expectedDigest, zero);
      assert.equal(input.nextSequence, 1);
      assert.equal(input.nextDigest, one);
      current = casReceipt({ sequence: 1, stateDigest: one, previousSequence: 0, previousDigest: zero,
        operationId: input.operationId, fenceEpoch: input.fenceEpoch });
      return current;
    },
  };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  assert.equal((await client.read()).sequence, 0);
  assert.equal((await client.compareAndSwap({ expectedSequence: 0, expectedDigest: zero,
    nextDigest: one, operationId: op, fenceEpoch: 4 })).status, "APPLIED");
  assert.equal((await client.read()).stateDigest, one);
});

test("rejects unsigned or altered anchor receipts", async () => {
  const anchor = { async read() { return { ...readReceipt(0, zero), stateDigest: one }; },
    async compareAndSwap() { throw new Error("unused"); } };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await assert.rejects(client.read(), { code: "WITNESS_ANCHOR_RECEIPT_INVALID" });
});

test("rejects rollback and same-sequence equivocation during one client lifetime", async () => {
  let current = readReceipt(5, one);
  const anchor = { async read() { return current; }, async compareAndSwap() { throw new Error("unused"); } };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await client.read();
  current = readReceipt(4, zero);
  await assert.rejects(client.read(), { code: "WITNESS_ANCHOR_ROLLBACK_OR_EQUIVOCATION" });
  current = readReceipt(5, two);
  await assert.rejects(client.read(), { code: "WITNESS_ANCHOR_ROLLBACK_OR_EQUIVOCATION" });
});

test("rejects stale CAS requests against the highest observed checkpoint", async () => {
  const anchor = { async read() { return readReceipt(3, one); }, async compareAndSwap() { throw new Error("must not call provider"); } };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await client.read();
  await assert.rejects(client.compareAndSwap({ expectedSequence: 2, expectedDigest: zero,
    nextDigest: two, operationId: op, fenceEpoch: 4 }), { code: "WITNESS_ANCHOR_STALE_CAS" });
});

test("rejects a CAS receipt for a different operation or fence", async () => {
  const anchor = {
    async read() { return readReceipt(0, zero); },
    async compareAndSwap() { return casReceipt({ sequence: 1, stateDigest: one,
      previousSequence: 0, previousDigest: zero, operationId: "b".repeat(64), fenceEpoch: 4 }); },
  };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await assert.rejects(client.compareAndSwap({ expectedSequence: 0, expectedDigest: zero,
    nextDigest: one, operationId: op, fenceEpoch: 4 }), { code: "WITNESS_ANCHOR_CAS_RECEIPT_INVALID" });
});

test("rejects malformed CAS input before calling the anchor", async () => {
  let calls = 0;
  const anchor = { async read() { return readReceipt(0, zero); }, async compareAndSwap() { calls += 1; } };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await assert.rejects(client.compareAndSwap({ expectedSequence: -1, expectedDigest: zero,
    nextDigest: one, operationId: op, fenceEpoch: 4 }), { code: "WITNESS_ANCHOR_CAS_INPUT_INVALID" });
  assert.equal(calls, 0);
});

test("rejects sequence overflow before calling the external anchor", async () => {
  let calls = 0;
  const anchor = { async read() { return readReceipt(0, zero); }, async compareAndSwap() { calls += 1; } };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await assert.rejects(client.compareAndSwap({ expectedSequence: Number.MAX_SAFE_INTEGER,
    expectedDigest: zero, nextDigest: one, operationId: op, fenceEpoch: 4 }),
    { code: "WITNESS_ANCHOR_CAS_INPUT_INVALID" });
  assert.equal(calls, 0);
});

test("rejects signed CAS receipts with malformed predecessor metadata", async () => {
  const anchor = {
    async read() { return readReceipt(0, zero); },
    async compareAndSwap() {
      return signed({ anchorId: identity.anchorId, chainId: identity.chainId, keyId: identity.keyId,
        namespace: identity.namespace, sequence: 1, stateDigest: one,
        previousSequence: -1, previousDigest: "bad", operationId: op,
        fenceEpoch: 4, status: "APPLIED" });
    },
  };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await assert.rejects(client.compareAndSwap({ expectedSequence: 0, expectedDigest: zero,
    nextDigest: one, operationId: op, fenceEpoch: 4 }), { code: "WITNESS_ANCHOR_RECEIPT_INVALID" });
});

test("rejects CAS receipts whose predecessor sequence contradicts the resulting state", async () => {
  const anchor = {
    async read() { return readReceipt(0, zero); },
    async compareAndSwap() {
      return casReceipt({ sequence: 1, stateDigest: one, previousSequence: 1,
        previousDigest: zero, operationId: op, fenceEpoch: 4 });
    },
  };
  const client = createWitnessMonotonicAnchor({ anchor, ...identity });
  await assert.rejects(client.compareAndSwap({ expectedSequence: 0, expectedDigest: zero,
    nextDigest: one, operationId: op, fenceEpoch: 4 }), { code: "WITNESS_ANCHOR_CAS_RECEIPT_INVALID" });
});
