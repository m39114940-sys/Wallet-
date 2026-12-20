// Deterministic committee partitioning and parallel group routing.
// SECURITY BOUNDARY: randomnessSeed MUST be a verified, unpredictable VRF/beacon output.
// This module does not verify VRF proofs, membership credentials, signatures, or evidence.
// memberTag is an epoch-scoped pseudonym; never pass a legal identity or raw public key here.
import { createHash } from "node:crypto";

const HASH = /^[0-9a-f]{64}$/;
const MAX_MEMBERS = 100_000;
const DOMAIN_ASSIGN = "SNN-VALIDATOR-COMMITTEE-ASSIGN-v1";
const DOMAIN_GROUP = "SNN-VALIDATOR-COMMITTEE-ID-v1";
const DOMAIN_ROUTE = "SNN-VALIDATOR-COMMITTEE-ROUTE-v1";

function fail(code) {
  const error = new TypeError(code);
  error.code = code;
  throw error;
}
function digest(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
// Inputs arriving from the network must be plain JSON-like data records.
// Inspect own property descriptors before reading values so getters/setters cannot
// execute during validation. Proxies cannot be made side-effect-free in JavaScript;
// callers must parse untrusted wire data from JSON/CBOR into fresh plain objects first.
function exactKeys(value, expected) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string")) return false;
  const actual = keys.sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, i) => key !== wanted[i])) return false;
  return actual.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor && descriptor.enumerable === true;
  });
}

function snapshotRecord(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) fail("COMMITTEE_RECORD_INVALID");
  const allowed = new Set([...required, ...optional]);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || !allowed.has(key)) ||
      required.some((key) => !keys.includes(key))) fail("COMMITTEE_RECORD_INVALID");
  const copy = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
      fail("COMMITTEE_RECORD_INVALID");
    }
    copy[key] = descriptor.value;
  }
  return copy;
}

function safeArrayValues(value, maxLength = MAX_MEMBERS) {
  if (!Array.isArray(value) || value.length > maxLength) fail("COMMITTEE_ARRAY_INVALID");
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => key !== "length" &&
      !(typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key)))) {
    fail("COMMITTEE_ARRAY_INVALID");
  }
  const values = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !("value" in descriptor) || descriptor.enumerable !== true) {
      fail("COMMITTEE_ARRAY_INVALID");
    }
    values.push(descriptor.value);
  }
  return values;
}
function validateScope(chainId, committeePurpose) {
  if (typeof chainId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(chainId) ||
      typeof committeePurpose !== "string" || !/^[a-z0-9-]{1,48}$/.test(committeePurpose)) {
    fail("COMMITTEE_SCOPE_INVALID");
  }
}
function validateEpoch(epoch) {
  if (!Number.isSafeInteger(epoch) || epoch < 0) fail("COMMITTEE_EPOCH_INVALID");
}
function validateSeed(seed) {
  if (typeof seed !== "string" || !HASH.test(seed)) fail("COMMITTEE_RANDOMNESS_INVALID");
}
function validateCandidates(candidates, minScore) {
  if (!Number.isSafeInteger(minScore) || minScore < 0 || minScore > 10_000) {
    fail("COMMITTEE_CANDIDATES_INVALID");
  }
  const seen = new Set();
  const valid = [];
  for (const candidate of safeArrayValues(candidates)) {
    if (!exactKeys(candidate, ["memberTag", "score", "eligible"]) ||
        typeof candidate.memberTag !== "string" || !HASH.test(candidate.memberTag) ||
        !Number.isSafeInteger(candidate.score) || candidate.score < 0 || candidate.score > 10_000 ||
        typeof candidate.eligible !== "boolean" || seen.has(candidate.memberTag)) {
      fail("COMMITTEE_CANDIDATE_INVALID");
    }
    seen.add(candidate.memberTag);
    if (candidate.eligible && candidate.score >= minScore) valid.push(candidate);
  }
  return valid;
}
function groupId(chainId, committeePurpose, epoch, index, tags) {
  return digest([DOMAIN_GROUP, chainId, committeePurpose, epoch, index, ...tags].join("|"));
}

/**
 * Split eligible pseudonymous validators into independently operating groups.
 * Group count grows with validator count; group size remains within configured bounds.
 * A group of 4 uses a 3-of-4 threshold; larger groups use floor(2n/3)+1.
 */
export function buildValidatorCommittees({
  chainId, committeePurpose, epoch, randomnessSeed, candidates,
  minScore = 5_000, minGroupSize = 4, maxGroupSize = 7,
}) {
  validateScope(chainId, committeePurpose);
  validateEpoch(epoch);
  validateSeed(randomnessSeed);
  if (!Number.isSafeInteger(minGroupSize) || minGroupSize < 4 ||
      !Number.isSafeInteger(maxGroupSize) || maxGroupSize < minGroupSize ||
      maxGroupSize > 31) fail("COMMITTEE_SIZE_POLICY_INVALID");

  const eligible = validateCandidates(candidates, minScore);
  if (eligible.length < minGroupSize) {
    return Object.freeze({
      chainId, committeePurpose, epoch, groupCount: 0, eligibleCount: eligible.length,
      reason: "INSUFFICIENT_ELIGIBLE_VALIDATORS", groups: Object.freeze([]),
    });
  }

  const groupCount = Math.ceil(eligible.length / maxGroupSize);
  if (Math.floor(eligible.length / groupCount) < minGroupSize) {
    fail("COMMITTEE_PARTITION_UNSAFE");
  }
  const shuffled = eligible.map((candidate) => ({
    ...candidate,
    sortKey: digest([DOMAIN_ASSIGN, chainId, committeePurpose, randomnessSeed, epoch, candidate.memberTag].join("|")),
  })).sort((a, b) => a.sortKey.localeCompare(b.sortKey) || a.memberTag.localeCompare(b.memberTag));

  const buckets = Array.from({ length: groupCount }, () => []);
  // Round-robin distribution after a verifiable pseudorandom ordering avoids a
  // small, predictable tail group and keeps all committee sizes within one member.
  shuffled.forEach((candidate, index) => buckets[index % groupCount].push(candidate));

  const groups = buckets.map((members, index) => {
    const memberTags = members.map((member) => member.memberTag).sort();
    return Object.freeze({
      groupId: groupId(chainId, committeePurpose, epoch, index, memberTags),
      chainId, committeePurpose,
      label: String.fromCharCode(65 + (index % 26)) + (index >= 26 ? String(Math.floor(index / 26)) : ""),
      epoch,
      memberTags: Object.freeze(memberTags),
      size: memberTags.length,
      threshold: Math.floor((2 * memberTags.length) / 3) + 1,
      groupScore: Math.min(...members.map((member) => member.score)),
    });
  });
  return Object.freeze({
    chainId, committeePurpose, epoch, groupCount, eligibleCount: eligible.length, reason: "READY",
    groups: Object.freeze(groups),
  });
}

/**
 * Route one operation to multiple distinct committees in parallel.
 * Cross-group approval threshold is a strict majority; each selected group
 * must independently satisfy its own member threshold.
 */
export function selectParallelValidatorGroups({
  chainId, committeePurpose, epoch, operationId, randomnessSeed, groups, replicationFactor = 2,
}) {
  validateScope(chainId, committeePurpose);
  validateEpoch(epoch);
  validateSeed(randomnessSeed);
  if (typeof operationId !== "string" || !HASH.test(operationId) ||
      !Array.isArray(groups) || groups.length < 2 ||
      !Number.isSafeInteger(replicationFactor) || replicationFactor < 2 ||
      replicationFactor > groups.length || replicationFactor > 5) {
    fail("COMMITTEE_ROUTE_INVALID");
  }
  const seen = new Set();
  for (const group of groups) {
    if (!exactKeys(group, ["groupId", "label", "chainId", "committeePurpose", "epoch", "memberTags", "size", "threshold", "groupScore"]) ||
        !HASH.test(group.groupId ?? "") || group.chainId !== chainId ||
        group.committeePurpose !== committeePurpose || group.epoch !== epoch ||
        !Array.isArray(group.memberTags) || group.memberTags.length !== group.size ||
        group.size < 4 || group.size > 31 ||
        safeArrayValues(group.memberTags, 31).some((tag) => typeof tag !== "string" || !HASH.test(tag)) ||
        new Set(safeArrayValues(group.memberTags, 31)).size !== group.memberTags.length ||
        !Number.isSafeInteger(group.threshold) ||
        group.threshold !== Math.floor((2 * group.size) / 3) + 1 ||
        !Number.isSafeInteger(group.groupScore) || group.groupScore < 0 || group.groupScore > 10_000 ||
        seen.has(group.groupId)) fail("COMMITTEE_GROUP_INVALID");
    seen.add(group.groupId);
  }
  const selected = [...groups].sort((a, b) => {
    const ka = digest([DOMAIN_ROUTE, chainId, committeePurpose, randomnessSeed, epoch, operationId, a.groupId].join("|"));
    const kb = digest([DOMAIN_ROUTE, chainId, committeePurpose, randomnessSeed, epoch, operationId, b.groupId].join("|"));
    return ka.localeCompare(kb) || a.groupId.localeCompare(b.groupId);
  }).slice(0, replicationFactor);
  return Object.freeze({
    chainId, committeePurpose, epoch, operationId,
    selectedGroupIds: Object.freeze(selected.map((group) => group.groupId)),
    requiredGroupApprovals: Math.floor(replicationFactor / 2) + 1,
    groupThresholds: Object.freeze(selected.map((group) => Object.freeze({
      groupId: group.groupId, threshold: group.threshold, size: group.size,
    }))),
  });
}

/**
 * Apply a bounded shared reputation consequence after independently verified
 * group-level fault evidence. This does NOT slash stake or prove every member
 * personally malicious. Individual financial slashing requires attributable proof.
 */
export function applyVerifiedGroupPenalty(untrustedInput) {
  const input = snapshotRecord(untrustedInput,
    ["group", "currentGroupScore", "memberScores", "evidenceDigest"],
    ["groupPenalty", "memberPenalty"]);
  const {
    group, currentGroupScore, memberScores, evidenceDigest,
    groupPenalty = 1_000, memberPenalty = 100,
  } = input;
  if (!exactKeys(group, ["groupId", "chainId", "committeePurpose", "label", "epoch", "memberTags", "size", "threshold", "groupScore"]) ||
      !HASH.test(group.groupId ?? "") || !Array.isArray(group.memberTags) || group.memberTags.length < 4 ||
      group.memberTags.length > 31 ||
      safeArrayValues(group.memberTags, 31).some((tag) => typeof tag !== "string" || !HASH.test(tag)) ||
      new Set(safeArrayValues(group.memberTags, 31)).size !== group.memberTags.length ||
      !HASH.test(evidenceDigest ?? "") ||
      !Number.isSafeInteger(currentGroupScore) || currentGroupScore < 0 || currentGroupScore > 10_000 ||
      !Number.isSafeInteger(groupPenalty) || groupPenalty < 1 || groupPenalty > 10_000 ||
      !Number.isSafeInteger(memberPenalty) || memberPenalty < 0 || memberPenalty > 500 ||
      !exactKeys(memberScores, group.memberTags)) fail("COMMITTEE_PENALTY_INPUT_INVALID");
  const nextMemberScores = {};
  for (const tag of group.memberTags) {
    const descriptor = Object.getOwnPropertyDescriptor(memberScores, tag);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("COMMITTEE_MEMBER_SCORE_INVALID");
    const score = descriptor.value;
    if (!Number.isSafeInteger(score) || score < 0 || score > 10_000) fail("COMMITTEE_MEMBER_SCORE_INVALID");
    nextMemberScores[tag] = Math.max(0, score - memberPenalty);
  }
  return Object.freeze({
    evidenceDigest,
    groupId: group.groupId,
    previousGroupScore: currentGroupScore,
    nextGroupScore: Math.max(0, currentGroupScore - groupPenalty),
    groupPenalty,
    memberPenalty,
    memberScores: Object.freeze(nextMemberScores),
    stakeSlashAuthorized: false,
    requiresIndependentEvidenceVerification: true,
  });
}
