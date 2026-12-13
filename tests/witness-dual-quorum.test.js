import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { verifyWitnessDualQuorum } from "../node/witness-dual-quorum.js";

const HASH = "a".repeat(64);
const fixedPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const networkPairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));

function makeSet(prefix, pairs, version) {
  return {
    version,
    authorities: pairs.map((pair, index) => ({
      authorityId: `${prefix}-${index + 1}`,
      keyId: `${prefix}-key-${index + 1}`,
      publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
      revoked: false,
    })),
  };
}
const fixedAuthoritySet = makeSet("fixed", fixedPairs, 7);
const networkAuthoritySet = makeSet("network", networkPairs, 23);
const expected = {
  protocol: "SNN-WITNESS-RECEIPT-v1",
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

function makeReceipt(set, pairs, index, changes = {}) {
  const authority = set.authorities[index];
  const payload = {
    ...expected,
    authoritySetVersion: set.version,
    authorityId: authority.authorityId,
    authorityKeyId: authority.keyId,
    ...changes,
  };
  const message = Buffer.concat([
    Buffer.from("SNN-WITNESS-RECEIPT-v1\n", "utf8"),
    canonicalizeWitnessReceiptPayload(payload),
  ]);
  return {
    payload,
    signature: sign(null, message, pairs[index].privateKey).toString("hex"),
  };
}
const fixedThree = [0, 1, 2].map((i) => makeReceipt(fixedAuthoritySet, fixedPairs, i));
const networkThree = [0, 1, 2].map((i) => makeReceipt(networkAuthoritySet, networkPairs, i));

test("requires separate 3-of-4 quorums from both independent groups", () => {
  const result = verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet,
    fixedReceipts: fixedThree, networkReceipts: networkThree, expected,
  });
  assert.equal(result.fixedMatchingReceipts, 3);
  assert.equal(result.networkMatchingReceipts, 3);
  assert.equal(result.totalMatchingReceipts, 6);
  assert.equal(result.fixedThreshold, 3);
  assert.equal(result.networkThreshold, 3);
});

test("rejects four fixed plus two network receipts (pooled 6-of-8 is forbidden)", () => {
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet,
    fixedReceipts: [0, 1, 2, 3].map((i) => makeReceipt(fixedAuthoritySet, fixedPairs, i)),
    networkReceipts: [0, 1].map((i) => makeReceipt(networkAuthoritySet, networkPairs, i)),
    expected,
  }), /WITNESS_QUORUM_NOT_REACHED/);
});

test("rejects two fixed plus four network receipts", () => {
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet,
    fixedReceipts: [0, 1].map((i) => makeReceipt(fixedAuthoritySet, fixedPairs, i)),
    networkReceipts: [0, 1, 2, 3].map((i) => makeReceipt(networkAuthoritySet, networkPairs, i)),
    expected,
  }), /WITNESS_QUORUM_NOT_REACHED/);
});

test("rejects overlapping authority IDs, key IDs, or public keys across groups", () => {
  const overlapping = {
    ...networkAuthoritySet,
    authorities: networkAuthoritySet.authorities.map((authority, index) =>
      index === 0 ? { ...authority, authorityId: fixedAuthoritySet.authorities[0].authorityId } : authority),
  };
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet: overlapping,
    fixedReceipts: fixedThree, networkReceipts: networkThree, expected,
  }), /WITNESS_DUAL_QUORUM_GROUP_OVERLAP/);
});

test("rejects a missing group rather than silently lowering the threshold", () => {
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet,
    fixedReceipts: fixedThree, networkReceipts: [], expected,
  }), /WITNESS_QUORUM_NOT_REACHED/);
});

test("rejects receipts whose operation digest differs between groups", () => {
  const mismatched = [0, 1, 2].map((i) =>
    makeReceipt(networkAuthoritySet, networkPairs, i, { requestDigest: HASH }));
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet,
    fixedReceipts: fixedThree, networkReceipts: mismatched, expected,
  }), /WITNESS_RECEIPT_OPERATION_BINDING_MISMATCH/);
});

test("rejects duplicate authority IDs inside one group via the base receipt verifier", () => {
  const duplicated = [
    makeReceipt(fixedAuthoritySet, fixedPairs, 0),
    makeReceipt(fixedAuthoritySet, fixedPairs, 0),
    makeReceipt(fixedAuthoritySet, fixedPairs, 1),
  ];
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet,
    fixedReceipts: duplicated, networkReceipts: networkThree, expected,
  }), /WITNESS_DUPLICATE_AUTHORITY/);
});


test("rejects cross-group key ID reuse even when authority IDs differ", () => {
  const overlapping = {
    ...networkAuthoritySet,
    authorities: networkAuthoritySet.authorities.map((authority, index) =>
      index === 0 ? { ...authority, keyId: fixedAuthoritySet.authorities[0].keyId } : authority),
  };
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet: overlapping,
    fixedReceipts: fixedThree, networkReceipts: networkThree, expected,
  }), /WITNESS_DUAL_QUORUM_GROUP_OVERLAP/);
});

test("rejects cross-group public-key reuse even when IDs and key IDs differ", () => {
  const overlapping = {
    ...networkAuthoritySet,
    authorities: networkAuthoritySet.authorities.map((authority, index) =>
      index === 0 ? { ...authority, publicKey: fixedAuthoritySet.authorities[0].publicKey } : authority),
  };
  assert.throws(() => verifyWitnessDualQuorum({
    fixedAuthoritySet, networkAuthoritySet: overlapping,
    fixedReceipts: fixedThree, networkReceipts: networkThree, expected,
  }), /WITNESS_DUAL_QUORUM_GROUP_OVERLAP/);
});
