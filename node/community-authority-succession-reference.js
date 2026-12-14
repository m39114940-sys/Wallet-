// Deterministic reference model for community Witness authority succession.
// This module does not activate an authority or verify consensus certificates.
// It models the fail-closed transition rules for review and regression testing.

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const ACTIVE_KEYS = ["authorityId", "epoch", "authoritySetVersion"];
const STANDBY_KEYS = [
  "authorityId",
  "electedForEpoch",
  "rank",
  "keyPossessionVerified",
  "durableRecoveryVerified",
];
const TRANSITION_KEYS = [
  "currentEpoch",
  "targetEpoch",
  "activationBoundaryReached",
  "failureReason",
  "failureEvidenceFinalized",
  "transitionCertificateFinalized",
  "nextAuthoritySetVersion",
];
const OPERATION_KEYS = ["status", "authoritySetVersion"];
const INPUT_KEYS = ["activeAuthority", "standbyAuthority", "transition", "operation"];
const FAILURE_REASONS = new Set([
  "UNAVAILABLE",
  "KEY_COMPROMISE",
  "VOLUNTARY_EXIT",
  "PERMANENT_FAILURE",
]);

export class CommunitySuccessionError extends Error {
  constructor(code) {
    super(code);
    this.name = "CommunitySuccessionError";
    this.code = code;
  }
}

function fail(code) {
  throw new CommunitySuccessionError(code);
}

function exactRecord(value, keys) {
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== keys.length ||
        ownKeys.some((key) => typeof key !== "string" || !keys.includes(key))) return false;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    return keys.every((key) => {
      const descriptor = descriptors[key];
      return descriptor !== undefined && descriptor.enumerable === true &&
        Object.hasOwn(descriptor, "value");
    });
  } catch {
    return false;
  }
}

function safeInteger(value, minimum) {
  return Number.isSafeInteger(value) && value >= minimum;
}

function validateInput(input) {
  if (!exactRecord(input, INPUT_KEYS)) fail("COMMUNITY_SUCCESSION_INPUT_INVALID");
  const { activeAuthority: active, standbyAuthority: standby, transition, operation } = input;

  if (!exactRecord(active, ACTIVE_KEYS) ||
      !ID.test(active.authorityId ?? "") ||
      !safeInteger(active.epoch, 0) ||
      !safeInteger(active.authoritySetVersion, 1)) {
    fail("COMMUNITY_SUCCESSION_ACTIVE_AUTHORITY_INVALID");
  }
  if (!exactRecord(standby, STANDBY_KEYS) ||
      !ID.test(standby.authorityId ?? "") ||
      standby.authorityId === active.authorityId ||
      !safeInteger(standby.electedForEpoch, 0) ||
      !safeInteger(standby.rank, 1) ||
      typeof standby.keyPossessionVerified !== "boolean" ||
      typeof standby.durableRecoveryVerified !== "boolean") {
    fail("COMMUNITY_SUCCESSION_STANDBY_INVALID");
  }
  if (!exactRecord(transition, TRANSITION_KEYS) ||
      !safeInteger(transition.currentEpoch, 0) ||
      !safeInteger(transition.targetEpoch, 1) ||
      typeof transition.activationBoundaryReached !== "boolean" ||
      !["NONE", ...FAILURE_REASONS].includes(transition.failureReason) ||
      typeof transition.failureEvidenceFinalized !== "boolean" ||
      typeof transition.transitionCertificateFinalized !== "boolean" ||
      !safeInteger(transition.nextAuthoritySetVersion, 1)) {
    fail("COMMUNITY_SUCCESSION_TRANSITION_INVALID");
  }
  if (!exactRecord(operation, OPERATION_KEYS) ||
      !["NONE", "IN_FLIGHT", "TERMINAL"].includes(operation.status) ||
      (operation.authoritySetVersion !== null &&
        !safeInteger(operation.authoritySetVersion, 1))) {
    fail("COMMUNITY_SUCCESSION_OPERATION_INVALID");
  }

  if (transition.targetEpoch !== active.epoch + 1 ||
      !Number.isSafeInteger(active.epoch + 1) ||
      standby.electedForEpoch !== active.epoch ||
      transition.nextAuthoritySetVersion !== active.authoritySetVersion + 1 ||
      !Number.isSafeInteger(active.authoritySetVersion + 1)) {
    fail("COMMUNITY_SUCCESSION_EPOCH_OR_VERSION_BINDING_INVALID");
  }
  if (operation.status === "NONE" && operation.authoritySetVersion !== null) {
    fail("COMMUNITY_SUCCESSION_OPERATION_INVALID");
  }
  if (operation.status !== "NONE" &&
      operation.authoritySetVersion !== active.authoritySetVersion) {
    fail("COMMUNITY_SUCCESSION_OPERATION_SET_MISMATCH");
  }
  if (transition.failureReason === "NONE" &&
      (transition.failureEvidenceFinalized || transition.transitionCertificateFinalized)) {
    fail("COMMUNITY_SUCCESSION_NO_FAILURE_HAS_TRANSITION_EVIDENCE");
  }
  if (transition.failureReason !== "NONE" &&
      !FAILURE_REASONS.has(transition.failureReason)) {
    fail("COMMUNITY_SUCCESSION_FAILURE_REASON_INVALID");
  }
}

export function evaluateCommunityAuthoritySuccession(input) {
  validateInput(input);
  const { activeAuthority: active, standbyAuthority: standby, transition, operation } = input;

  if (transition.failureReason === "NONE") {
    return Object.freeze({
      status: "ACTIVE_UNCHANGED",
      activeAuthorityId: active.authorityId,
      authoritySetVersion: active.authoritySetVersion,
      activationEpoch: active.epoch,
      reasons: Object.freeze([]),
    });
  }

  if (operation.status === "IN_FLIGHT") {
    return Object.freeze({
      status: "SUCCESSION_BLOCKED_IN_FLIGHT",
      activeAuthorityId: active.authorityId,
      authoritySetVersion: active.authoritySetVersion,
      activationEpoch: active.epoch,
      reasons: Object.freeze(["UNRESOLVED_OPERATION_MUST_FINISH_UNDER_OLD_SET"]),
    });
  }

  const reasons = [];
  if (transition.currentEpoch !== transition.targetEpoch ||
      !transition.activationBoundaryReached) {
    reasons.push("NEXT_EPOCH_BOUNDARY_NOT_REACHED");
  }
  if (!transition.failureEvidenceFinalized) {
    reasons.push("FINALIZED_FAILURE_EVIDENCE_REQUIRED");
  }
  if (!transition.transitionCertificateFinalized) {
    reasons.push("FINALIZED_TRANSITION_CERTIFICATE_REQUIRED");
  }
  if (standby.rank !== 1) {
    reasons.push("FIRST_ELECTED_STANDBY_REQUIRED");
  }
  if (!standby.keyPossessionVerified) {
    reasons.push("STANDBY_KEY_POSSESSION_PROOF_REQUIRED");
  }
  if (!standby.durableRecoveryVerified) {
    reasons.push("STANDBY_DURABLE_RECOVERY_PROOF_REQUIRED");
  }

  if (reasons.length > 0) {
    return Object.freeze({
      status: "SUCCESSION_PENDING",
      activeAuthorityId: active.authorityId,
      authoritySetVersion: active.authoritySetVersion,
      activationEpoch: active.epoch,
      reasons: Object.freeze(reasons),
    });
  }

  return Object.freeze({
    status: "SUCCESSION_ACTIVATED",
    retiredAuthority: Object.freeze({
      authorityId: active.authorityId,
      state: "READ_ONLY_AUDIT",
    }),
    activeAuthority: Object.freeze({
      authorityId: standby.authorityId,
      state: "ACTIVE",
    }),
    previousAuthoritySetVersion: active.authoritySetVersion,
    authoritySetVersion: transition.nextAuthoritySetVersion,
    activationEpoch: transition.targetEpoch,
    operationContinuity: "NO_IN_FLIGHT_OPERATION_CROSSES_AUTHORITY_SET",
  });
}
