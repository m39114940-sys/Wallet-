import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  canonicalizeWitnessReceiptPayload,
  verifyWitnessReceiptQuorum,
} from "../node/witness-authority-receipts.js";

const HASH = "a".repeat(64);
const keyPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 1,
  communityAuthorityId: "witness-1",
  authorities: keyPairs.map((pair, index) => ({
    authorityId: `witness-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const expected = {
  protocol: "SNN-WITNESS-RECEIPT-v1",
  authoritySetVersion: 1,
  chainId: "snn-testnet",
  validatorPublicKey: "b".repeat(64),
  signerInstanceId: "signer-01",
  operationType: "INTENT",
  operationId: "c".repeat(64),
  requestDigest: "d".repeat(64),
  previousGeneration: 4,
  resultingGeneration: 5,
  previousJournalDigest: "e".repeat(64),
  resultingJournalDigest: "f".repeat(64),
  fenceEpoch: 2,
  terminalStatus: "COMMITTED",
  resultCode: "INTENT_ACCEPTED",
  resultDigest: null,
  auditCheckpoint: "sha256:" + "1".repeat(64),
};

function makeReceipt(index, changes = {}) {
  const payload = {
    ...expected,
    authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId,
    auditCheckpoint: expected.auditCheckpoint,
    ...changes,
  };
  const message = Buffer.concat([
    Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
    canonicalizeWitnessReceiptPayload(payload),
  ]);
  return {
    payload,
    signature: sign(null, message, keyPairs[index].privateKey).toString("hex"),
  };
}

test("three distinct pinned authorities verify an identical signed intent quorum", () => {
  const result = verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2)],
    authoritySet,
    expected,
  });
  assert.equal(result.matchingReceipts, 3);
  assert.equal(result.threshold, 3);
  assert.deepEqual(result.authorityIds, ["witness-1", "witness-2", "witness-3"]);
});

test("fewer than three receipts cannot authorize the operation", () => {
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1)],
    authoritySet,
    expected,
  }), /WITNESS_QUORUM_NOT_REACHED/);
});

test("duplicate authority identities cannot inflate quorum", () => {
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(0), makeReceipt(1)],
    authoritySet,
    expected,
  }), /WITNESS_DUPLICATE_AUTHORITY/);
});

test("a changed payload with an old signature is rejected", () => {
  const altered = makeReceipt(0);
  altered.payload.requestDigest = "9".repeat(64);
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [altered, makeReceipt(1), makeReceipt(2)],
    authoritySet,
    expected: { ...expected, requestDigest: "9".repeat(64) },
  }), /WITNESS_RECEIPT_SIGNATURE_INVALID/);
});

test("a signed receipt for a different operation-critical field is rejected", () => {
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2, { chainId: "snn-mainnet" })],
    authoritySet,
    expected,
  }), /WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/);
});

test("authority-specific audit-chain checkpoints may differ across independent authorities", () => {
  const result = verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2, {
      auditCheckpoint: "sha256:" + "9".repeat(64),
    })],
    authoritySet,
    expected,
  });
  assert.equal(result.matchingReceipts, 3);
});

test("unknown and revoked authority keys are rejected", () => {
  const revoked = {
    ...authoritySet,
    authorities: authoritySet.authorities.map((authority, index) =>
      index === 0 ? { ...authority, revoked: true } : authority),
  };
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2)],
    authoritySet: revoked,
    expected,
  }), /WITNESS_AUTHORITY_SET_INVALID/);
});

test("payload canonicalization rejects unsafe numeric values", () => {
  assert.throws(() => canonicalizeWitnessReceiptPayload({ value: Number.MAX_SAFE_INTEGER + 1 }),
    /WITNESS_RECEIPT_NUMBER_INVALID/);
});

test("receipt canonicalization rejects unpaired Unicode surrogates", () => {
  assert.throws(() => canonicalizeWitnessReceiptPayload({ checkpoint: "\ud800" }),
    /WITNESS_RECEIPT_UNICODE_INVALID/);
});

test("pinned authority entries reject unknown fields", () => {
  const malformed = {
    ...authoritySet,
    authorities: authoritySet.authorities.map((authority, index) =>
      index === 0 ? { ...authority, endpointAlias: "shadow-authority" } : authority),
  };
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2)],
    authoritySet: malformed,
    expected,
  }), /WITNESS_AUTHORITY_SET_INVALID/);
});

test("authority-set envelope rejects unknown top-level fields", () => {
  const malformed = { ...authoritySet, fallbackAuthorityUrl: "https://example.invalid" };
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2)],
    authoritySet: malformed,
    expected,
  }), /WITNESS_AUTHORITY_SET_INVALID/);
});

test("canonicalization rejects unpaired surrogates in object keys", () => {
  assert.throws(() => canonicalizeWitnessReceiptPayload({ ["\ud800"]: "value" }),
    /WITNESS_RECEIPT_UNICODE_INVALID/);
});

test("canonical receipt serialization uses deterministic sorted JSON keys", () => {
  assert.equal(
    canonicalizeWitnessReceiptPayload({ z: 2, a: { y: true, b: "x" } }).toString("utf8"),
    '{"a":{"b":"x","y":true},"z":2}',
  );
});

test("canonical receipt serialization rejects unsupported object prototypes", () => {
  const value = Object.create({ inherited: "must-not-serialize" });
  value.visible = "x";
  assert.throws(() => canonicalizeWitnessReceiptPayload(value),
    /WITNESS_RECEIPT_VALUE_INVALID/);
});

test("all four independent authorities may provide a valid quorum", () => {
  const result = verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2), makeReceipt(3)],
    authoritySet,
    expected,
  });
  assert.equal(result.matchingReceipts, 4);
  assert.equal(result.authorityIds.length, 4);
});

test("receipt signed by a key not in the pinned authority set is rejected", () => {
  const unknownPair = generateKeyPairSync("ed25519");
  const unknownPayload = {
    ...expected,
    authorityId: "witness-unknown",
    authorityKeyId: "unknown-key",
    auditCheckpoint: expected.auditCheckpoint,
  };
  const message = Buffer.concat([
    Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
    canonicalizeWitnessReceiptPayload(unknownPayload),
  ]);
  const unknownReceipt = {
    payload: unknownPayload,
    signature: sign(null, message, unknownPair.privateKey).toString("hex"),
  };
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [unknownReceipt, makeReceipt(1), makeReceipt(2)],
    authoritySet,
    expected,
  }), /WITNESS_AUTHORITY_UNKNOWN_OR_REVOKED/);
});

test("receipt with a wrong authority key ID is rejected", () => {
  const wrongKeyId = makeReceipt(0, { authorityKeyId: "different-key" });
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [wrongKeyId, makeReceipt(1), makeReceipt(2)],
    authoritySet,
    expected,
  }), /WITNESS_AUTHORITY_UNKNOWN_OR_REVOKED/);
});

test("receipt envelope rejects malformed signature encoding", () => {
  const malformed = makeReceipt(0);
  malformed.signature = "0".repeat(126);
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [malformed, makeReceipt(1), makeReceipt(2)],
    authoritySet,
    expected,
  }), /WITNESS_RECEIPT_ENVELOPE_INVALID/);
});


test("signature-result receipts bind the exact committed signature digest", () => {
  const signatureBytes = Buffer.from("ab".repeat(64), "hex");
  const resultDigest = createHash("sha256").update(signatureBytes).digest("hex");
  const resultExpected = {
    ...expected,
    operationType: "SIGNATURE_RESULT",
    resultDigest,
    resultCode: "SIGNATURE_COMMITTED",
    auditCheckpoint: "sha256:" + "2".repeat(64),
  };
  const resultReceipts = [0, 1, 2].map((index) => makeReceipt(index, {
    ...resultExpected,
    auditCheckpoint: resultExpected.auditCheckpoint,
  }));
  const result = verifyWitnessReceiptQuorum({
    receipts: resultReceipts,
    authoritySet,
    expected: resultExpected,
  });
  assert.equal(result.matchingReceipts, 3);

  const mismatchedExpected = { ...resultExpected, resultDigest: "9".repeat(64) };
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: resultReceipts,
    authoritySet,
    expected: mismatchedExpected,
  }), /WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/);
});

test("intent receipts cannot carry a signature-result digest", () => {
  const malformed = makeReceipt(0, { resultDigest: "9".repeat(64) });
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [malformed, makeReceipt(1), makeReceipt(2)],
    authoritySet,
    expected,
  }), /WITNESS_RECEIPT_PAYLOAD_INVALID/);
});


test("receipt quorum requires the pinned community authority seat", () => {
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(1), makeReceipt(2), makeReceipt(3)],
    authoritySet,
    expected,
  }), /WITNESS_COMMUNITY_AUTHORITY_REQUIRED/);
});

test("receipt verifier rejects a community authority identity not present in the pinned set", () => {
  const invalidSet = { ...authoritySet, communityAuthorityId: "unlisted-community" };
  assert.throws(() => verifyWitnessReceiptQuorum({
    receipts: [makeReceipt(0), makeReceipt(1), makeReceipt(2)],
    authoritySet: invalidSet,
    expected,
  }), /WITNESS_COMMUNITY_AUTHORITY_NOT_PINNED/);
});
