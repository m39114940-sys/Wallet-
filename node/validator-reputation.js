// Deterministic reference calculator for validator reputation.
// This is not consensus-integrated and cannot move stake, change voting power, or pay rewards.
// Callers must supply counters derived from finalized consensus evidence and a pinned policy.

const BPS = 10_000;
const COUNTERS = [
  "assignedDuties",
  "submittedDuties",
  "validDuties",
  "timelyDuties",
  "securityChecks",
  "passedSecurityChecks",
  "incidents",
  "timelyIncidentResponses",
  "tenureEpochs",
  "provenSafetyViolations",
];
const WEIGHTS = [
  "participation",
  "correctness",
  "availability",
  "security",
  "incidentHandling",
  "tenure",
];
const THRESHOLDS = ["trusted", "senior", "independentOperator"];
const HASH = /^[0-9a-f]{64}$/;

export class ValidatorReputationError extends Error {
  constructor(code) {
    super(code);
    this.name = "ValidatorReputationError";
    this.code = code;
  }
}

function fail(code) {
  throw new ValidatorReputationError(code);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join("|") === keys.slice().sort().join("|");
}

function safeCounter(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail("VALIDATOR_REPUTATION_COUNTER_INVALID:" + field);
  }
  return value;
}

function ratioBps(numerator, denominator) {
  if (denominator === 0) return 0;
  return Number((BigInt(numerator) * 10_000n) / BigInt(denominator));
}

function validatePolicy(policy) {
  if (!exactKeys(policy, [
    "version",
    "minimumAssignedDuties",
    "minimumSecurityChecks",
    "maximumTenureEpochs",
    "violationPenaltyBps",
    "weightsBps",
    "thresholdsBps",
  ]) ||
      !Number.isSafeInteger(policy.version) || policy.version < 1 ||
      !Number.isSafeInteger(policy.minimumAssignedDuties) || policy.minimumAssignedDuties < 1 ||
      !Number.isSafeInteger(policy.minimumSecurityChecks) || policy.minimumSecurityChecks < 1 ||
      !Number.isSafeInteger(policy.maximumTenureEpochs) || policy.maximumTenureEpochs < 1 ||
      !Number.isSafeInteger(policy.violationPenaltyBps) ||
      policy.violationPenaltyBps < 0 || policy.violationPenaltyBps > BPS ||
      !exactKeys(policy.weightsBps, WEIGHTS) ||
      !exactKeys(policy.thresholdsBps, THRESHOLDS)) {
    fail("VALIDATOR_REPUTATION_POLICY_INVALID");
  }

  let weightTotal = 0;
  for (const key of WEIGHTS) {
    const weight = policy.weightsBps[key];
    if (!Number.isSafeInteger(weight) || weight < 0 || weight > BPS) {
      fail("VALIDATOR_REPUTATION_WEIGHT_INVALID:" + key);
    }
    weightTotal += weight;
  }
  if (weightTotal !== BPS) fail("VALIDATOR_REPUTATION_WEIGHTS_NOT_10000_BPS");

  let previous = 0;
  for (const key of THRESHOLDS) {
    const threshold = policy.thresholdsBps[key];
    if (!Number.isSafeInteger(threshold) || threshold < previous || threshold > BPS) {
      fail("VALIDATOR_REPUTATION_TIER_THRESHOLD_INVALID:" + key);
    }
    previous = threshold;
  }
}

function validateMetrics(metrics) {
  if (!exactKeys(metrics, COUNTERS)) fail("VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID");
  const values = Object.fromEntries(COUNTERS.map((key) => [key, safeCounter(metrics[key], key)]));
  if (values.submittedDuties > values.assignedDuties ||
      values.validDuties > values.submittedDuties ||
      values.timelyDuties > values.validDuties ||
      values.passedSecurityChecks > values.securityChecks ||
      values.timelyIncidentResponses > values.incidents) {
    fail("VALIDATOR_REPUTATION_COUNTER_RELATION_INVALID");
  }
  return values;
}

function weightedScore(components, weights) {
  let numerator = 0n;
  for (const key of WEIGHTS) {
    numerator += BigInt(components[key]) * BigInt(weights[key]);
  }
  return Number(numerator / 10_000n);
}

/**
 * Calculate a score from a finalized rolling-window counter snapshot.
 *
 * Input:
 * - policy: versioned, exact-schema integer policy.
 * - metrics: counters derived by consensus from finalized records only.
 * - gates: independently verified security and operator-control gates.
 *
 * An insufficient observation window returns scoreBps=null rather than a perfect score.
 * Proven safety violations make the validator ineligible regardless of its aggregate score.
 */
export function calculateValidatorReputation({ policy, metrics, gates }) {
  validatePolicy(policy);
  const values = validateMetrics(metrics);
  if (!exactKeys(gates, [
    "signerFencingVerified",
    "securityReviewPassed",
    "operatorIndependenceVerified",
  ]) || Object.values(gates).some((value) => typeof value !== "boolean")) {
    fail("VALIDATOR_REPUTATION_GATES_INVALID");
  }

  const enoughEvidence = values.assignedDuties >= policy.minimumAssignedDuties &&
    values.securityChecks >= policy.minimumSecurityChecks;
  const components = Object.freeze({
    participation: ratioBps(values.validDuties, values.assignedDuties),
    correctness: ratioBps(values.validDuties, values.submittedDuties),
    availability: ratioBps(values.timelyDuties, values.assignedDuties),
    security: ratioBps(values.passedSecurityChecks, values.securityChecks),
    // No finalized incidents is neutral, not a zero score for a validator that had nothing to handle.
    incidentHandling: values.incidents === 0 ? BPS : ratioBps(values.timelyIncidentResponses, values.incidents),
    tenure: ratioBps(
      Math.min(values.tenureEpochs, policy.maximumTenureEpochs),
      policy.maximumTenureEpochs,
    ),
  });

  if (!enoughEvidence) {
    return Object.freeze({
      status: "INSUFFICIENT_EVIDENCE",
      scoreBps: null,
      components,
      trustTier: "PROBATIONARY",
      eligibleForCommittee: false,
      policyVersion: policy.version,
      assignedDuties: values.assignedDuties,
      securityChecks: values.securityChecks,
    });
  }

  const rawScore = weightedScore(components, policy.weightsBps);
  const penaltyProduct = BigInt(values.provenSafetyViolations) * BigInt(policy.violationPenaltyBps);
  const penalty = Number(penaltyProduct > 10_000n ? 10_000n : penaltyProduct);
  const scoreBps = Math.max(0, rawScore - penalty);
  const noProvenSafetyViolation = values.provenSafetyViolations === 0;
  const baseSecurityGates = gates.signerFencingVerified && gates.securityReviewPassed;
  const eligibleForCommittee = noProvenSafetyViolation && baseSecurityGates &&
    scoreBps >= policy.thresholdsBps.trusted;

  let trustTier = "PROBATIONARY";
  if (eligibleForCommittee) trustTier = "TRUSTED";
  if (eligibleForCommittee && scoreBps >= policy.thresholdsBps.senior) trustTier = "SENIOR";
  if (eligibleForCommittee &&
      gates.operatorIndependenceVerified &&
      scoreBps >= policy.thresholdsBps.independentOperator) {
    trustTier = "INDEPENDENT_OPERATOR";
  }

  return Object.freeze({
    status: noProvenSafetyViolation ? "SCORED" : "SAFETY_VIOLATION",
    scoreBps,
    rawScoreBps: rawScore,
    violationPenaltyBps: penalty,
    components,
    trustTier,
    eligibleForCommittee,
    policyVersion: policy.version,
    assignedDuties: values.assignedDuties,
  });
}
