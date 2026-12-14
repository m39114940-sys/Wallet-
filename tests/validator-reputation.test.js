import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateValidatorReputation,
  ValidatorReputationError,
} from "../node/validator-reputation.js";

const policy = {
  version: 1,
  minimumAssignedDuties: 10,
  minimumSecurityChecks: 5,
  maximumTenureEpochs: 100,
  violationPenaltyBps: 2500,
  weightsBps: {
    participation: 2500,
    correctness: 3000,
    availability: 1500,
    security: 1500,
    incidentHandling: 1000,
    tenure: 500,
  },
  thresholdsBps: {
    trusted: 7000,
    senior: 8500,
    independentOperator: 9500,
  },
};
const metrics = {
  assignedDuties: 100,
  submittedDuties: 100,
  validDuties: 98,
  timelyDuties: 95,
  securityChecks: 20,
  passedSecurityChecks: 20,
  incidents: 4,
  timelyIncidentResponses: 4,
  tenureEpochs: 100,
  provenSafetyViolations: 0,
};
const gates = {
  signerFencingVerified: true,
  securityReviewPassed: true,
  operatorIndependenceVerified: true,
};

test("calculates a deterministic score and independent-operator tier", () => {
  const result = calculateValidatorReputation({ policy, metrics, gates });
  assert.equal(result.status, "SCORED");
  assert.equal(result.scoreBps, 9815);
  assert.equal(result.trustTier, "INDEPENDENT_OPERATOR");
  assert.equal(result.eligibleForCommittee, true);
  assert.equal(result.policyVersion, 1);
});

test("zero finalized incidents are neutral rather than a reputation penalty", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics: { ...metrics, incidents: 0, timelyIncidentResponses: 0 },
    gates,
  });
  assert.equal(result.components.incidentHandling, 10_000);
  assert.equal(result.scoreBps, 9815);
  assert.equal(result.trustTier, "INDEPENDENT_OPERATOR");
});

test("insufficient assigned duties never produce a perfect or eligible score", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics: { ...metrics, assignedDuties: 9, submittedDuties: 9, validDuties: 9, timelyDuties: 9 },
    gates,
  });
  assert.equal(result.status, "INSUFFICIENT_EVIDENCE");
  assert.equal(result.scoreBps, null);
  assert.equal(result.trustTier, "PROBATIONARY");
  assert.equal(result.eligibleForCommittee, false);
});

test("a long duty history cannot bypass the minimum security-evidence sample", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics: { ...metrics, securityChecks: 4, passedSecurityChecks: 4 },
    gates,
  });
  assert.equal(result.status, "INSUFFICIENT_EVIDENCE");
  assert.equal(result.scoreBps, null);
  assert.equal(result.eligibleForCommittee, false);
  assert.equal(result.trustTier, "PROBATIONARY");
});

test("reputation cannot override a proven safety violation", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics: { ...metrics, provenSafetyViolations: 1 },
    gates,
  });
  assert.equal(result.status, "SAFETY_VIOLATION");
  assert.equal(result.scoreBps, 7315);
  assert.equal(result.eligibleForCommittee, false);
  assert.equal(result.trustTier, "PROBATIONARY");
});

test("extreme safety violation counters clamp penalties with exact integer math", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics: { ...metrics, provenSafetyViolations: Number.MAX_SAFE_INTEGER },
    gates,
  });
  assert.equal(result.violationPenaltyBps, 10_000);
  assert.equal(result.scoreBps, 0);
  assert.equal(result.eligibleForCommittee, false);
});

test("a high score cannot bypass signer fencing or security review", () => {
  const noFence = calculateValidatorReputation({
    policy,
    metrics,
    gates: { ...gates, signerFencingVerified: false },
  });
  const noReview = calculateValidatorReputation({
    policy,
    metrics,
    gates: { ...gates, securityReviewPassed: false },
  });
  assert.equal(noFence.scoreBps, 9815);
  assert.equal(noFence.eligibleForCommittee, false);
  assert.equal(noReview.eligibleForCommittee, false);
});

test("independent-operator tier requires verified independent control", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics,
    gates: { ...gates, operatorIndependenceVerified: false },
  });
  assert.equal(result.scoreBps, 9815);
  assert.equal(result.trustTier, "SENIOR");
});

test("stake and reputation are not mixed by the calculator", () => {
  const result = calculateValidatorReputation({ policy, metrics, gates });
  assert.equal(Object.hasOwn(result, "stake"), false);
  assert.equal(Object.hasOwn(result, "votingPower"), false);
  assert.equal(Object.hasOwn(result, "reward"), false);
});

test("rejects malformed counters and inconsistent duty totals", () => {
  assert.throws(() => calculateValidatorReputation({
    policy, metrics: { ...metrics, timelyDuties: 99 }, gates,
  }), (error) => error instanceof ValidatorReputationError &&
    error.code === "VALIDATOR_REPUTATION_COUNTER_RELATION_INVALID");
  assert.throws(() => calculateValidatorReputation({
    policy, metrics: { ...metrics, assignedDuties: Number.MAX_SAFE_INTEGER + 1 }, gates,
  }), /VALIDATOR_REPUTATION_COUNTER_INVALID/);
});

test("rejects weights that do not sum to exactly 10,000 basis points", () => {
  assert.throws(() => calculateValidatorReputation({
    policy: { ...policy, weightsBps: { ...policy.weightsBps, tenure: 499 } },
    metrics,
    gates,
  }), /VALIDATOR_REPUTATION_WEIGHTS_NOT_10000_BPS/);
});

test("rejects unordered or out-of-range trust tier thresholds", () => {
  assert.throws(() => calculateValidatorReputation({
    policy: { ...policy, thresholdsBps: { trusted: 9000, senior: 8500, independentOperator: 9500 } },
    metrics,
    gates,
  }), /VALIDATOR_REPUTATION_TIER_THRESHOLD_INVALID/);
});

test("rounding is deterministic integer arithmetic", () => {
  const result = calculateValidatorReputation({
    policy,
    metrics: { ...metrics, validDuties: 97, timelyDuties: 94, tenureEpochs: 99 },
    gates,
  });
  assert.equal(Number.isInteger(result.scoreBps), true);
  assert.equal(result.scoreBps, 9740);
});


test("rejects extra enumerable and non-enumerable metric properties", () => {
  const hidden = { ...metrics };
  Object.defineProperty(hidden, "unexpected", { value: true, enumerable: false });
  assert.throws(() => calculateValidatorReputation({ policy, metrics: hidden, gates }),
    /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);
});

test("rejects symbol-keyed properties in every trust input record", () => {
  const withSymbol = { ...metrics, [Symbol("unreviewed")]: 1 };
  assert.throws(() => calculateValidatorReputation({ policy, metrics: withSymbol, gates }),
    /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);

  const policyWithSymbol = { ...policy, [Symbol("unreviewed")]: 1 };
  assert.throws(() => calculateValidatorReputation({ policy: policyWithSymbol, metrics, gates }),
    /VALIDATOR_REPUTATION_POLICY_INVALID/);
});

test("rejects accessor properties without invoking them", () => {
  let getterCalls = 0;
  const accessorMetrics = { ...metrics };
  Object.defineProperty(accessorMetrics, "assignedDuties", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return metrics.assignedDuties;
    },
  });
  assert.throws(() => calculateValidatorReputation({
    policy, metrics: accessorMetrics, gates,
  }), /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);
  assert.equal(getterCalls, 0);

  const accessorGates = { ...gates };
  Object.defineProperty(accessorGates, "operatorIndependenceVerified", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return true;
    },
  });
  assert.throws(() => calculateValidatorReputation({
    policy, metrics, gates: accessorGates,
  }), /VALIDATOR_REPUTATION_GATES_INVALID/);
  assert.equal(getterCalls, 0);
});

test("rejects inherited, array, and class-instance metric containers", () => {
  const inherited = Object.assign(Object.create({ hidden: true }), metrics);
  assert.throws(() => calculateValidatorReputation({ policy, metrics: inherited, gates }),
    /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);
  assert.throws(() => calculateValidatorReputation({ policy, metrics: [], gates }),
    /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);

  class MetricsRecord {
    constructor(values) {
      Object.assign(this, values);
    }
  }
  assert.throws(() => calculateValidatorReputation({
    policy, metrics: new MetricsRecord(metrics), gates,
  }), /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);
});

test("rejects accessor policy weights and malformed top-level input", () => {
  let getterCalls = 0;
  const weights = { ...policy.weightsBps };
  Object.defineProperty(weights, "tenure", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return 500;
    },
  });
  assert.throws(() => calculateValidatorReputation({
    policy: { ...policy, weightsBps: weights }, metrics, gates,
  }), /VALIDATOR_REPUTATION_POLICY_INVALID/);
  assert.equal(getterCalls, 0);

  assert.throws(() => calculateValidatorReputation({
    policy, metrics, gates, ignored: true,
  }), (error) => error instanceof ValidatorReputationError &&
    error.code === "VALIDATOR_REPUTATION_INPUT_INVALID");
  assert.throws(() => calculateValidatorReputation(null),
    /VALIDATOR_REPUTATION_INPUT_INVALID/);
});

test("fails closed when reflective inspection of an input proxy throws", () => {
  const hostileMetrics = new Proxy(metrics, {
    ownKeys() {
      throw new Error("reflection denied");
    },
  });
  assert.throws(() => calculateValidatorReputation({
    policy, metrics: hostileMetrics, gates,
  }), /VALIDATOR_REPUTATION_METRICS_SCHEMA_INVALID/);
});
