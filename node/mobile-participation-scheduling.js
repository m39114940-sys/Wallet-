import { createMobileChallenge } from "./mobile-participation-contract.js";
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9:_-]{1,128}$/;
const MIN_SAMPLE = 3;
const MAX_SAMPLE = 7;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function hasExactDataKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== "string")) return false;
    const actual = keys.slice().sort();
    const wanted = [...expected].sort();
    if (actual.length !== wanted.length || !actual.every((key, i) => key === wanted[i])) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    return actual.every((key) => {
      const descriptor = descriptors[key];
      return descriptor && descriptor.enumerable === true &&
        Object.prototype.hasOwnProperty.call(descriptor, "value") &&
        descriptor.get === undefined && descriptor.set === undefined;
    });
  } catch {
    return false;
  }
}

function score(seed, epoch, nodeId) {
  return createHash("sha256")
    .update(["SNN-MPM-PEER-SAMPLE-v1", seed, String(epoch), nodeId].join("|"))
    .digest("hex");
}

/**
 * Deterministic sampling from a finalized, unpredictable chain randomness seed.
 * This function does NOT generate randomness or prove that the seed is unbiased.
 * The caller must supply a consensus-finalized seed and canonical eligible registry.
 */
export function selectMobileWitnesses({ seed, epoch, candidates, count = 4, minimumStake }) {
  if (typeof seed !== "string" || !HASH.test(seed) ||
      !Number.isSafeInteger(epoch) || epoch < 0 ||
      !Array.isArray(candidates) || candidates.length < MIN_SAMPLE ||
      !Number.isSafeInteger(count) || count < MIN_SAMPLE || count > MAX_SAMPLE ||
      count > candidates.length || typeof minimumStake !== "bigint" || minimumStake <= 0n) {
    fail("MPM_BAD_SELECTION_INPUT", "Peer selection parameters are invalid.");
  }
  const seen = new Set();
  const eligible = [];
  for (const candidate of candidates) {
    if (!hasExactDataKeys(candidate, ["nodeId", "stake"]) ||
        typeof candidate.nodeId !== "string" || !ID.test(candidate.nodeId) ||
        typeof candidate.stake !== "bigint" || candidate.stake < 0n ||
        seen.has(candidate.nodeId)) {
      fail("MPM_BAD_CANDIDATE", "Candidate registry contains malformed or duplicate entries.");
    }
    seen.add(candidate.nodeId);
    if (candidate.stake >= minimumStake) {
      eligible.push({ nodeId: candidate.nodeId, score: score(seed, epoch, candidate.nodeId) });
    }
  }
  if (eligible.length < count) {
    fail("MPM_NOT_ENOUGH_ELIGIBLE", "Not enough eligible peers for the requested witness sample.");
  }
  eligible.sort((a, b) =>
    a.score < b.score ? -1 : a.score > b.score ? 1 :
      a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0
  );
  return Object.freeze(eligible.slice(0, count).map((item) => item.nodeId));
}

/**
 * Deterministic capped reward apportionment.
 * Points are verified work units, not uptime claims. No minting or ledger mutation occurs.
 * Uses capped largest-remainder allocation, with nodeId as deterministic tie-break.
 */
export function calculateMobileRewardShares({ budget, contributions, maxPerNode }) {
  if (typeof budget !== "bigint" || budget < 0n ||
      typeof maxPerNode !== "bigint" || maxPerNode <= 0n ||
      !Array.isArray(contributions)) {
    fail("MPM_BAD_REWARD_INPUT", "Reward budget or contribution input is invalid.");
  }
  const seen = new Set();
  const rows = contributions.map((item) => {
    if (!hasExactDataKeys(item, ["nodeId", "points"]) ||
        typeof item.nodeId !== "string" || !ID.test(item.nodeId) ||
        typeof item.points !== "bigint" || item.points < 0n || seen.has(item.nodeId)) {
      fail("MPM_BAD_CONTRIBUTION", "Contribution list contains malformed or duplicate entries.");
    }
    seen.add(item.nodeId);
    return { nodeId: item.nodeId, points: item.points, amount: 0n, remainder: 0n };
  }).filter((item) => item.points > 0n).sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));

  const capacity = BigInt(rows.length) * maxPerNode;
  let remaining = budget < capacity ? budget : capacity;
  let active = rows.filter((row) => row.points > 0n && row.amount < maxPerNode);
  while (remaining > 0n && active.length > 0) {
    const totalWeight = active.reduce((sum, row) => sum + row.points, 0n);
    let allocated = 0n;
    for (const row of active) {
      const numerator = remaining * row.points;
      const base = numerator / totalWeight;
      row.remainder = numerator % totalWeight;
      const room = maxPerNode - row.amount;
      const grant = base < room ? base : room;
      row.amount += grant;
      allocated += grant;
    }
    remaining -= allocated;
    active = active.filter((row) => row.amount < maxPerNode);
    if (remaining === 0n || active.length === 0) break;

    // Hamilton remainder: at most one extra unit per active recipient in this round.
    const ranked = [...active].sort((a, b) =>
      a.remainder === b.remainder
        ? (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0)
        : a.remainder > b.remainder ? -1 : 1
    );
    let extras = 0n;
    for (const row of ranked) {
      if (remaining === 0n) break;
      if (row.amount < maxPerNode) {
        row.amount += 1n;
        remaining -= 1n;
        extras += 1n;
      }
    }
    if (allocated === 0n && extras === 0n) break;
  }

  const shares = rows.map(({ nodeId, points, amount }) =>
    Object.freeze({ nodeId, points, amount })
  );
  return Object.freeze({
    budget,
    allocated: shares.reduce((sum, row) => sum + row.amount, 0n),
    unallocated: remaining,
    shares: Object.freeze(shares),
    policy: "verified-points-capped-largest-remainder",
  });
}

/**
 * Build a challenge from a deterministic sample. The supplied seed and candidate
 * snapshot must already be finalized by the chain; this helper does not establish
 * randomness finality or network-wide replay protection.
 */
export function createSampledMobileChallenge({
  seed, epoch, candidates, count = 4, minimumStake,
  chainId, issuedAt = Date.now(), expiresAt = issuedAt + 60_000, nonce,
}) {
  const sampledPeerIds = selectMobileWitnesses({
    seed, epoch, candidates, count, minimumStake,
  });
  return createMobileChallenge({
    chainId, epoch, issuedAt, expiresAt, sampledPeerIds, selectionSeed: seed, nonce,
  });
}

/**
 * Build the verifier callback expected by verifyMobileResponse. candidatesForEpoch
 * must read the canonical, finalized eligible registry for that epoch.
 */
export function createMobilePeerSelectionVerifier({ candidatesForEpoch, minimumStake }) {
  if (typeof candidatesForEpoch !== "function" ||
      typeof minimumStake !== "bigint" || minimumStake <= 0n) {
    fail("MPM_BAD_SELECTION_VERIFIER", "Canonical candidate lookup and minimum stake are required.");
  }
  return async (challenge) => {
    try {
      const candidates = await candidatesForEpoch(challenge.epoch);
      const expected = [...selectMobileWitnesses({
        seed: challenge.selectionSeed,
        epoch: challenge.epoch,
        candidates,
        count: challenge.sampledPeerIds.length,
        minimumStake,
      })].sort();
      const actual = [...challenge.sampledPeerIds].sort();
      return expected.length === actual.length &&
        expected.every((peerId, index) => peerId === actual[index]);
    } catch {
      return false;
    }
  };
}
