import test from "node:test";
import assert from "node:assert/strict";
import { deriveWitnessNetworkCommittee } from "../node/witness-network-committee.js";

const authorities = Array.from({ length: 4 }, (_, index) => ({
  activatedAtHeight: String(101 + index),
  authorityId: `operator-${index + 1}`,
  expiresAtHeight: "999999",
  keyId: `witness-key-${index + 1}`,
  publicKey: (index + 1).toString(16).padStart(2, "0").repeat(32),
  state: "ACTIVE",
}));
const registrySnapshot = {
  schema: "SNN-WITNESS-REGISTRY-SNAPSHOT-v1",
  version: "12",
  finalizedHeight: "8400",
  finalizedBlockHash: "1".repeat(64),
  authorities,
};
const registryDigest = "21abaa40bbe155ffc26d737d6514fc16d4cb7bf1b375404b1070d393944e6e79";
const context = {
  schema: "SNN-WITNESS-OPERATION-CONTEXT-v1",
  chainId: "snn-testnet",
  genesisHash: "2".repeat(64),
  operationId: "3".repeat(64),
  requestDigest: "4".repeat(64),
  operationType: "INTENT",
  consensusHeight: "8401",
  consensusRound: "2",
  finalizedContextHash: "5".repeat(64),
  registryVersion: "12",
  registrySnapshotDigest: registryDigest,
  profileId: "WITNESS-4-3-v1",
  beaconId: "test-beacon-v1",
  beaconRound: "9001",
};
const fixedAuthoritySet = {
  version: 7,
  authorities: Array.from({ length: 4 }, (_, index) => ({
    authorityId: `fixed-${index + 1}`,
    keyId: `fixed-key-${index + 1}`,
    publicKey: (index + 10).toString(16).padStart(2, "0").repeat(32),
  })),
};
const beaconOutput = "66".repeat(32);
const beaconProof = { scheme: "test-only-proof-fixture", signature: "77".repeat(64) };

function run(overrides = {}) {
  return deriveWitnessNetworkCommittee({
    context,
    registrySnapshot,
    beaconOutput,
    beaconProof,
    fixedAuthoritySet,
    verifyFinalizedSnapshot: () => true,
    verifyDistributedBeaconProof: () => true,
    ...overrides,
  });
}

test("derives the exact deterministic committee from the published ranking vector", () => {
  const result = run();
  assert.deepEqual(result.rankedAuthorityIds, [
    "operator-1", "operator-4", "operator-2", "operator-3",
  ]);
  assert.deepEqual(result.certificate.selectedAuthorityIds, [
    "operator-1", "operator-4", "operator-2", "operator-3",
  ]);
  assert.equal(result.certificate.committeeSize, 4);
  assert.equal(result.certificate.threshold, 3);
  assert.equal(result.certificate.registrySnapshotDigest, registryDigest);
  assert.equal(result.networkAuthoritySet.version, 12);
  assert.deepEqual(Object.keys(result.networkAuthoritySet.authorities[0]).sort(),
    ["authorityId", "keyId", "publicKey", "revoked"]);
  assert.equal(result.networkAuthoritySet.authorities[0].revoked, false);
});

test("requires both finalized-snapshot and distributed-beacon proof verifiers", () => {
  assert.throws(() => run({ verifyFinalizedSnapshot: undefined }),
    /WITNESS_COMMITTEE_TRUST_VERIFIERS_REQUIRED/);
  assert.throws(() => run({ verifyDistributedBeaconProof: undefined }),
    /WITNESS_COMMITTEE_TRUST_VERIFIERS_REQUIRED/);
});

test("rejects a registry that is not accepted as finalized", () => {
  assert.throws(() => run({ verifyFinalizedSnapshot: () => false }),
    /WITNESS_COMMITTEE_REGISTRY_NOT_FINALIZED/);
});

test("rejects an invalid or unavailable distributed randomness proof", () => {
  assert.throws(() => run({ verifyDistributedBeaconProof: () => false }),
    /WITNESS_COMMITTEE_BEACON_PROOF_INVALID/);
  assert.throws(() => run({ verifyDistributedBeaconProof: () => { throw new Error("offline"); } }),
    /WITNESS_COMMITTEE_PROOF_VERIFICATION_FAILED/);
});

test("rejects stale or substituted registry snapshots", () => {
  assert.throws(() => run({
    registrySnapshot: { ...registrySnapshot, finalizedBlockHash: "9".repeat(64) },
  }), /WITNESS_COMMITTEE_REGISTRY_DIGEST_MISMATCH/);
});

test("rejects duplicated or unsorted authority identities in the registry", () => {
  const duplicate = {
    ...registrySnapshot,
    authorities: registrySnapshot.authorities.map((entry, index) =>
      index === 1 ? { ...entry, authorityId: "operator-1" } : entry),
  };
  assert.throws(() => run({ registrySnapshot: duplicate }),
    /WITNESS_COMMITTEE_REGISTRY_AUTHORITY_INVALID/);
});

test("rejects any overlap with the fixed authority group", () => {
  const overlapping = {
    ...fixedAuthoritySet,
    authorities: fixedAuthoritySet.authorities.map((entry, index) =>
      index === 0 ? { ...entry, authorityId: "operator-1" } : entry),
  };
  assert.throws(() => run({ fixedAuthoritySet: overlapping }),
    /WITNESS_COMMITTEE_CROSS_GROUP_OVERLAP/);
});

test("operation identity is bound into the ranking context", () => {
  const original = run();
  const changedContext = { ...context, operationId: "8".repeat(64) };
  const changed = run({ context: changedContext });
  assert.notDeepEqual(changed.rankedAuthorityIds, original.rankedAuthorityIds);
});

test("keeps the same committee for INTENT and SIGNATURE_RESULT phases", () => {
  const intent = run({ context: { ...context, operationType: "INTENT" } });
  const result = run({ context: { ...context, operationType: "SIGNATURE_RESULT" } });
  assert.deepEqual(result.certificate.selectedAuthorityIds, intent.certificate.selectedAuthorityIds);
  assert.deepEqual(result.rankedAuthorityIds, intent.rankedAuthorityIds);
  assert.notEqual(result.certificate.operationType, intent.certificate.operationType);
});

test("rejects cross-group key ID overlap independently of authority identity", () => {
  const overlapping = {
    ...fixedAuthoritySet,
    authorities: fixedAuthoritySet.authorities.map((entry, index) =>
      index === 0 ? { ...entry, keyId: "witness-key-1" } : entry),
  };
  assert.throws(() => run({ fixedAuthoritySet: overlapping }),
    /WITNESS_COMMITTEE_CROSS_GROUP_OVERLAP/);
});

test("rejects cross-group public key overlap independently of authority and key IDs", () => {
  const overlapping = {
    ...fixedAuthoritySet,
    authorities: fixedAuthoritySet.authorities.map((entry, index) =>
      index === 0 ? { ...entry, publicKey: authorities[0].publicKey } : entry),
  };
  assert.throws(() => run({ fixedAuthoritySet: overlapping }),
    /WITNESS_COMMITTEE_CROSS_GROUP_OVERLAP/);
});

test("accepts canonical string-encoded drand rounds in the signed proof digest", () => {
  const proof = {
    chainHash: "7".repeat(64),
    beaconId: context.beaconId,
    beacons: [{
      round: context.beaconRound,
      previousSignature: "8".repeat(192),
      signature: "9".repeat(192),
    }],
  };
  const result = run({ beaconProof: proof });
  assert.match(result.certificate.beaconProofDigest, /^[0-9a-f]{64}$/);
});
