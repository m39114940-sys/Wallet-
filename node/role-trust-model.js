// PIECE 21: network role and anchor trust-tier model.
//
// This is a pure, fail-closed policy module. It is not wired into consensus or
// node startup. The default network behaviour is unchanged; opt-in activation
// requires owner approval and a separate pre-Genesis validation path.
export const ROLE_MODEL_VERSION = "piece21-role-trust-v1";

export const NETWORK_ROLES = Object.freeze({
  PRODUCER: "producer",
  VALIDATOR: "validator",
  ANCHOR: "anchor",
  WITNESS: "witness",
  MINER: "miner",
});

export const ROLE_LIST = Object.freeze(Object.values(NETWORK_ROLES));

export const PLATFORMS = Object.freeze({
  SERVER: "server",
  PHONE: "phone",
});

export const PLATFORM_ALLOWED_ROLES = Object.freeze({
  [PLATFORMS.SERVER]: ROLE_LIST,
  [PLATFORMS.PHONE]: Object.freeze([NETWORK_ROLES.MINER, NETWORK_ROLES.WITNESS]),
});

export const ANCHOR_TRUST_TIERS = Object.freeze({
  INDEPENDENT_OPERATOR: "independent-operator",
  SHARED_HOSTING_OPERATOR: "shared-hosting-operator",
  SELF_HOSTED_SINGLE_MACHINE: "self-hosted-single-machine",
});

// Only an independent operator can satisfy anchor quorum. Shared hosting and a
// self-hosted single machine are allowed at most a limited share of configured
// seats and count as zero independent quorum members.
export const ANCHOR_TRUST_TIER_POLICY = Object.freeze({
  [ANCHOR_TRUST_TIERS.INDEPENDENT_OPERATOR]: Object.freeze({
    quorumEligible: true,
    maxQuorumFractionBps: 10_000,
    maxSeatFractionBps: 10_000,
  }),
  [ANCHOR_TRUST_TIERS.SHARED_HOSTING_OPERATOR]: Object.freeze({
    quorumEligible: false,
    maxQuorumFractionBps: 0,
    maxSeatFractionBps: 3333,
  }),
  [ANCHOR_TRUST_TIERS.SELF_HOSTED_SINGLE_MACHINE]: Object.freeze({
    quorumEligible: false,
    maxQuorumFractionBps: 0,
    maxSeatFractionBps: 2500,
  }),
});

export const FORBIDDEN_ROLE_PAIRS = Object.freeze([
  Object.freeze([NETWORK_ROLES.PRODUCER, NETWORK_ROLES.VALIDATOR]),
  Object.freeze([NETWORK_ROLES.PRODUCER, NETWORK_ROLES.ANCHOR]),
  Object.freeze([NETWORK_ROLES.VALIDATOR, NETWORK_ROLES.ANCHOR]),
  Object.freeze([NETWORK_ROLES.ANCHOR, NETWORK_ROLES.WITNESS]),
]);

export const ROLE_MODEL_CODES = Object.freeze({
  invalid: "ROLE_MODEL_INVALID",
  identityInvalid: "ROLE_MODEL_IDENTITY_INVALID",
  unknownRole: "ROLE_MODEL_UNKNOWN_ROLE",
  duplicateRole: "ROLE_MODEL_DUPLICATE_ROLE",
  platformInvalid: "ROLE_MODEL_PLATFORM_INVALID",
  platformUnsupported: "ROLE_MODEL_PLATFORM_UNSUPPORTED",
  forbiddenCombination: "ROLE_MODEL_FORBIDDEN_COMBINATION",
  tierInvalid: "ROLE_MODEL_TIER_INVALID",
  tierNotQuorum: "ROLE_MODEL_TIER_NOT_QUORUM",
  tierQuorumFraction: "ROLE_MODEL_TIER_QUORUM_FRACTION",
  conflictProducerValidator: "ROLE_MODEL_CONFLICT_PRODUCER_VALIDATOR",
  conflictProducerAnchor: "ROLE_MODEL_CONFLICT_PRODUCER_ANCHOR",
  conflictValidatorAnchor: "ROLE_MODEL_CONFLICT_VALIDATOR_ANCHOR",
  conflictAnchorWitness: "ROLE_MODEL_CONFLICT_ANCHOR_WITNESS",
  conflictSelfAttestation: "ROLE_MODEL_CONFLICT_SELF_ATTESTATION",
  conflictDuplicateRole: "ROLE_MODEL_CONFLICT_DUPLICATE_ROLE",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function rolePairCode(first, second) {
  const pair = new Set([first, second]);
  if (pair.has(NETWORK_ROLES.PRODUCER) && pair.has(NETWORK_ROLES.VALIDATOR)) {
    return ROLE_MODEL_CODES.conflictProducerValidator;
  }
  if (pair.has(NETWORK_ROLES.PRODUCER) && pair.has(NETWORK_ROLES.ANCHOR)) {
    return ROLE_MODEL_CODES.conflictProducerAnchor;
  }
  if (pair.has(NETWORK_ROLES.VALIDATOR) && pair.has(NETWORK_ROLES.ANCHOR)) {
    return ROLE_MODEL_CODES.conflictValidatorAnchor;
  }
  if (pair.has(NETWORK_ROLES.ANCHOR) && pair.has(NETWORK_ROLES.WITNESS)) {
    return ROLE_MODEL_CODES.conflictAnchorWitness;
  }
  return null;
}

export function roleAllowedOnPlatform(role, platform) {
  const allowed = PLATFORM_ALLOWED_ROLES[platform];
  return Array.isArray(allowed) && allowed.includes(role);
}

export function anchorTierPolicy(tier) {
  const policy = ANCHOR_TRUST_TIER_POLICY[tier];
  if (!policy) fail(ROLE_MODEL_CODES.tierInvalid);
  return policy;
}

export function assertAnchorQuorumEligible(tier, fractionBps = 10_000) {
  const policy = anchorTierPolicy(tier);
  if (!policy.quorumEligible) fail(ROLE_MODEL_CODES.tierNotQuorum);
  if (!Number.isSafeInteger(fractionBps) || fractionBps < 0 ||
      fractionBps > policy.maxQuorumFractionBps) {
    fail(ROLE_MODEL_CODES.tierQuorumFraction);
  }
  return true;
}

export function anchorSeatShareBps(tier) {
  return anchorTierPolicy(tier).maxSeatFractionBps;
}

export function validateRoleAssignment(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail(ROLE_MODEL_CODES.invalid);
  }
  if (!nonEmptyString(input.participantId) || !nonEmptyString(input.operatorId)) {
    fail(ROLE_MODEL_CODES.identityInvalid);
  }
  if (!Array.isArray(input.roles) || input.roles.length === 0 || input.roles.length > ROLE_LIST.length) {
    fail(ROLE_MODEL_CODES.invalid);
  }
  const seenRoles = new Set();
  const roles = [];
  for (const value of input.roles) {
    if (typeof value !== "string" || !ROLE_LIST.includes(value)) fail(ROLE_MODEL_CODES.unknownRole);
    if (seenRoles.has(value)) fail(ROLE_MODEL_CODES.duplicateRole);
    seenRoles.add(value);
    roles.push(value);
  }
  if (!Object.values(PLATFORMS).includes(input.platform)) fail(ROLE_MODEL_CODES.platformInvalid);
  for (const role of roles) {
    if (!roleAllowedOnPlatform(role, input.platform)) fail(ROLE_MODEL_CODES.platformUnsupported);
  }
  for (let i = 0; i < roles.length; i += 1) {
    for (let j = i + 1; j < roles.length; j += 1) {
      if (rolePairCode(roles[i], roles[j])) fail(ROLE_MODEL_CODES.forbiddenCombination);
    }
  }
  let trustTier = null;
  let quorumEligible = false;
  let maxQuorumFractionBps = 0;
  let maxSeatFractionBps = 0;
  if (seenRoles.has(NETWORK_ROLES.ANCHOR)) {
    const policy = anchorTierPolicy(input.trustTier);
    trustTier = input.trustTier;
    quorumEligible = policy.quorumEligible;
    maxQuorumFractionBps = policy.maxQuorumFractionBps;
    maxSeatFractionBps = policy.maxSeatFractionBps;
  } else if (input.trustTier !== undefined && input.trustTier !== null) {
    anchorTierPolicy(input.trustTier);
  }
  return Object.freeze({
    version: ROLE_MODEL_VERSION,
    participantId: input.participantId,
    operatorId: input.operatorId,
    roles: Object.freeze(roles),
    platform: input.platform,
    trustTier,
    quorumEligible,
    maxQuorumFractionBps,
    maxSeatFractionBps,
  });
}

// Pure duty-level conflict check. Duties for one round may not put a producer
// and validator/anchor, or a validator and anchor, under one operator identity;
// an anchor may not attest a block or segment owned by its own operator.
export function assertConflictFreeDuties(duties) {
  if (!Array.isArray(duties)) fail(ROLE_MODEL_CODES.invalid);
  const byRound = new Map();
  for (const duty of duties) {
    if (duty === null || typeof duty !== "object" || Array.isArray(duty)) fail(ROLE_MODEL_CODES.invalid);
    if (!nonEmptyString(duty.operatorId)) fail(ROLE_MODEL_CODES.identityInvalid);
    if (typeof duty.role !== "string" || !ROLE_LIST.includes(duty.role)) fail(ROLE_MODEL_CODES.unknownRole);
    if (duty.role === NETWORK_ROLES.ANCHOR &&
        (duty.segmentOwnerOperatorId === duty.operatorId || duty.blockProducerOperatorId === duty.operatorId)) {
      fail(ROLE_MODEL_CODES.conflictSelfAttestation);
    }
    const roundKey = `${duty.height ?? ""}|${duty.round ?? ""}`;
    if (!byRound.has(roundKey)) byRound.set(roundKey, new Map());
    const operators = byRound.get(roundKey);
    if (!operators.has(duty.operatorId)) operators.set(duty.operatorId, new Map());
    const roleMap = operators.get(duty.operatorId);
    if (roleMap.has(duty.role)) fail(ROLE_MODEL_CODES.conflictDuplicateRole);
    roleMap.set(duty.role, duty);
  }
  for (const operators of byRound.values()) {
    for (const [operatorId, roleMap] of operators) {
      const roles = [...roleMap.keys()];
      for (let i = 0; i < roles.length; i += 1) {
        for (let j = i + 1; j < roles.length; j += 1) {
          const code = rolePairCode(roles[i], roles[j]);
          if (code) fail(code);
        }
      }
      if (operatorId.length === 0) fail(ROLE_MODEL_CODES.identityInvalid);
    }
  }
  return true;
}

export const assertNoDutyConflict = assertConflictFreeDuties;
