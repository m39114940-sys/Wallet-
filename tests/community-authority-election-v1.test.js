import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selectCommunityAuthorityV1,
  CommunityAuthorityElectionError,
} from "../node/community-authority-election-v1.js";
import { ZERO_COMMITMENT_V3 } from "../chain/stateroot-v3.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);
const ZERO = ZERO_COMMITMENT_V3;
const CHAIN = "snn-community-seat-test";

const policy = Object.freeze({
  version: 1,
  reputationPolicyVersion: 1,
  minimumTrustScoreBps: 7_000,
  minimumLockedStakeUnits: "100",
  requireVerifiedOperatorGroup: false,
});

function record({
  operator = "1",
  identity = "2",
  group = ZERO,
  score = 7_000,
  status = "active",
  locked = 100n,
  policyVersion = 1,
} = {}) {
  return {
    operatorCommitment: operator === ZERO ? ZERO : operator.repeat(64).slice(0, 64),
    identityCommitment: identity === ZERO ? ZERO : identity.repeat(64).slice(0, 64),
    operatorGroupCommitment: group,
    status,
    trustScoreBps: score,
    lockedStake: locked,
    slashedTotal: 0n,
    rewardNonce: 0,
    policyVersion,
    evidenceRoot: ZERO,
    appealRoot: ZERO,
  };
}

function snapshot(entries) {
  const stakes = new Map(entries.map(([key, item]) => [key, item.stake ?? 1_000n]));
  const registry = new Map(entries.map(([key, item]) => [key, item.record]));
  const jailed = new Set(entries.filter(([, item]) => item.record.status === "jailed").map(([key]) => key));
  return { stakes, registry, jailed };
}

function select(entries, overrides = {}) {
  return selectCommunityAuthorityV1({
    chainId: CHAIN,
    epoch: 10,
    policy,
    ...snapshot(entries),
    ...overrides,
  });
}

test("highest finalized reputation score wins the community seat", () => {
  const result = select([
    [A, { record: record({ operator: "1", identity: "a", score: 7_500 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 9_200 }) }],
    [C, { record: record({ operator: "3", identity: "c", score: 8_100 }) }],
  ]);
  assert.equal(result.status, "SELECTED");
  assert.equal(result.selected.validatorPublicKey, B);
  assert.equal(result.selected.trustScoreBps, 9_200);
});

test("a challenger with a higher score replaces the incumbent", () => {
  const result = select([
    [A, { record: record({ operator: "1", identity: "a", score: 8_000 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_500 }) }],
  ], { incumbentValidatorPublicKey: A });
  assert.equal(result.selected.validatorPublicKey, B);
});

test("an incumbent retains the seat when tied for the highest score", () => {
  const result = select([
    [A, { record: record({ operator: "1", identity: "a", score: 8_500 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_500 }) }],
  ], { incumbentValidatorPublicKey: B });
  assert.equal(result.selected.validatorPublicKey, B);
});

test("equal-score election is deterministic regardless of Map insertion order", () => {
  const first = select([
    [A, { record: record({ operator: "1", identity: "a", score: 8_500 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_500 }) }],
    [C, { record: record({ operator: "3", identity: "c", score: 8_500 }) }],
  ]);
  const second = select([
    [C, { record: record({ operator: "3", identity: "c", score: 8_500 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_500 }) }],
    [A, { record: record({ operator: "1", identity: "a", score: 8_500 }) }],
  ]);
  assert.equal(first.selected.validatorPublicKey, second.selected.validatorPublicKey);
  assert.equal(first.registryRoot, second.registryRoot);
  assert.equal(first.selectionDigest, second.selectionDigest);
  assert.equal(first.tieBreakMode, "DETERMINISTIC_HASH_NOT_RANDOM");
});

test("jailed, suspended, under-scored, under-bonded and stale-policy validators are excluded", () => {
  const result = select([
    [A, { record: record({ operator: "1", identity: "a", score: 9_000, status: "jailed" }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 9_000, status: "suspended" }) }],
    [C, { record: record({ operator: "3", identity: "c", score: 6_999 }) }],
    [D, { record: record({ operator: "4", identity: "d", score: 9_000, locked: 99n }) }],
  ]);
  assert.equal(result.status, "NO_ELIGIBLE_CANDIDATE");
  assert.deepEqual(new Set(result.rejected.map((item) => item.reason)), new Set([
    "VALIDATOR_NOT_ACTIVE",
    "TRUST_SCORE_BELOW_THRESHOLD",
    "LOCKED_STAKE_BELOW_THRESHOLD",
  ]));
});

test("fixed-authority operator commitments are excluded", () => {
  const fixedOperator = "1".repeat(64);
  const result = select([
    [A, { record: record({ operator: "1", identity: "a", score: 9_000 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_000 }) }],
  ], { excludedOperatorCommitments: [fixedOperator] });
  assert.equal(result.selected.validatorPublicKey, B);
  assert.equal(result.rejected[0].reason, "OPERATOR_ALREADY_HOLDS_FIXED_AUTHORITY");
});

test("unknown operator group is never described as independent and can be policy-gated", () => {
  const entries = [
    [A, { record: record({ operator: "1", identity: "a", score: 9_000 }) }],
  ];
  const permissive = select(entries);
  assert.equal(permissive.selected.operatorGroupStatus, "UNKNOWN");
  assert.equal(permissive.operatorIndependenceGuarantee, "UNKNOWN");

  const strict = select(entries, {
    policy: { ...policy, requireVerifiedOperatorGroup: true },
  });
  assert.equal(strict.status, "NO_ELIGIBLE_CANDIDATE");
  assert.equal(strict.rejected[0].reason, "OPERATOR_GROUP_INDEPENDENCE_UNKNOWN");

  const claimedGroup = select([
    [A, { record: record({ operator: "1", identity: "a", score: 9_000, group: "f".repeat(64) }) }],
  ], { policy: { ...policy, requireVerifiedOperatorGroup: true } });
  assert.equal(claimedGroup.status, "NO_ELIGIBLE_CANDIDATE");
  assert.equal(claimedGroup.rejected[0].reason, "OPERATOR_GROUP_PROOF_NOT_VERIFIABLE");
});

test("duplicate operator commitments and duplicate identity claims fail closed", () => {
  const duplicateOperator = [
    [A, { record: record({ operator: "1", identity: "a", score: 9_000 }) }],
    [B, { record: record({ operator: "1", identity: "b", score: 8_000 }) }],
  ];
  assert.throws(() => select(duplicateOperator), {
    code: "COMMUNITY_AUTHORITY_DUPLICATE_OPERATOR_COMMITMENT",
  });

  const duplicateIdentity = [
    [A, { record: record({ operator: "1", identity: "a", score: 9_000 }) }],
    [B, { record: record({ operator: "2", identity: "a", score: 8_000 }) }],
  ];
  assert.throws(() => select(duplicateIdentity), {
    code: "COMMUNITY_AUTHORITY_DUPLICATE_IDENTITY_CLAIM",
  });
});

test("zero enrollment commitments and insufficient stake cannot win", () => {
  const result = select([
    [A, { record: record({ operator: ZERO, identity: "a", score: 10_000 }) }],
    [B, { record: record({ operator: "2", identity: ZERO, score: 10_000 }) }],
  ]);
  assert.equal(result.status, "NO_ELIGIBLE_CANDIDATE");
  assert.ok(result.rejected.every((item) => item.reason === "OPERATOR_ENROLLMENT_MISSING"));
});

test("malformed policy, chain, epoch and snapshot fail closed", () => {
  const entries = [[A, { record: record({ operator: "1", identity: "a", score: 9_000 }) }]];
  assert.throws(() => select(entries, { policy: { ...policy, minimumTrustScoreBps: 10_001 } }),
    { code: "COMMUNITY_AUTHORITY_POLICY_INVALID" });
  assert.throws(() => select(entries, { policy: { ...policy, minimumLockedStakeUnits: "0" } }),
    { code: "COMMUNITY_AUTHORITY_POLICY_INVALID" });
  assert.throws(() => selectCommunityAuthorityV1({
    chainId: "", epoch: 1, policy, ...snapshot(entries),
  }), { code: "COMMUNITY_AUTHORITY_SNAPSHOT_INVALID" });
  assert.throws(() => selectCommunityAuthorityV1({
    chainId: CHAIN, epoch: -1, policy, ...snapshot(entries),
  }), { code: "COMMUNITY_AUTHORITY_SNAPSHOT_INVALID" });
  assert.throws(() => selectCommunityAuthorityV1({
    chainId: CHAIN, epoch: 1, policy, stakes: new Map(), jailed: new Set(), registry: new Map(),
    excludedOperatorCommitments: ["bad"],
  }), { code: "COMMUNITY_AUTHORITY_OPERATOR_EXCLUSIONS_INVALID" });
});

test("selection digest commits to the chosen validator and score", () => {
  const lower = select([
    [A, { record: record({ operator: "1", identity: "a", score: 8_000 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_100 }) }],
  ]);
  const higher = select([
    [A, { record: record({ operator: "1", identity: "a", score: 8_000 }) }],
    [B, { record: record({ operator: "2", identity: "b", score: 8_200 }) }],
  ]);
  assert.notEqual(lower.selectionDigest, higher.selectionDigest);
  assert.notEqual(lower.registryRoot, higher.registryRoot);
});

test("selection rejects an incumbent key that is not a canonical validator public key", () => {
  assert.throws(() => select(
    [[A, { record: record({ operator: "1", identity: "a", score: 9_000 }) }],],
    { incumbentValidatorPublicKey: "not-a-key" },
  ), { code: "COMMUNITY_AUTHORITY_INCUMBENT_INVALID" });
});
