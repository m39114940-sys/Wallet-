// Deterministic reference validator admission and lifecycle transitions.
// Consensus integration must verify all supplied evidence and commit the resulting
// record atomically with the validator registry, stake ledger, and state root.

import { calculateValidatorReputation } from "./validator-reputation.js";

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const HASH = /^[0-9a-f]{64}$/;
const UNITS = /^(0|[1-9][0-9]*)$/;
const TERMINAL = new Set(["EXITED", "REVOKED"]);

export class ValidatorLifecycleError extends Error {
  constructor(code) {
    super(code);
    this.name = "ValidatorLifecycleError";
    this.code = code;
  }
}

function fail(code) {
  throw new ValidatorLifecycleError(code);
}

function validateEpoch(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) fail("VALIDATOR_LIFECYCLE_EPOCH_INVALID:" + field);
}

function validateUnits(value, field) {
  if (typeof value !== "string" || !UNITS.test(value)) fail("VALIDATOR_LIFECYCLE_UNITS_INVALID:" + field);
  return BigInt(value);
}

function validateRecord(record) {
  const keys = [
    "validatorId", "operatorId", "status", "trustTier", "policyVersion",
    "activeBondUnits", "pendingCaseCount", "pendingCaseIds", "settledCaseIds", "settledCaseOutcomes", "lastTransitionEpoch",
    "exitReleaseEpoch", "reasonCode",
  ];
  if (!record || typeof record !== "object" || Array.isArray(record) ||
      Object.keys(record).sort().join("|") !== keys.slice().sort().join("|") ||
      !ID.test(record.validatorId ?? "") || !ID.test(record.operatorId ?? "") ||
      !["CANDIDATE", "PROBATION", "ACTIVE", "RESTRICTED", "JAILED", "EXITING", "EXITED", "REVOKED"].includes(record.status) ||
      !["CANDIDATE", "PROBATIONARY", "TRUSTED", "SENIOR", "INDEPENDENT_OPERATOR", "EXITED", "REVOKED"].includes(record.trustTier) ||
      !Number.isSafeInteger(record.policyVersion) || record.policyVersion < 1 ||
      !Number.isSafeInteger(record.pendingCaseCount) || record.pendingCaseCount < 0 ||
      !Array.isArray(record.pendingCaseIds) ||
      record.pendingCaseIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(record.pendingCaseIds).size !== record.pendingCaseIds.length ||
      !Array.isArray(record.settledCaseIds) ||
      record.settledCaseIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(record.settledCaseIds).size !== record.settledCaseIds.length ||
      !Array.isArray(record.settledCaseOutcomes) ||
      record.settledCaseOutcomes.some((item) => !item || typeof item !== "object" ||
        Array.isArray(item) || Object.keys(item).sort().join("|") !== "caseId|outcome" ||
        !ID.test(item.caseId ?? "") ||
        !["OVERTURNED", "UPHELD_AND_SETTLED"].includes(item.outcome) ||
        !record.settledCaseIds.includes(item.caseId)) ||
      new Set(record.settledCaseOutcomes.map((item) => item.caseId)).size !== record.settledCaseOutcomes.length ||
      record.settledCaseOutcomes.length !== record.settledCaseIds.length ||
      record.pendingCaseCount !== record.pendingCaseIds.length ||
      record.pendingCaseIds.some((id) => record.settledCaseIds.includes(id)) ||
      (record.exitReleaseEpoch !== null &&
        (!Number.isSafeInteger(record.exitReleaseEpoch) || record.exitReleaseEpoch < 0)) ||
      (record.reasonCode !== null && (typeof record.reasonCode !== "string" || record.reasonCode.length > 128))) {
    fail("VALIDATOR_LIFECYCLE_RECORD_INVALID");
  }
  validateUnits(record.activeBondUnits, "activeBondUnits");
  validateEpoch(record.lastTransitionEpoch, "lastTransitionEpoch");
  if (record.status === "EXITING" && record.exitReleaseEpoch === null) {
    fail("VALIDATOR_LIFECYCLE_RECORD_STATE_INVALID");
  }
  if (record.status !== "EXITING" && record.exitReleaseEpoch !== null) {
    fail("VALIDATOR_LIFECYCLE_RECORD_STATE_INVALID");
  }
}

function next(record, patch, currentEpoch) {
  validateEpoch(currentEpoch, "currentEpoch");
  if (currentEpoch < record.lastTransitionEpoch) fail("VALIDATOR_LIFECYCLE_EPOCH_REGRESSION");
  return Object.freeze({
    ...record,
    ...patch,
    lastTransitionEpoch: currentEpoch,
  });
}

export function admitValidatorCandidate({
  record,
  evidence,
  currentEpoch,
  minimumBondUnits,
}) {
  validateRecord(record);
  const minimum = validateUnits(minimumBondUnits, "minimumBondUnits");
  if (minimum === 0n) fail("VALIDATOR_ADMISSION_MINIMUM_BOND_INVALID");
  validateEpoch(currentEpoch, "currentEpoch");
  const evidenceKeys = [
    "proofOfPossessionVerified", "chainBindingVerified",
    "signerFencingVerified", "securityReviewPassed",
    "protocolChecksPassed", "operatorIndependencePassed",
    "bondFinalized", "operatorConcentrationPassed", "bondUnits",
  ];
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      Object.keys(evidence).sort().join("|") !== evidenceKeys.slice().sort().join("|") ||
      evidenceKeys.filter((key) => key !== "bondUnits").some((key) => evidence[key] !== true)) {
    fail("VALIDATOR_ADMISSION_EVIDENCE_INCOMPLETE");
  }
  if (record.status !== "CANDIDATE" || record.pendingCaseCount !== 0 ||
      record.activeBondUnits !== "0" || record.exitReleaseEpoch !== null) {
    fail("VALIDATOR_ADMISSION_STATE_INVALID");
  }
  if (validateUnits(evidence.bondUnits, "bondUnits") < minimum) {
    fail("VALIDATOR_ADMISSION_BOND_TOO_LOW");
  }
  return next(record, {
    status: "PROBATION",
    trustTier: "PROBATIONARY",
    activeBondUnits: evidence.bondUnits,
    reasonCode: null,
  }, currentEpoch);
}

export function activateProbationaryValidator({
  record,
  evidence,
  currentEpoch,
  minimumBondUnits,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  const minimum = validateUnits(minimumBondUnits, "minimumBondUnits");
  if (minimum === 0n) fail("VALIDATOR_ACTIVATION_MINIMUM_BOND_INVALID");

  const independentProofKeys = [
    "independentControlVerified",
    "independentInfrastructureVerified",
    "independentBackupVerified",
    "conflictDisclosureVerified",
    "recoveryExercisePassed",
  ];
  const requiredKeys = [
    "reputationPolicy", "reputationMetrics", "reputationGates",
    "operatorConcentrationPassed", ...independentProofKeys,
  ];
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      Object.keys(evidence).sort().join("|") !== requiredKeys.slice().sort().join("|") ||
      typeof evidence.operatorConcentrationPassed !== "boolean" ||
      independentProofKeys.some((key) => typeof evidence[key] !== "boolean") ||
      !evidence.reputationPolicy || evidence.reputationPolicy.version !== record.policyVersion ||
      !evidence.reputationGates || typeof evidence.reputationGates !== "object" ||
      evidence.reputationGates.operatorIndependenceVerified !==
        independentProofKeys.every((key) => evidence[key] === true)) {
    fail("VALIDATOR_ACTIVATION_EVIDENCE_INVALID");
  }

  if (record.status !== "PROBATION" || record.pendingCaseCount !== 0 ||
      currentEpoch < record.lastTransitionEpoch) {
    fail("VALIDATOR_ACTIVATION_STATE_INVALID");
  }

  let reputation;
  try {
    reputation = calculateValidatorReputation({
      policy: evidence.reputationPolicy,
      metrics: evidence.reputationMetrics,
      gates: evidence.reputationGates,
    });
  } catch {
    fail("VALIDATOR_ACTIVATION_REPUTATION_INVALID");
  }
  if (reputation.policyVersion !== record.policyVersion ||
      reputation.eligibleForCommittee !== true ||
      !["TRUSTED", "SENIOR", "INDEPENDENT_OPERATOR"].includes(reputation.trustTier) ||
      evidence.operatorConcentrationPassed !== true ||
      validateUnits(record.activeBondUnits, "activeBondUnits") < minimum) {
    fail("VALIDATOR_ACTIVATION_REQUIREMENTS_NOT_MET");
  }

  return next(record, {
    status: "ACTIVE",
    trustTier: reputation.trustTier,
    reasonCode: null,
  }, currentEpoch);
}

export function restrictValidatorForOperationalFailure({
  record,
  evidenceDigest,
  finalizedMissedDuties,
  restrictionThreshold,
  currentEpoch,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (record.status !== "ACTIVE" || !HASH.test(evidenceDigest ?? "") ||
      !Number.isSafeInteger(finalizedMissedDuties) || finalizedMissedDuties < 0 ||
      !Number.isSafeInteger(restrictionThreshold) || restrictionThreshold < 1) {
    fail("VALIDATOR_RESTRICTION_EVIDENCE_INVALID");
  }
  if (finalizedMissedDuties < restrictionThreshold) {
    fail("VALIDATOR_RESTRICTION_THRESHOLD_NOT_MET");
  }
  return next(record, {
    status: "RESTRICTED",
    trustTier: "PROBATIONARY",
    reasonCode: "FINALIZED_OPERATIONAL_FAILURE:" + evidenceDigest,
  }, currentEpoch);
}

export function recoverRestrictedValidator({
  record,
  evidence,
  minimumRecoveryDuties,
  currentEpoch,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  const evidenceKeys = [
    "finalizedSuccessfulDuties", "reputationPolicy", "reputationMetrics",
    "reputationGates", "operatorConcentrationPassed",
  ];
  if (record.status !== "RESTRICTED" || record.pendingCaseCount !== 0 ||
      !evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      Object.keys(evidence).sort().join("|") !== evidenceKeys.slice().sort().join("|") ||
      !Number.isSafeInteger(evidence.finalizedSuccessfulDuties) ||
      !Number.isSafeInteger(minimumRecoveryDuties) || minimumRecoveryDuties < 1 ||
      typeof evidence.operatorConcentrationPassed !== "boolean" ||
      !evidence.reputationPolicy || evidence.reputationPolicy.version !== record.policyVersion) {
    fail("VALIDATOR_RECOVERY_EVIDENCE_INVALID");
  }
  if (evidence.finalizedSuccessfulDuties < minimumRecoveryDuties ||
      evidence.operatorConcentrationPassed !== true) {
    fail("VALIDATOR_RECOVERY_REQUIREMENTS_NOT_MET");
  }

  let reputation;
  try {
    reputation = calculateValidatorReputation({
      policy: evidence.reputationPolicy,
      metrics: evidence.reputationMetrics,
      gates: evidence.reputationGates,
    });
  } catch {
    fail("VALIDATOR_RECOVERY_REPUTATION_INVALID");
  }
  if (reputation.policyVersion !== record.policyVersion ||
      reputation.eligibleForCommittee !== true) {
    fail("VALIDATOR_RECOVERY_REQUIREMENTS_NOT_MET");
  }
  return next(record, {
    status: "PROBATION",
    trustTier: "PROBATIONARY",
    reasonCode: null,
  }, currentEpoch);
}

export function jailValidatorForProvenFault({
  record,
  caseId,
  evidenceDigest,
  slashableFaultVerified,
  currentEpoch,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (!["PROBATION", "ACTIVE", "RESTRICTED", "JAILED"].includes(record.status) ||
      !ID.test(caseId ?? "") || !HASH.test(evidenceDigest ?? "") ||
      record.pendingCaseIds.includes(caseId) || record.settledCaseIds.includes(caseId) ||
      record.pendingCaseCount === Number.MAX_SAFE_INTEGER ||
      slashableFaultVerified !== true) {
    fail("VALIDATOR_JAIL_EVIDENCE_INVALID");
  }
  return next(record, {
    status: "JAILED",
    trustTier: "PROBATIONARY",
    pendingCaseCount: record.pendingCaseCount + 1,
    pendingCaseIds: Object.freeze([...record.pendingCaseIds, caseId]),
    reasonCode: "PROVEN_PROTOCOL_FAULT:" + caseId + ":" + evidenceDigest,
  }, currentEpoch);
}

export function settleValidatorJailCase({
  record,
  caseId,
  caseOutcome,
  slashSettlementComplete,
  currentEpoch,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (record.status !== "JAILED" || !ID.test(caseId ?? "") ||
      !record.pendingCaseIds.includes(caseId) ||
      !["OVERTURNED", "UPHELD_AND_SETTLED"].includes(caseOutcome) ||
      slashSettlementComplete !== true) {
    fail("VALIDATOR_JAIL_CASE_SETTLEMENT_INVALID");
  }
  const pendingCaseIds = record.pendingCaseIds.filter((id) => id !== caseId);
  return next(record, {
    pendingCaseIds: Object.freeze(pendingCaseIds),
    settledCaseIds: Object.freeze([...record.settledCaseIds, caseId]),
    settledCaseOutcomes: Object.freeze([
      ...record.settledCaseOutcomes,
      Object.freeze({ caseId, outcome: caseOutcome }),
    ]),
    pendingCaseCount: pendingCaseIds.length,
  }, currentEpoch);
}

export function releaseJailedValidator({
  record,
  signerFencingVerified,
  securityReviewPassed,
  currentEpoch,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (record.status !== "JAILED" || record.pendingCaseCount !== 0 ||
      record.settledCaseIds.length === 0 ||
      record.settledCaseOutcomes.length !== record.settledCaseIds.length ||
      signerFencingVerified !== true ||
      securityReviewPassed !== true) {
    fail("VALIDATOR_JAIL_RELEASE_GATES_NOT_MET");
  }
  return next(record, {
    status: "PROBATION",
    trustTier: "PROBATIONARY",
    reasonCode: null,
  }, currentEpoch);
}

export function requestValidatorExit({
  record,
  currentEpoch,
  unbondingEpochs,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (!["ACTIVE", "PROBATION", "RESTRICTED"].includes(record.status) ||
      record.pendingCaseCount !== 0 ||
      !Number.isSafeInteger(unbondingEpochs) || unbondingEpochs < 1 ||
      currentEpoch > Number.MAX_SAFE_INTEGER - unbondingEpochs) {
    fail("VALIDATOR_EXIT_NOT_ALLOWED");
  }
  return next(record, {
    status: "EXITING",
    exitReleaseEpoch: currentEpoch + unbondingEpochs,
    reasonCode: "VOLUNTARY_EXIT",
  }, currentEpoch);
}

export function completeValidatorExit({
  record,
  currentEpoch,
  pendingEvidence,
  safetyHalt,
  allAssignedDutiesSettled,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (record.status !== "EXITING" || record.exitReleaseEpoch === null ||
      typeof pendingEvidence !== "boolean" ||
      typeof safetyHalt !== "boolean" ||
      typeof allAssignedDutiesSettled !== "boolean") {
    fail("VALIDATOR_EXIT_COMPLETION_INPUT_INVALID");
  }
  if (pendingEvidence || safetyHalt || !allAssignedDutiesSettled ||
      record.pendingCaseCount !== 0 || currentEpoch < record.exitReleaseEpoch) {
    return Object.freeze({
      status: "EXIT_BLOCKED",
      record: Object.freeze({ ...record }),
      releasedBondUnits: "0",
    });
  }
  const releasedBondUnits = record.activeBondUnits;
  return Object.freeze({
    status: "EXITED",
    record: next(record, {
      status: "EXITED",
      trustTier: "EXITED",
      activeBondUnits: "0",
      exitReleaseEpoch: null,
      reasonCode: null,
    }, currentEpoch),
    releasedBondUnits,
  });
}

export function revokeValidator({
  record,
  governanceCertificateVerified,
  currentEpoch,
}) {
  validateRecord(record);
  validateEpoch(currentEpoch, "currentEpoch");
  if (TERMINAL.has(record.status) || governanceCertificateVerified !== true) {
    fail("VALIDATOR_REVOCATION_NOT_AUTHORIZED");
  }
  return next(record, {
    status: "REVOKED",
    trustTier: "REVOKED",
    exitReleaseEpoch: null,
    reasonCode: "GOVERNANCE_REVOCATION",
  }, currentEpoch);
}
