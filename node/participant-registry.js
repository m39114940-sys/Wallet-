// PIECE 21: join, exclusion, suspension and re-admission rules.
//
// Pure, isolated registry. It is not wired into ChainNode or CLI. The feature
// flag defaults OFF; a future wiring must call normalizeParticipantPolicy before
// Genesis/storage work. Registration itself requires a pre-Genesis context.
import { createPublicKey, verify as verifySignature } from "node:crypto";
import {
  NETWORK_ROLES,
  ROLE_LIST,
  PLATFORMS,
  ANCHOR_TRUST_TIERS,
  anchorTierPolicy,
  roleAllowedOnPlatform,
} from "./role-trust-model.js";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const IDENTIFIER = /^[A-Za-z0-9._:-]{1,128}$/;
const SOURCE = /^[A-Za-z0-9._:[\]-]{1,256}$/;
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const CHALLENGE_DOMAIN = "SNN-P21-JOIN-CHALLENGE-v1";
const ROLE_SET = new Set(ROLE_LIST);
const TIER_SET = new Set(Object.values(ANCHOR_TRUST_TIERS));

export const DEFAULT_PARTICIPANT_POLICY = Object.freeze({
  enabled: false,
  protocolVersion: "piece21-v1",
  minimumStake: "1",
  minimumAnchorBond: "1",
  minimumWitnessBond: "0",
  maxParticipantsPerOperator: 2,
  maxParticipantsPerSource: 4,
  maxTotalParticipants: 256,
  outageSuspendAfterRounds: 3,
  outageRecoveryRounds: 2,
});

export const PARTICIPANT_CODES = Object.freeze({
  policyInvalid: "PARTICIPANT_POLICY_INVALID",
  policyDisabled: "PARTICIPANT_POLICY_DISABLED",
  identityMissing: "PARTICIPANT_IDENTITY_MISSING",
  identityInvalid: "PARTICIPANT_IDENTITY_INVALID",
  identityDuplicate: "PARTICIPANT_IDENTITY_DUPLICATE",
  keyInvalid: "PARTICIPANT_KEY_INVALID",
  keyControlUnverified: "PARTICIPANT_KEY_CONTROL_UNVERIFIED",
  challengeMismatch: "PARTICIPANT_CHALLENGE_MISMATCH",
  roleInvalid: "PARTICIPANT_ROLE_INVALID",
  platformUnsupported: "PARTICIPANT_PLATFORM_UNSUPPORTED",
  trustTierInvalid: "PARTICIPANT_TRUST_TIER_INVALID",
  protocolVersionUnsupported: "PARTICIPANT_PROTOCOL_VERSION_UNSUPPORTED",
  stakeInvalid: "PARTICIPANT_STAKE_INVALID",
  stakeInsufficient: "PARTICIPANT_STAKE_INSUFFICIENT",
  bondInvalid: "PARTICIPANT_BOND_INVALID",
  bondInsufficient: "PARTICIPANT_BOND_INSUFFICIENT",
  preGenesisRequired: "PARTICIPANT_PRE_GENESIS_REQUIRED",
  sourceInvalid: "PARTICIPANT_SOURCE_INVALID",
  operatorCap: "PARTICIPANT_OPERATOR_CAP",
  sourceCap: "PARTICIPANT_SOURCE_CAP",
  totalCap: "PARTICIPANT_TOTAL_CAP",
  banned: "PARTICIPANT_BANNED",
  evidenceFlagged: "PARTICIPANT_EVIDENCE_FLAGGED",
  equivocation: "PARTICIPANT_EQUIVOCATION_EVIDENCE",
  outageSuspended: "PARTICIPANT_OUTAGE_SUSPENDED",
  outageRecoveryPending: "PARTICIPANT_OUTAGE_RECOVERY_PENDING",
  outageInvalid: "PARTICIPANT_OUTAGE_INVALID",
  evidenceMissing: "PARTICIPANT_EVIDENCE_MISSING",
  exclusionInvalid: "PARTICIPANT_EXCLUSION_INVALID",
  notFound: "PARTICIPANT_NOT_FOUND",
});

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function decimalString(value, fallback, invalidCode) {
  const candidate = value === undefined || value === null ? fallback : value;
  const text = typeof candidate === "bigint" ? candidate.toString() : candidate;
  if (typeof text !== "string" || !DECIMAL.test(text)) fail(invalidCode);
  return text;
}

export function normalizeParticipantPolicy(options = {}) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    fail(PARTICIPANT_CODES.policyInvalid);
  }
  const enabled = options.enabled ?? DEFAULT_PARTICIPANT_POLICY.enabled;
  if (typeof enabled !== "boolean") fail(PARTICIPANT_CODES.policyInvalid);
  const protocolVersion = options.protocolVersion ?? DEFAULT_PARTICIPANT_POLICY.protocolVersion;
  if (!nonEmptyString(protocolVersion) || protocolVersion.length > 64) fail(PARTICIPANT_CODES.policyInvalid);
  const minimumStake = decimalString(options.minimumStake, DEFAULT_PARTICIPANT_POLICY.minimumStake, PARTICIPANT_CODES.policyInvalid);
  const minimumAnchorBond = decimalString(options.minimumAnchorBond, DEFAULT_PARTICIPANT_POLICY.minimumAnchorBond, PARTICIPANT_CODES.policyInvalid);
  const minimumWitnessBond = decimalString(options.minimumWitnessBond, DEFAULT_PARTICIPANT_POLICY.minimumWitnessBond, PARTICIPANT_CODES.policyInvalid);
  const maxParticipantsPerOperator = options.maxParticipantsPerOperator ?? DEFAULT_PARTICIPANT_POLICY.maxParticipantsPerOperator;
  const maxParticipantsPerSource = options.maxParticipantsPerSource ?? DEFAULT_PARTICIPANT_POLICY.maxParticipantsPerSource;
  const maxTotalParticipants = options.maxTotalParticipants ?? DEFAULT_PARTICIPANT_POLICY.maxTotalParticipants;
  const outageSuspendAfterRounds = options.outageSuspendAfterRounds ?? DEFAULT_PARTICIPANT_POLICY.outageSuspendAfterRounds;
  const outageRecoveryRounds = options.outageRecoveryRounds ?? DEFAULT_PARTICIPANT_POLICY.outageRecoveryRounds;
  const integerRules = [
    [maxParticipantsPerOperator, 1, 100],
    [maxParticipantsPerSource, 1, 1_000],
    [maxTotalParticipants, 1, 10_000],
    [outageSuspendAfterRounds, 1, 1_000],
    [outageRecoveryRounds, 0, 1_000],
  ];
  for (const [value, min, max] of integerRules) {
    if (!Number.isSafeInteger(value) || value < min || value > max) fail(PARTICIPANT_CODES.policyInvalid);
  }
  if (BigInt(minimumStake) < 1n || BigInt(minimumAnchorBond) < 1n) fail(PARTICIPANT_CODES.policyInvalid);
  return Object.freeze({
    enabled,
    protocolVersion,
    minimumStake,
    minimumAnchorBond,
    minimumWitnessBond,
    maxParticipantsPerOperator,
    maxParticipantsPerSource,
    maxTotalParticipants,
    outageSuspendAfterRounds,
    outageRecoveryRounds,
  });
}

export function registrationChallenge({
  chainId, participantId, operatorId, role, publicKey, protocolVersion,
}) {
  if (!nonEmptyString(chainId)) fail(PARTICIPANT_CODES.identityInvalid);
  if (!nonEmptyString(participantId) || !nonEmptyString(operatorId)) fail(PARTICIPANT_CODES.identityMissing);
  if (typeof role !== "string" || !ROLE_SET.has(role)) fail(PARTICIPANT_CODES.roleInvalid);
  if (typeof publicKey !== "string" || !HASH.test(publicKey)) fail(PARTICIPANT_CODES.keyInvalid);
  if (!nonEmptyString(protocolVersion)) fail(PARTICIPANT_CODES.protocolVersionUnsupported);
  return [CHALLENGE_DOMAIN, chainId, participantId, operatorId, role, publicKey, protocolVersion].join("|");
}

function verifyKeyControl(publicKey, challenge, signature) {
  if (typeof signature !== "string" || !SIGNATURE.test(signature)) {
    fail(PARTICIPANT_CODES.keyControlUnverified);
  }
  try {
    const key = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey, "hex")]),
      format: "der",
      type: "spki",
    });
    const ok = verifySignature(null, Buffer.from(challenge, "utf8"), key, Buffer.from(signature, "hex"));
    if (!ok) fail(PARTICIPANT_CODES.keyControlUnverified);
  } catch (error) {
    if (error && error.code === PARTICIPANT_CODES.keyControlUnverified) throw error;
    fail(PARTICIPANT_CODES.keyControlUnverified);
  }
}

export function validateRegistration(registration, policyInput = {}, context = {}) {
  const policy = normalizeParticipantPolicy(policyInput);
  if (!policy.enabled) fail(PARTICIPANT_CODES.policyDisabled);
  if (registration === null || typeof registration !== "object" || Array.isArray(registration)) {
    fail(PARTICIPANT_CODES.identityMissing);
  }
  if (context === null || typeof context !== "object" || Array.isArray(context) || context.phase !== "pre-genesis") {
    fail(PARTICIPANT_CODES.preGenesisRequired);
  }
  if (!nonEmptyString(context.chainId)) fail(PARTICIPANT_CODES.identityInvalid);
  const participantId = registration.participantId;
  const operatorId = registration.operatorId;
  if (!nonEmptyString(participantId) || !nonEmptyString(operatorId)) {
    fail(participantId === undefined || operatorId === undefined
      ? PARTICIPANT_CODES.identityMissing : PARTICIPANT_CODES.identityInvalid);
  }
  if (!IDENTIFIER.test(participantId) || !IDENTIFIER.test(operatorId)) {
    fail(PARTICIPANT_CODES.identityInvalid);
  }
  const role = registration.role;
  if (typeof role !== "string" || !ROLE_SET.has(role)) fail(PARTICIPANT_CODES.roleInvalid);
  const platform = registration.platform;
  if (!Object.values(PLATFORMS).includes(platform) || !roleAllowedOnPlatform(role, platform)) {
    fail(PARTICIPANT_CODES.platformUnsupported);
  }
  let trustTier = null;
  if (role === NETWORK_ROLES.ANCHOR) {
    if (typeof registration.trustTier !== "string" || !TIER_SET.has(registration.trustTier)) {
      fail(PARTICIPANT_CODES.trustTierInvalid);
    }
    trustTier = registration.trustTier;
  } else if (registration.trustTier !== undefined && registration.trustTier !== null) {
    fail(PARTICIPANT_CODES.trustTierInvalid);
  }
  if (registration.protocolVersion !== policy.protocolVersion) {
    fail(PARTICIPANT_CODES.protocolVersionUnsupported);
  }
  if (typeof registration.publicKey !== "string" || !HASH.test(registration.publicKey)) {
    fail(PARTICIPANT_CODES.keyInvalid);
  }
  const expectedChallenge = registrationChallenge({
    chainId: context.chainId,
    participantId,
    operatorId,
    role,
    publicKey: registration.publicKey,
    protocolVersion: policy.protocolVersion,
  });
  if (registration.challenge !== expectedChallenge) fail(PARTICIPANT_CODES.challengeMismatch);
  verifyKeyControl(registration.publicKey, expectedChallenge, registration.signature);

  const source = context.source ?? registration.source;
  if (typeof source !== "string" || !SOURCE.test(source)) fail(PARTICIPANT_CODES.sourceInvalid);

  let stake = null;
  if (role === NETWORK_ROLES.VALIDATOR) {
    stake = decimalString(registration.stake, "0", PARTICIPANT_CODES.stakeInvalid);
    if (BigInt(stake) < BigInt(policy.minimumStake)) fail(PARTICIPANT_CODES.stakeInsufficient);
  } else if (registration.stake !== undefined && registration.stake !== null) {
    decimalString(registration.stake, "0", PARTICIPANT_CODES.stakeInvalid);
  }

  let bond = null;
  if (role === NETWORK_ROLES.ANCHOR) {
    bond = decimalString(registration.bond, "0", PARTICIPANT_CODES.bondInvalid);
    if (BigInt(bond) < BigInt(policy.minimumAnchorBond)) fail(PARTICIPANT_CODES.bondInsufficient);
  } else if (role === NETWORK_ROLES.WITNESS) {
    bond = decimalString(registration.bond, "0", PARTICIPANT_CODES.bondInvalid);
    if (BigInt(bond) < BigInt(policy.minimumWitnessBond)) fail(PARTICIPANT_CODES.bondInsufficient);
  } else if (registration.bond !== undefined && registration.bond !== null) {
    decimalString(registration.bond, "0", PARTICIPANT_CODES.bondInvalid);
  }

  let quorumEligible = false;
  if (trustTier) {
    const tierPolicy = anchorTierPolicy(trustTier);
    quorumEligible = tierPolicy.quorumEligible;
  }
  return Object.freeze({
    participantId,
    operatorId,
    role,
    publicKey: registration.publicKey,
    platform,
    trustTier,
    quorumEligible,
    protocolVersion: policy.protocolVersion,
    source,
    stake,
    bond,
  });
}

function hasEvidence(value) {
  if (nonEmptyString(value)) return true;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return nonEmptyString(value.reference) || nonEmptyString(value.digest) || nonEmptyString(value.reason);
  }
  return false;
}

function existingRejection(record) {
  if (record.reasonCode === PARTICIPANT_CODES.banned) return PARTICIPANT_CODES.banned;
  if (record.reasonCode === PARTICIPANT_CODES.evidenceFlagged) return PARTICIPANT_CODES.evidenceFlagged;
  if (record.reasonCode === PARTICIPANT_CODES.equivocation) return PARTICIPANT_CODES.equivocation;
  if (record.reasonCode === PARTICIPANT_CODES.outageSuspended) return PARTICIPANT_CODES.outageSuspended;
  return PARTICIPANT_CODES.identityDuplicate;
}

export class ParticipantRegistry {
  #policy;
  #records = new Map();
  #byKey = new Map();
  #byOperator = new Map();
  #bySource = new Map();

  constructor(policyInput = {}) {
    this.#policy = normalizeParticipantPolicy(policyInput);
  }

  get policy() {
    return this.#policy;
  }

  #addIndex(map, key, participantId) {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(participantId);
  }

  #replace(participantId, patch) {
    const current = this.#records.get(participantId);
    if (!current) fail(PARTICIPANT_CODES.notFound);
    const next = Object.freeze({ ...current, ...patch });
    this.#records.set(participantId, next);
    return next;
  }

  enroll(registration, context = {}) {
    const record = validateRegistration(registration, this.#policy, context);
    const existingId = this.#records.get(record.participantId);
    if (existingId) fail(existingRejection(existingId));
    const existingKey = this.#byKey.get(record.publicKey);
    if (existingKey) fail(existingRejection(existingKey));
    if ((this.#byOperator.get(record.operatorId)?.size ?? 0) >= this.#policy.maxParticipantsPerOperator) {
      fail(PARTICIPANT_CODES.operatorCap);
    }
    if ((this.#bySource.get(record.source)?.size ?? 0) >= this.#policy.maxParticipantsPerSource) {
      fail(PARTICIPANT_CODES.sourceCap);
    }
    if (this.#records.size >= this.#policy.maxTotalParticipants) fail(PARTICIPANT_CODES.totalCap);
    const currentRound = Number.isSafeInteger(context.currentRound) ? context.currentRound : 0;
    const stored = Object.freeze({
      ...record,
      status: "active",
      reasonCode: null,
      enrolledAtRound: currentRound,
      lastUpdateRound: currentRound,
      suspendedAtRound: null,
      lastRecoveredRound: null,
      evidence: null,
    });
    this.#records.set(stored.participantId, stored);
    this.#byKey.set(stored.publicKey, stored);
    this.#addIndex(this.#byOperator, stored.operatorId, stored.participantId);
    this.#addIndex(this.#bySource, stored.source, stored.participantId);
    return stored;
  }

  get(participantId) {
    return this.#records.get(participantId) ?? null;
  }

  all() {
    return Object.freeze([...this.#records.values()].sort((a, b) => a.participantId.localeCompare(b.participantId)));
  }

  eligible(role = null) {
    return Object.freeze([...this.#records.values()]
      .filter((record) => record.status === "active" && (role === null || record.role === role))
      .sort((a, b) => a.participantId.localeCompare(b.participantId)));
  }

  reportOutage(participantId, { missedRounds, currentRound = 0 } = {}) {
    const current = this.#records.get(participantId);
    if (!current) fail(PARTICIPANT_CODES.notFound);
    if (!Number.isSafeInteger(missedRounds) || missedRounds < 0 ||
        !Number.isSafeInteger(currentRound) || currentRound < 0) {
      fail(PARTICIPANT_CODES.outageInvalid);
    }
    if (current.status === "excluded") return current;
    if (missedRounds < this.#policy.outageSuspendAfterRounds) return current;
    if (current.status === "suspended") return current;
    return this.#replace(participantId, {
      status: "suspended",
      reasonCode: PARTICIPANT_CODES.outageSuspended,
      suspendedAtRound: currentRound,
      lastUpdateRound: currentRound,
    });
  }

  recover(participantId, { currentRound = 0 } = {}) {
    const current = this.#records.get(participantId);
    if (!current) fail(PARTICIPANT_CODES.notFound);
    if (!Number.isSafeInteger(currentRound) || currentRound < 0) fail(PARTICIPANT_CODES.outageInvalid);
    if (current.status === "active") return current;
    if (current.status === "excluded") fail(current.reasonCode ?? PARTICIPANT_CODES.exclusionInvalid);
    if (current.reasonCode !== PARTICIPANT_CODES.outageSuspended) {
      fail(current.reasonCode ?? PARTICIPANT_CODES.exclusionInvalid);
    }
    if (currentRound < (current.suspendedAtRound ?? 0) + this.#policy.outageRecoveryRounds) {
      fail(PARTICIPANT_CODES.outageRecoveryPending);
    }
    return this.#replace(participantId, {
      status: "active",
      reasonCode: null,
      suspendedAtRound: null,
      lastRecoveredRound: currentRound,
      lastUpdateRound: currentRound,
    });
  }

  exclude(participantId, { kind, evidence, reason, currentRound = 0 } = {}) {
    const current = this.#records.get(participantId);
    if (!current) fail(PARTICIPANT_CODES.notFound);
    if (!Number.isSafeInteger(currentRound) || currentRound < 0) fail(PARTICIPANT_CODES.outageInvalid);
    if (kind === "outage") {
      if (!Number.isSafeInteger(reason) || reason < 0) fail(PARTICIPANT_CODES.outageInvalid);
      return this.reportOutage(participantId, { missedRounds: reason, currentRound });
    }
    if (kind === "banned") {
      if (!hasEvidence(evidence) && !nonEmptyString(reason)) fail(PARTICIPANT_CODES.evidenceMissing);
      return this.#replace(participantId, {
        status: "excluded",
        reasonCode: PARTICIPANT_CODES.banned,
        evidence: evidence ?? reason,
        suspendedAtRound: null,
        lastUpdateRound: currentRound,
      });
    }
    if (kind === "evidence") {
      if (!hasEvidence(evidence)) fail(PARTICIPANT_CODES.evidenceMissing);
      return this.#replace(participantId, {
        status: "excluded",
        reasonCode: PARTICIPANT_CODES.evidenceFlagged,
        evidence,
        suspendedAtRound: null,
        lastUpdateRound: currentRound,
      });
    }
    if (kind === "equivocation") {
      if (!hasEvidence(evidence)) fail(PARTICIPANT_CODES.evidenceMissing);
      return this.#replace(participantId, {
        status: "excluded",
        reasonCode: PARTICIPANT_CODES.equivocation,
        evidence,
        suspendedAtRound: null,
        lastUpdateRound: currentRound,
      });
    }
    fail(PARTICIPANT_CODES.exclusionInvalid);
  }

  readmit(participantId, request = {}) {
    const current = this.#records.get(participantId);
    if (!current) fail(PARTICIPANT_CODES.notFound);
    if (request === null || typeof request !== "object" || Array.isArray(request)) {
      fail(PARTICIPANT_CODES.exclusionInvalid);
    }
    const currentRound = Number.isSafeInteger(request.currentRound) ? request.currentRound : 0;
    if (current.status === "active") return current;
    if (current.reasonCode === PARTICIPANT_CODES.outageSuspended) {
      return this.recover(participantId, { currentRound });
    }
    if (current.reasonCode === PARTICIPANT_CODES.equivocation) {
      fail(PARTICIPANT_CODES.equivocation);
    }
    if (current.reasonCode === PARTICIPANT_CODES.banned) {
      if (request.ownerApproval !== true) fail(PARTICIPANT_CODES.banned);
      return this.#replace(participantId, {
        status: "active",
        reasonCode: null,
        evidence: null,
        lastRecoveredRound: currentRound,
        lastUpdateRound: currentRound,
      });
    }
    if (current.reasonCode === PARTICIPANT_CODES.evidenceFlagged) {
      if (request.evidenceCleared !== true) fail(PARTICIPANT_CODES.evidenceFlagged);
      if (!hasEvidence(request.evidenceReference)) fail(PARTICIPANT_CODES.evidenceMissing);
      return this.#replace(participantId, {
        status: "active",
        reasonCode: null,
        evidence: null,
        lastRecoveredRound: currentRound,
        lastUpdateRound: currentRound,
      });
    }
    fail(current.reasonCode ?? PARTICIPANT_CODES.exclusionInvalid);
  }
}
