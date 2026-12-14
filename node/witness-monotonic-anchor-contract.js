// Authenticated monotonic-checkpoint adapter for an independently operated anchor.
// This adapter verifies signed receipts and monotonic observations. It cannot make an
// untrusted database atomic or rollback-resistant; those are provider obligations.
import { canonicalJson, verifyText } from "../chain/crypto.js";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const NAMESPACE = /^[A-Za-z0-9._:/-]{1,128}$/;
const READ_KEYS = ["anchorId", "chainId", "keyId", "namespace", "sequence", "stateDigest", "signature"];
const CAS_KEYS = [
  "anchorId", "chainId", "keyId", "namespace", "sequence", "stateDigest",
  "previousSequence", "previousDigest", "operationId", "fenceEpoch", "status", "signature",
];
const DOMAIN = "SNN-WITNESS-MONOTONIC-ANCHOR-RECEIPT-v1";

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactRecord(value, keys, code) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype ||
      Object.getOwnPropertySymbols(value).length !== 0) fail(code);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if ([...Object.keys(descriptors)].sort().join("|") !== [...keys].sort().join("|")) fail(code);
  for (const descriptor of Object.values(descriptors)) {
    if (!descriptor.enumerable || !("value" in descriptor)) fail(code);
  }
  return value;
}

function readAnchorMethod(anchor, name) {
  let current = anchor;
  while (current !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(current, name);
    if (descriptor) {
      if (!("value" in descriptor) || typeof descriptor.value !== "function") {
        throw new TypeError("anchor methods must be data properties");
      }
      return descriptor.value;
    }
    current = Object.getPrototypeOf(current);
  }
  throw new TypeError("an authenticated monotonic anchor with read and compareAndSwap is required");
}

function unsignedPayload(record) {
  const { signature, ...payload } = record;
  return DOMAIN + "|" + canonicalJson(payload);
}

async function verifyReceipt(record, keys, identity) {
  exactRecord(record, keys, "WITNESS_ANCHOR_RECEIPT_INVALID");
  const isCas = keys === CAS_KEYS;
  const casFieldsInvalid = isCas && (
    !Number.isSafeInteger(record.previousSequence) || record.previousSequence < 0 ||
    !HASH.test(record.previousDigest ?? "") ||
    !HASH.test(record.operationId ?? "") ||
    !Number.isSafeInteger(record.fenceEpoch) || record.fenceEpoch < 1 ||
    !["APPLIED", "CONFLICT"].includes(record.status)
  );
  if (record.anchorId !== identity.anchorId ||
      record.chainId !== identity.chainId ||
      record.keyId !== identity.keyId ||
      record.namespace !== identity.namespace ||
      !Number.isSafeInteger(record.sequence) || record.sequence < 0 ||
      !HASH.test(record.stateDigest ?? "") || casFieldsInvalid ||
      !/^[0-9a-f]{128}$/.test(record.signature ?? "") ||
      !(await verifyText(identity.receiptPublicKey, unsignedPayload(record), record.signature))) {
    fail("WITNESS_ANCHOR_RECEIPT_INVALID");
  }
  return Object.freeze({ ...record });
}

export function createWitnessMonotonicAnchor({ anchor, anchorId, chainId, keyId, namespace, receiptPublicKey }) {
  const identity = Object.freeze({ anchorId, chainId, keyId, namespace, receiptPublicKey });
  if (!ID.test(anchorId ?? "") || !ID.test(chainId ?? "") || !ID.test(keyId ?? "") ||
      !NAMESPACE.test(namespace ?? "") || !/^[0-9a-f]{64}$/.test(receiptPublicKey ?? "") ||
      !anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
    throw new TypeError("an authenticated monotonic anchor with read and compareAndSwap is required");
  }
  const read = readAnchorMethod(anchor, "read");
  const compareAndSwap = readAnchorMethod(anchor, "compareAndSwap");
  let highestObserved = null;

  function observe(record) {
    if (highestObserved &&
        (record.sequence < highestObserved.sequence ||
         (record.sequence === highestObserved.sequence && record.stateDigest !== highestObserved.stateDigest))) {
      fail("WITNESS_ANCHOR_ROLLBACK_OR_EQUIVOCATION");
    }
    highestObserved = Object.freeze({ sequence: record.sequence, stateDigest: record.stateDigest });
    return record;
  }

  return Object.freeze({
    async read() {
      const receipt = await verifyReceipt(await read.call(anchor, identity), READ_KEYS, identity);
      return observe(receipt);
    },

    async compareAndSwap({ expectedSequence, expectedDigest, nextDigest, operationId, fenceEpoch }) {
      if (!Number.isSafeInteger(expectedSequence) || expectedSequence < 0 || expectedSequence >= Number.MAX_SAFE_INTEGER ||
          !HASH.test(expectedDigest ?? "") || !HASH.test(nextDigest ?? "") ||
          !HASH.test(operationId ?? "") || !Number.isSafeInteger(fenceEpoch) || fenceEpoch < 1) {
        fail("WITNESS_ANCHOR_CAS_INPUT_INVALID");
      }
      if (highestObserved &&
          (expectedSequence < highestObserved.sequence ||
           (expectedSequence === highestObserved.sequence && expectedDigest !== highestObserved.stateDigest))) {
        fail("WITNESS_ANCHOR_STALE_CAS");
      }
      const response = await compareAndSwap.call(anchor, Object.freeze({
        ...identity, expectedSequence, expectedDigest,
        nextSequence: expectedSequence + 1, nextDigest, operationId, fenceEpoch,
      }));
      const receipt = await verifyReceipt(response, CAS_KEYS, identity);
      if (receipt.operationId !== operationId || receipt.fenceEpoch !== fenceEpoch ||
          !["APPLIED", "CONFLICT"].includes(receipt.status)) {
        fail("WITNESS_ANCHOR_CAS_RECEIPT_INVALID");
      }
      if (receipt.previousSequence > receipt.sequence ||
          (receipt.previousSequence === receipt.sequence && receipt.previousDigest !== receipt.stateDigest)) {
        fail("WITNESS_ANCHOR_CAS_RECEIPT_INVALID");
      }
      if (receipt.status === "APPLIED" &&
          (receipt.sequence !== expectedSequence + 1 ||
           receipt.stateDigest !== nextDigest ||
           receipt.previousSequence !== expectedSequence ||
           receipt.previousDigest !== expectedDigest)) {
        fail("WITNESS_ANCHOR_CAS_RECEIPT_INVALID");
      }
      if (receipt.status === "CONFLICT" &&
          (receipt.previousSequence !== expectedSequence ||
           receipt.previousDigest !== expectedDigest ||
           receipt.sequence <= expectedSequence)) {
        fail("WITNESS_ANCHOR_CAS_RECEIPT_INVALID");
      }
      observe(receipt);
      return receipt;
    },
  });
}
