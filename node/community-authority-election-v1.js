// Deterministic community-authority seat election over a finalized V3 validator snapshot.
// This module is a pure reference engine: it does not mutate consensus state or authorize signing.
// A future V4 transition must commit the selected seat and policy into the state root before use.
import { createHash } from "node:crypto";
import { validatorRegistryRootV3, ZERO_COMMITMENT_V3 } from "../chain/stateroot-v3.js";
import { canonicalJson } from "../chain/crypto.js";

const HEX_64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const UNITS = /^(0|[1-9][0-9]*)$/;
const POLICY_KEYS = [
  "version",
  "reputationPolicyVersion",
  "minimumTrustScoreBps",
  "minimumLockedStakeUnits",
  "requireVerifiedOperatorGroup",
];

export class CommunityAuthorityElectionError extends Error {
  constructor(code) {
    super(code);
    this.name = "CommunityAuthorityElectionError";
    this.code = code;
  }
}

function fail(code) {
  throw new CommunityAuthorityElectionError(code);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === keys.slice().sort().join("|");
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function validatePolicy(policy) {
  if (!exactKeys(policy, POLICY_KEYS) ||
      !Number.isSafeInteger(policy.version) || policy.version < 1 ||
      !Number.isSafeInteger(policy.reputationPolicyVersion) || policy.reputationPolicyVersion < 1 ||
      !Number.isSafeInteger(policy.minimumTrustScoreBps) ||
      policy.minimumTrustScoreBps < 0 || policy.minimumTrustScoreBps > 10_000 ||
      typeof policy.minimumLockedStakeUnits !== "string" ||
      !UNITS.test(policy.minimumLockedStakeUnits) || BigInt(policy.minimumLockedStakeUnits) === 0n ||
      typeof policy.requireVerifiedOperatorGroup !== "boolean") {
    fail("COMMUNITY_AUTHORITY_POLICY_INVALID");
  }
  return Object.freeze({
    ...policy,
    minimumLockedStake: BigInt(policy.minimumLockedStakeUnits),
  });
}

function validateExclusions(values, code) {
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string" || !HEX_64.test(value)) ||
      new Set(values).size !== values.length) {
    fail(code);
  }
  return new Set(values);
}

function tieBreakHash({ chainId, registryRoot, validatorPublicKey, record }) {
  // This is a deterministic tie-break, NOT a randomness beacon or a VRF.
  // Keys and identity claims must be committed before the snapshot is finalized.
  return hash(canonicalJson({
    domain: "SNN-COMMUNITY-AUTHORITY-TIEBREAK-v1",
    chainId,
    registryRoot,
    validatorPublicKey,
    identityCommitment: record.identityCommitment,
    operatorCommitment: record.operatorCommitment,
  }));
}

/**
 * Select the community authority from an immutable, finalized V3 validator snapshot.
 *
 * Highest finalized trustScoreBps wins. If the incumbent remains tied for the highest
 * score, it retains the seat to prevent needless churn. Otherwise a domain-separated
 * deterministic hash breaks ties among the highest-scoring challengers.
 *
 * operatorGroupCommitment === ZERO_COMMITMENT_V3 means UNKNOWN, never independent.
 * When policy.requireVerifiedOperatorGroup is true, unknown-group candidates are excluded.
 * A nonzero group commitment is only as trustworthy as the separate consensus mechanism
 * that verified and committed it; this function does not create that proof.
 */
export function selectCommunityAuthorityV1({
  chainId,
  epoch,
  policy: policyRaw,
  stakes,
  jailed,
  registry,
  incumbentValidatorPublicKey = null,
  excludedOperatorCommitments = [],
  excludedOperatorGroupCommitments = [],
}) {
  if (typeof chainId !== "string" || !ID.test(chainId) ||
      !Number.isSafeInteger(epoch) || epoch < 0 ||
      !(stakes instanceof Map) || !(jailed instanceof Set) || !(registry instanceof Map)) {
    fail("COMMUNITY_AUTHORITY_SNAPSHOT_INVALID");
  }
  if (incumbentValidatorPublicKey !== null &&
      (typeof incumbentValidatorPublicKey !== "string" || !HEX_64.test(incumbentValidatorPublicKey))) {
    fail("COMMUNITY_AUTHORITY_INCUMBENT_INVALID");
  }

  const policy = validatePolicy(policyRaw);
  const excludedOperators = validateExclusions(
    excludedOperatorCommitments,
    "COMMUNITY_AUTHORITY_OPERATOR_EXCLUSIONS_INVALID",
  );
  const excludedGroups = validateExclusions(
    excludedOperatorGroupCommitments,
    "COMMUNITY_AUTHORITY_GROUP_EXCLUSIONS_INVALID",
  );

  for (const [publicKey, stake] of stakes) {
    if (typeof publicKey !== "string" || !HEX_64.test(publicKey) ||
        typeof stake !== "bigint" || stake <= 0n) {
      fail("COMMUNITY_AUTHORITY_STAKE_SNAPSHOT_INVALID");
    }
  }

  // Recomputing the root ensures all nodes rank the same state, not a caller-supplied
  // candidate list. The root is derived from the complete registry and stake snapshot.
  const registryRoot = validatorRegistryRootV3(stakes, jailed, registry);
  const operatorOwners = new Map();
  const identityOwners = new Map();

  for (const [publicKey, record] of registry) {
    if (record.operatorCommitment !== ZERO_COMMITMENT_V3) {
      const owner = operatorOwners.get(record.operatorCommitment);
      if (owner && owner !== publicKey) fail("COMMUNITY_AUTHORITY_DUPLICATE_OPERATOR_COMMITMENT");
      operatorOwners.set(record.operatorCommitment, publicKey);
    }
    if (record.identityCommitment !== ZERO_COMMITMENT_V3) {
      const owner = identityOwners.get(record.identityCommitment);
      if (owner && owner !== publicKey) fail("COMMUNITY_AUTHORITY_DUPLICATE_IDENTITY_CLAIM");
      identityOwners.set(record.identityCommitment, publicKey);
    }
  }

  const eligible = [];
  const rejected = [];
  for (const [validatorPublicKey, record] of registry) {
    let reason = null;
    if (record.status !== "active" || jailed.has(validatorPublicKey)) {
      reason = "VALIDATOR_NOT_ACTIVE";
    } else if (record.policyVersion !== policy.reputationPolicyVersion) {
      reason = "REPUTATION_POLICY_VERSION_MISMATCH";
    } else if (record.trustScoreBps < policy.minimumTrustScoreBps) {
      reason = "TRUST_SCORE_BELOW_THRESHOLD";
    } else if (stakes.get(validatorPublicKey) < policy.minimumLockedStake ||
        record.lockedStake < policy.minimumLockedStake) {
      reason = "LOCKED_STAKE_BELOW_THRESHOLD";
    } else if (record.operatorCommitment === ZERO_COMMITMENT_V3 ||
        record.identityCommitment === ZERO_COMMITMENT_V3) {
      reason = "OPERATOR_ENROLLMENT_MISSING";
    } else if (excludedOperators.has(record.operatorCommitment)) {
      reason = "OPERATOR_ALREADY_HOLDS_FIXED_AUTHORITY";
    } else if (policy.requireVerifiedOperatorGroup) {
      // A nonzero commitment is not, by itself, a verified independence proof.
      // This module has no proof-verification path, so strict mode always fails closed.
      reason = record.operatorGroupCommitment === ZERO_COMMITMENT_V3
        ? "OPERATOR_GROUP_INDEPENDENCE_UNKNOWN"
        : "OPERATOR_GROUP_PROOF_NOT_VERIFIABLE";
    } else if (record.operatorGroupCommitment !== ZERO_COMMITMENT_V3 &&
        excludedGroups.has(record.operatorGroupCommitment)) {
      reason = "OPERATOR_GROUP_ALREADY_HOLDS_FIXED_AUTHORITY";
    }

    if (reason) {
      rejected.push(Object.freeze({ validatorPublicKey, reason }));
      continue;
    }

    eligible.push(Object.freeze({
      validatorPublicKey,
      trustScoreBps: record.trustScoreBps,
      operatorGroupStatus: "UNKNOWN",
      tieBreakHash: tieBreakHash({ chainId, registryRoot, validatorPublicKey, record }),
    }));
  }

  eligible.sort((a, b) =>
    b.trustScoreBps - a.trustScoreBps ||
    (a.tieBreakHash < b.tieBreakHash ? -1 : a.tieBreakHash > b.tieBreakHash ? 1 : 0) ||
    (a.validatorPublicKey < b.validatorPublicKey ? -1 : a.validatorPublicKey > b.validatorPublicKey ? 1 : 0));

  let selected = null;
  if (eligible.length > 0) {
    const highestScore = eligible[0].trustScoreBps;
    const top = eligible.filter((candidate) => candidate.trustScoreBps === highestScore);
    const incumbent = top.find((candidate) => candidate.validatorPublicKey === incumbentValidatorPublicKey);
    selected = incumbent ?? top[0];
  }

  const selectionPayload = {
    domain: "SNN-COMMUNITY-AUTHORITY-SELECTION-v1",
    chainId,
    epoch,
    policy: policyRaw,
    registryRoot,
    selectedValidatorPublicKey: selected?.validatorPublicKey ?? null,
    selectedTrustScoreBps: selected?.trustScoreBps ?? null,
    eligibleValidatorPublicKeys: eligible.map((candidate) => candidate.validatorPublicKey).sort(),
  };

  return Object.freeze({
    status: selected ? "SELECTED" : "NO_ELIGIBLE_CANDIDATE",
    chainId,
    epoch,
    policyVersion: policy.version,
    reputationPolicyVersion: policy.reputationPolicyVersion,
    registryRoot,
    selected: selected ? Object.freeze({ ...selected }) : null,
    eligible: Object.freeze(eligible),
    rejected: Object.freeze(rejected),
    tieBreakMode: "DETERMINISTIC_HASH_NOT_RANDOM",
    operatorIndependenceGuarantee: "UNKNOWN",
    selectionDigest: hash(canonicalJson(selectionPayload)),
  });
}
