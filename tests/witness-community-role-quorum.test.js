import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalizeWitnessReceiptPayload } from "../node/witness-authority-receipts.js";
import { verifyCommunityWitnessReceiptQuorum } from "../node/witness-community-role-quorum.js";

const pairs = Array.from({ length: 4 }, () => generateKeyPairSync("ed25519"));
const authoritySet = {
  version: 3,
  authorities: pairs.map((pair, index) => ({
    authorityId: `authority-${index + 1}`,
    keyId: `key-${index + 1}`,
    publicKey: pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
    revoked: false,
  })),
};
const communityAuthorityId = "authority-4";
const expected = {
  protocol: "SNN-WITNESS-RECEIPT-v1", authoritySetVersion: 3, chainId: "snn-testnet",
  validatorPublicKey: "a".repeat(64), signerInstanceId: "signer-01", operationType: "INTENT",
  operationId: "b".repeat(64), requestDigest: "c".repeat(64), previousGeneration: 4,
  resultingGeneration: 5, previousJournalDigest: "d".repeat(64),
  resultingJournalDigest: "e".repeat(64), resultDigest: null, fenceEpoch: 2,
  terminalStatus: "COMMITTED", resultCode: "INTENT_COMMITTED",
};
function receipt(index, changes = {}) {
  const payload = {
    ...expected, authorityId: authoritySet.authorities[index].authorityId,
    authorityKeyId: authoritySet.authorities[index].keyId,
    auditCheckpoint: `sha256:${String(index + 1).repeat(64)}`, ...changes,
  };
  const bytes = Buffer.concat([
    Buffer.from("SNN-WITNESS-RECEIPT-v1\n"), canonicalizeWitnessReceiptPayload(payload),
  ]);
  return { payload, signature: sign(null, bytes, pairs[index].privateKey).toString("hex") };
}
test("community plus two authorities satisfies role-constrained 3-of-4", () => {
  const result = verifyCommunityWitnessReceiptQuorum({
    receipts: [receipt(0), receipt(2), receipt(3)], authoritySet, expected, communityAuthorityId,
  });
  assert.equal(result.matchingReceipts, 3);
  assert.equal(result.communityAuthorityRequired, true);
  assert.ok(result.authorityIds.includes(communityAuthorityId));
  assert.equal(result.authorityIds.filter((id) => id !== communityAuthorityId).length, 2);
});
test("three non-community authorities cannot bypass the community seat", () => {
  assert.throws(() => verifyCommunityWitnessReceiptQuorum({
    receipts: [receipt(0), receipt(1), receipt(2)], authoritySet, expected, communityAuthorityId,
  }), { code: "WITNESS_COMMUNITY_AUTHORITY_REQUIRED" });
});
test("two receipts including the community do not satisfy 3-of-4", () => {
  assert.throws(() => verifyCommunityWitnessReceiptQuorum({
    receipts: [receipt(0), receipt(3)], authoritySet, expected, communityAuthorityId,
  }), { code: "WITNESS_QUORUM_NOT_REACHED" });
});
test("authority outside the pinned set cannot be designated as community", () => {
  assert.throws(() => verifyCommunityWitnessReceiptQuorum({
    receipts: [receipt(0), receipt(1), receipt(3)], authoritySet, expected, communityAuthorityId: "authority-5",
  }), { code: "WITNESS_COMMUNITY_AUTHORITY_NOT_IN_SET" });
});
test("malformed community authority identifiers fail closed", () => {
  assert.throws(() => verifyCommunityWitnessReceiptQuorum({
    receipts: [receipt(0), receipt(1), receipt(3)], authoritySet, expected, communityAuthorityId: "../authority-4",
  }), { code: "WITNESS_COMMUNITY_AUTHORITY_ID_INVALID" });
});
test("a conflicting fourth receipt is never discarded", () => {
  const conflicting = receipt(2, { resultingJournalDigest: "f".repeat(64) });
  assert.throws(() => verifyCommunityWitnessReceiptQuorum({
    receipts: [receipt(0), receipt(3), conflicting], authoritySet, expected, communityAuthorityId,
  }), { code: "WITNESS_QUORUM_CONFLICT" });
});
