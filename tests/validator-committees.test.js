import test from "node:test";
import assert from "node:assert/strict";
import {
  buildValidatorCommittees,
  selectParallelValidatorGroups,
  applyVerifiedGroupPenalty,
} from "../node/validator-committees.js";

const seed = "a".repeat(64);
const tag = (n) => n.toString(16).padStart(64, "0");
const candidates = (count) => Array.from({ length: count }, (_, i) => ({
  memberTag: tag(i + 1), score: 9000 - (i % 4) * 100, eligible: true,
}));

test("creates multiple groups as eligible validator population grows", () => {
  const small = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: candidates(4) });
  const large = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: candidates(24) });
  assert.equal(small.groupCount, 1);
  assert.equal(large.groupCount, 4);
  assert.ok(large.groups.every((group) => group.size >= 4 && group.size <= 7));
});

test("does not form a committee below minimum safe membership", () => {
  const result = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: candidates(3) });
  assert.equal(result.groupCount, 0);
  assert.equal(result.reason, "INSUFFICIENT_ELIGIBLE_VALIDATORS");
});

test("assignment is deterministic for same verified randomness and epoch", () => {
  const input = { chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 7, randomnessSeed: seed, candidates: candidates(20) };
  assert.deepEqual(buildValidatorCommittees(input), buildValidatorCommittees(input));
});

test("different randomness changes assignment while preserving complete membership", () => {
  const first = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 3, randomnessSeed: seed, candidates: candidates(20) });
  const second = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 3, randomnessSeed: "b".repeat(64), candidates: candidates(20) });
  assert.notDeepEqual(first.groups.map((g) => g.memberTags), second.groups.map((g) => g.memberTags));
  const all = first.groups.flatMap((g) => g.memberTags);
  assert.equal(new Set(all).size, 20);
});

test("parallel routing selects distinct groups and requires majority approval", () => {
  const result = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2, randomnessSeed: seed, candidates: candidates(24) });
  const route = selectParallelValidatorGroups({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2, operationId: tag(999), randomnessSeed: "c".repeat(64),
    groups: result.groups, replicationFactor: 3,
  });
  assert.equal(route.selectedGroupIds.length, 3);
  assert.equal(new Set(route.selectedGroupIds).size, 3);
  assert.equal(route.requiredGroupApprovals, 2);
});

test("routing is operation-specific and deterministic", () => {
  const groups = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2, randomnessSeed: seed, candidates: candidates(28) }).groups;
  const a = selectParallelValidatorGroups({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2, operationId: tag(100), randomnessSeed: "c".repeat(64), groups });
  const b = selectParallelValidatorGroups({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2, operationId: tag(101), randomnessSeed: "c".repeat(64), groups });
  assert.notDeepEqual(a.selectedGroupIds, b.selectedGroupIds);
});

test("excludes ineligible and low-score validators", () => {
  const input = candidates(12);
  input[0].eligible = false;
  input[1].score = 100;
  const result = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: input });
  assert.equal(result.eligibleCount, 10);
});

test("rejects duplicate pseudonyms and malformed seed", () => {
  const input = candidates(4);
  input[1].memberTag = input[0].memberTag;
  assert.throws(() => buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: input }), /COMMITTEE_CANDIDATE_INVALID/);
  assert.throws(() => buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: "bad", candidates: candidates(4) }), /COMMITTEE_RANDOMNESS_INVALID/);
});


test("rejects committee groups from another chain or purpose", () => {
  const groups = buildValidatorCommittees({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2,
    randomnessSeed: seed, candidates: candidates(16),
  }).groups;
  assert.throws(() => selectParallelValidatorGroups({
    chainId: "snn-mainnet", committeePurpose: "block-vote", epoch: 2,
    operationId: tag(44), randomnessSeed: "c".repeat(64), groups,
  }), /COMMITTEE_GROUP_INVALID/);
});

test("verified group fault reduces group and every member reputation but does not auto-slash stake", () => {
  const group = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: candidates(4) }).groups[0];
  const scores = Object.fromEntries(group.memberTags.map((member) => [member, 9000]));
  const result = applyVerifiedGroupPenalty({
    group, currentGroupScore: 9000, memberScores: scores, evidenceDigest: "d".repeat(64),
  });
  assert.equal(result.nextGroupScore, 8000);
  assert.ok(Object.values(result.memberScores).every((score) => score === 8900));
  assert.equal(result.stakeSlashAuthorized, false);
});

test("penalty rejects unverified or malformed evidence", () => {
  const group = buildValidatorCommittees({ chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1, randomnessSeed: seed, candidates: candidates(4) }).groups[0];
  const scores = Object.fromEntries(group.memberTags.map((member) => [member, 9000]));
  assert.throws(() => applyVerifiedGroupPenalty({
    group, currentGroupScore: 9000, memberScores: scores, evidenceDigest: "not-a-hash",
  }), /COMMITTEE_PENALTY_INPUT_INVALID/);
});


test("rejects accessor-backed candidate records without invoking getters", () => {
  let invoked = false;
  const hostile = { score: 9000, eligible: true };
  Object.defineProperty(hostile, "memberTag", {
    enumerable: true,
    get() { invoked = true; throw new Error("getter executed"); },
  });
  assert.throws(() => buildValidatorCommittees({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1,
    randomnessSeed: seed, candidates: [hostile, ...candidates(3)],
  }), /COMMITTEE_CANDIDATE_INVALID/);
  assert.equal(invoked, false);
});

test("rejects sparse or accessor-backed candidate arrays", () => {
  const sparse = new Array(4);
  sparse[0] = candidates(1)[0];
  sparse[1] = candidates(1)[0];
  sparse[2] = candidates(1)[0];
  assert.throws(() => buildValidatorCommittees({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1,
    randomnessSeed: seed, candidates: sparse,
  }), /COMMITTEE_ARRAY_INVALID/);
  let invoked = false;
  const hostile = candidates(4);
  Object.defineProperty(hostile, "1", {
    enumerable: true,
    configurable: true,
    get() { invoked = true; return candidates(1)[0]; },
  });
  assert.throws(() => buildValidatorCommittees({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1,
    randomnessSeed: seed, candidates: hostile,
  }), /COMMITTEE_ARRAY_INVALID/);
  assert.equal(invoked, false);
});

test("rejects accessor-backed committee groups and member score records", () => {
  const groups = buildValidatorCommittees({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2,
    randomnessSeed: seed, candidates: candidates(16),
  }).groups;
  let groupGetterInvoked = false;
  const hostileGroup = { ...groups[0] };
  Object.defineProperty(hostileGroup, "groupId", {
    enumerable: true,
    get() { groupGetterInvoked = true; return groups[0].groupId; },
  });
  assert.throws(() => selectParallelValidatorGroups({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 2,
    operationId: tag(45), randomnessSeed: "c".repeat(64),
    groups: [hostileGroup, ...groups.slice(1)],
  }), /COMMITTEE_GROUP_INVALID/);
  assert.equal(groupGetterInvoked, false);

  const group = groups[0];
  const scores = Object.fromEntries(group.memberTags.map((member) => [member, 9000]));
  let scoreGetterInvoked = false;
  Object.defineProperty(scores, group.memberTags[0], {
    enumerable: true,
    get() { scoreGetterInvoked = true; return 9000; },
  });
  assert.throws(() => applyVerifiedGroupPenalty({
    group, currentGroupScore: 9000, memberScores: scores,
    evidenceDigest: "d".repeat(64),
  }), /COMMITTEE_PENALTY_INPUT_INVALID/);
  assert.equal(scoreGetterInvoked, false);
});


test("penalty API rejects accessor-backed request and group records", () => {
  const group = buildValidatorCommittees({
    chainId: "snn-testnet", committeePurpose: "block-vote", epoch: 1,
    randomnessSeed: seed, candidates: candidates(4),
  }).groups[0];
  const scores = Object.fromEntries(group.memberTags.map((member) => [member, 9000]));
  let invoked = false;
  const hostileRequest = {
    currentGroupScore: 9000, memberScores: scores,
    evidenceDigest: "d".repeat(64),
  };
  Object.defineProperty(hostileRequest, "group", {
    enumerable: true,
    get() { invoked = true; return group; },
  });
  assert.throws(() => applyVerifiedGroupPenalty(hostileRequest), /COMMITTEE_RECORD_INVALID/);
  const hostileGroup = { ...group };
  Object.defineProperty(hostileGroup, "memberTags", {
    enumerable: true,
    get() { invoked = true; return group.memberTags; },
  });
  assert.throws(() => applyVerifiedGroupPenalty({
    group: hostileGroup, currentGroupScore: 9000, memberScores: scores,
    evidenceDigest: "d".repeat(64),
  }), /COMMITTEE_PENALTY_INPUT_INVALID/);
  assert.equal(invoked, false);
});
