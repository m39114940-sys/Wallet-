import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selectMobileWitnesses,
  calculateMobileRewardShares,
  createSampledMobileChallenge,
  createMobilePeerSelectionVerifier,
} from "../node/mobile-participation-scheduling.js";

const seed = "12".repeat(32);
const candidates = [
  { nodeId: "phone-a", stake: 100n },
  { nodeId: "phone-b", stake: 50n },
  { nodeId: "phone-c", stake: 25n },
  { nodeId: "phone-d", stake: 10n },
  { nodeId: "phone-e", stake: 5n },
  { nodeId: "phone-f", stake: 1n },
];

test("peer sampling is deterministic, unique, and independent of registry ordering", () => {
  const first = selectMobileWitnesses({ seed, epoch: 7, candidates, count: 4, minimumStake: 10n });
  const second = selectMobileWitnesses({
    seed, epoch: 7, candidates: [...candidates].reverse(), count: 4, minimumStake: 10n,
  });
  assert.deepEqual(first, second);
  assert.equal(first.length, 4);
  assert.equal(new Set(first).size, 4);
  assert.ok(!first.includes("phone-e"));
  assert.ok(!first.includes("phone-f"));
});

test("peer sampling changes across epochs and rejects invalid candidate sets", () => {
  const first = selectMobileWitnesses({ seed, epoch: 7, candidates, count: 3, minimumStake: 10n });
  const next = selectMobileWitnesses({ seed, epoch: 8, candidates, count: 3, minimumStake: 10n });
  assert.notDeepEqual(first, next);
  assert.throws(() => selectMobileWitnesses({
    seed, epoch: 7, candidates: [...candidates, candidates[0]], count: 3, minimumStake: 1n,
  }), { code: "MPM_BAD_CANDIDATE" });
  assert.throws(() => selectMobileWitnesses({
    seed, epoch: 7, candidates, count: 5, minimumStake: 1000n,
  }), { code: "MPM_NOT_ENOUGH_ELIGIBLE" });
  assert.throws(() => selectMobileWitnesses({
    seed: "bad", epoch: 7, candidates, count: 3, minimumStake: 1n,
  }), { code: "MPM_BAD_SELECTION_INPUT" });
});

test("reward allocation is deterministic, contribution-weighted, and capped", () => {
  const result = calculateMobileRewardShares({
    budget: 100n, maxPerNode: 40n,
    contributions: [
      { nodeId: "phone-a", points: 10n },
      { nodeId: "phone-b", points: 5n },
      { nodeId: "phone-c", points: 1n },
    ],
  });
  assert.equal(result.allocated, 100n);
  assert.equal(result.unallocated, 0n);
  assert.deepEqual(result.shares.map((x) => [x.nodeId, x.amount]), [
    ["phone-a", 40n], ["phone-b", 40n], ["phone-c", 20n],
  ]);
  const again = calculateMobileRewardShares({
    budget: 100n, maxPerNode: 40n,
    contributions: [
      { nodeId: "phone-c", points: 1n },
      { nodeId: "phone-a", points: 10n },
      { nodeId: "phone-b", points: 5n },
    ],
  });
  assert.deepEqual(again.shares, result.shares);
});

test("reward allocation conserves budget and handles zero points and tiny budgets", () => {
  const result = calculateMobileRewardShares({
    budget: 2n, maxPerNode: 10n,
    contributions: [
      { nodeId: "phone-a", points: 1n },
      { nodeId: "phone-b", points: 1n },
      { nodeId: "phone-c", points: 0n },
    ],
  });
  assert.equal(result.allocated, 2n);
  assert.equal(result.unallocated, 0n);
  assert.equal(result.shares.reduce((sum, x) => sum + x.amount, 0n), 2n);
  assert.equal(result.shares.length, 2);
});

test("rejects duplicate identities, negative points, and unsafe reward parameters", () => {
  assert.throws(() => calculateMobileRewardShares({
    budget: 10n, maxPerNode: 5n,
    contributions: [{ nodeId: "same", points: 1n }, { nodeId: "same", points: 2n }],
  }), { code: "MPM_BAD_CONTRIBUTION" });
  assert.throws(() => calculateMobileRewardShares({
    budget: 10n, maxPerNode: 5n, contributions: [{ nodeId: "phone-a", points: -1n }],
  }), { code: "MPM_BAD_CONTRIBUTION" });
  assert.throws(() => calculateMobileRewardShares({
    budget: -1n, maxPerNode: 5n, contributions: [],
  }), { code: "MPM_BAD_REWARD_INPUT" });
});

test("creates a challenge from the deterministic peer sample", () => {
  const challenge = createSampledMobileChallenge({
    seed, epoch: 7, candidates, count: 3, minimumStake: 10n,
    chainId: "snn-testnet", issuedAt: 1000, expiresAt: 2000,
    nonce: "34".repeat(32),
  });
  assert.equal(challenge.chainId, "snn-testnet");
  assert.equal(challenge.epoch, 7);
  assert.equal(challenge.sampledPeerIds.length, 3);
  assert.equal(new Set(challenge.sampledPeerIds).size, 3);
});

test("rejects accessor-backed candidate and contribution records", () => {
  const hostileCandidate = { stake: 20n };
  Object.defineProperty(hostileCandidate, "nodeId", {
    enumerable: true, get() { throw new Error("getter executed"); },
  });
  assert.throws(() => selectMobileWitnesses({
    seed, epoch: 1, candidates: [hostileCandidate, ...candidates.slice(1)],
    count: 3, minimumStake: 1n,
  }), { code: "MPM_BAD_CANDIDATE" });

  const hostileContribution = { points: 2n };
  Object.defineProperty(hostileContribution, "nodeId", {
    enumerable: true, get() { throw new Error("getter executed"); },
  });
  assert.throws(() => calculateMobileRewardShares({
    budget: 10n, maxPerNode: 5n, contributions: [hostileContribution],
  }), { code: "MPM_BAD_CONTRIBUTION" });
});

test("peer-selection verifier recomputes sample from canonical epoch candidates", async () => {
  const ch = createSampledMobileChallenge({
    seed, epoch: 7, candidates, count: 3, minimumStake: 10n,
    chainId: "snn-testnet", issuedAt: 1000, expiresAt: 2000,
    nonce: "34".repeat(32),
  });
  const verifySelection = createMobilePeerSelectionVerifier({
    candidatesForEpoch: async (epoch) => epoch === 7 ? candidates : [],
    minimumStake: 10n,
  });
  assert.equal(await verifySelection(ch), true);
  const altered = { ...ch, sampledPeerIds: ["phone-a", "phone-b", "phone-d"] };
  assert.equal(await verifySelection(altered), false);
});
