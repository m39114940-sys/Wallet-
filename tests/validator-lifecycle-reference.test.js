import test from "node:test";
import assert from "node:assert/strict";
import {
  activateProbationaryValidator,
  admitValidatorCandidate,
  completeValidatorExit,
  jailValidatorForProvenFault,
  releaseJailedValidator,
  recoverRestrictedValidator,
  settleValidatorJailCase,
  requestValidatorExit,
  restrictValidatorForOperationalFailure,
  revokeValidator,
} from "../node/validator-lifecycle-reference.js";

const record = (overrides = {}) => ({
  validatorId: "validator-1",
  operatorId: "operator-1",
  status: "CANDIDATE",
  trustTier: "CANDIDATE",
  policyVersion: 1,
  activeBondUnits: "0",
  pendingCaseCount: 0,
  pendingCaseIds: [],
  settledCaseIds: [],
  settledCaseOutcomes: [],
  lastTransitionEpoch: 1,
  exitReleaseEpoch: null,
  reasonCode: null,
  ...overrides,
});
const admissionEvidence = {
  proofOfPossessionVerified: true,
  chainBindingVerified: true,
  signerFencingVerified: true,
  securityReviewPassed: true,
  protocolChecksPassed: true,
  operatorIndependencePassed: true,
  bondFinalized: true,
  operatorConcentrationPassed: true,
  bondUnits: "1000000",
};

test("candidate admission requires every security and bond gate", () => {
  const admitted = admitValidatorCandidate({
    record: record(),
    evidence: admissionEvidence,
    currentEpoch: 2,
    minimumBondUnits: "500000",
  });
  assert.equal(admitted.status, "PROBATION");
  assert.equal(admitted.trustTier, "PROBATIONARY");
  assert.equal(admitted.activeBondUnits, "1000000");
  assert.throws(() => admitValidatorCandidate({
    record: record(),
    evidence: { ...admissionEvidence, signerFencingVerified: false },
    currentEpoch: 2,
    minimumBondUnits: "500000",
  }), /VALIDATOR_ADMISSION_EVIDENCE_INCOMPLETE/);
});

const reputationPolicy = {
  version: 1,
  minimumAssignedDuties: 10,
  minimumSecurityChecks: 5,
  maximumTenureEpochs: 100,
  violationPenaltyBps: 2500,
  weightsBps: {
    participation: 2500, correctness: 3000, availability: 1500,
    security: 1500, incidentHandling: 1000, tenure: 500,
  },
  thresholdsBps: { trusted: 7000, senior: 8500, independentOperator: 9500 },
};
const reputationMetrics = {
  assignedDuties: 100, submittedDuties: 100, validDuties: 98,
  timelyDuties: 95, securityChecks: 20, passedSecurityChecks: 20,
  incidents: 4, timelyIncidentResponses: 4, tenureEpochs: 100,
  provenSafetyViolations: 0,
};
const activationEvidence = (independent = false, overrides = {}) => ({
  reputationPolicy,
  reputationMetrics,
  reputationGates: {
    signerFencingVerified: true,
    securityReviewPassed: true,
    operatorIndependenceVerified: independent,
  },
  operatorConcentrationPassed: true,
  independentControlVerified: independent,
  independentInfrastructureVerified: independent,
  independentBackupVerified: independent,
  conflictDisclosureVerified: independent,
  recoveryExercisePassed: independent,
  ...overrides,
});

test("probation cannot activate with insufficient calculated reputation evidence or bond", () => {
  const probation = admitValidatorCandidate({
    record: record(), evidence: admissionEvidence, currentEpoch: 2, minimumBondUnits: "500000",
  });
  assert.throws(() => activateProbationaryValidator({
    record: probation,
    evidence: {
      ...activationEvidence(),
      reputationMetrics: {
        ...reputationMetrics,
        assignedDuties: 9, submittedDuties: 9, validDuties: 9, timelyDuties: 9,
      },
    },
    currentEpoch: 10,
    minimumBondUnits: "500000",
  }), /VALIDATOR_ACTIVATION_REQUIREMENTS_NOT_MET/);
  assert.throws(() => activateProbationaryValidator({
    record: probation,
    evidence: activationEvidence(),
    currentEpoch: 10,
    minimumBondUnits: "2000000",
  }), /VALIDATOR_ACTIVATION_REQUIREMENTS_NOT_MET/);
});

test("probation tier is derived from the reputation calculator, not caller-supplied labels", () => {
  const probation = admitValidatorCandidate({
    record: record(), evidence: admissionEvidence, currentEpoch: 2, minimumBondUnits: "500000",
  });
  const active = activateProbationaryValidator({
    record: probation,
    evidence: activationEvidence(false),
    currentEpoch: 20,
    minimumBondUnits: "500000",
  });
  assert.equal(active.status, "ACTIVE");
  assert.equal(active.trustTier, "SENIOR");
  assert.throws(() => activateProbationaryValidator({
    record: probation,
    evidence: {
      ...activationEvidence(false),
      reputationPolicy: { ...reputationPolicy, version: 2 },
    },
    currentEpoch: 20,
    minimumBondUnits: "500000",
  }), /VALIDATOR_ACTIVATION_EVIDENCE_INVALID/);
});

test("independent operator tier requires reputation score and all independent proof gates", () => {
  const probation = admitValidatorCandidate({
    record: record(), evidence: admissionEvidence, currentEpoch: 2, minimumBondUnits: "500000",
  });
  assert.throws(() => activateProbationaryValidator({
    record: probation,
    evidence: activationEvidence(true, { independentInfrastructureVerified: false }),
    currentEpoch: 30,
    minimumBondUnits: "500000",
  }), /VALIDATOR_ACTIVATION_EVIDENCE_INVALID/);
  const active = activateProbationaryValidator({
    record: probation,
    evidence: activationEvidence(true),
    currentEpoch: 30,
    minimumBondUnits: "500000",
  });
  assert.equal(active.status, "ACTIVE");
  assert.equal(active.trustTier, "INDEPENDENT_OPERATOR");
});

test("operational failure restricts duties but does not slash stake", () => {
  const active = record({
    status: "ACTIVE",
    trustTier: "TRUSTED",
    activeBondUnits: "1000000",
  });
  const restricted = restrictValidatorForOperationalFailure({
    record: active,
    evidenceDigest: "a".repeat(64),
    finalizedMissedDuties: 5,
    restrictionThreshold: 5,
    currentEpoch: 4,
  });
  assert.equal(restricted.status, "RESTRICTED");
  assert.equal(restricted.activeBondUnits, "1000000");
  assert.equal(restricted.reasonCode.startsWith("FINALIZED_OPERATIONAL_FAILURE:"), true);
});

test("restricted validator recovery recalculates reputation and checks fresh finalized duties", () => {
  const restricted = restrictValidatorForOperationalFailure({
    record: record({
      status: "ACTIVE",
      trustTier: "TRUSTED",
      activeBondUnits: "1000000",
    }),
    evidenceDigest: "d".repeat(64),
    finalizedMissedDuties: 5,
    restrictionThreshold: 5,
    currentEpoch: 4,
  });
  const evidence = {
    finalizedSuccessfulDuties: 10,
    reputationPolicy,
    reputationMetrics,
    reputationGates: {
      signerFencingVerified: true,
      securityReviewPassed: true,
      operatorIndependenceVerified: false,
    },
    operatorConcentrationPassed: true,
  };
  assert.throws(() => recoverRestrictedValidator({
    record: restricted,
    evidence: {
      ...evidence,
      reputationGates: { ...evidence.reputationGates, signerFencingVerified: false },
    },
    minimumRecoveryDuties: 10,
    currentEpoch: 5,
  }), /VALIDATOR_RECOVERY_REQUIREMENTS_NOT_MET/);
  assert.throws(() => recoverRestrictedValidator({
    record: restricted,
    evidence: {
      ...evidence,
      reputationPolicy: { ...reputationPolicy, version: 2 },
    },
    minimumRecoveryDuties: 10,
    currentEpoch: 5,
  }), /VALIDATOR_RECOVERY_EVIDENCE_INVALID/);
  const recovered = recoverRestrictedValidator({
    record: restricted,
    evidence,
    minimumRecoveryDuties: 10,
    currentEpoch: 5,
  });
  assert.equal(recovered.status, "PROBATION");
  assert.equal(recovered.trustTier, "PROBATIONARY");
  assert.equal(recovered.activeBondUnits, "1000000");
});

test("only proven protocol faults can jail and suspension cannot auto-expire", () => {
  const active = record({
    status: "ACTIVE",
    trustTier: "TRUSTED",
    activeBondUnits: "1000000",
  });
  assert.throws(() => jailValidatorForProvenFault({
    record: active,
    caseId: "case-1",
    evidenceDigest: "b".repeat(64),
    slashableFaultVerified: false,
    currentEpoch: 4,
  }), /VALIDATOR_JAIL_EVIDENCE_INVALID/);
  const jailed = jailValidatorForProvenFault({
    record: active,
    caseId: "case-1",
    evidenceDigest: "b".repeat(64),
    slashableFaultVerified: true,
    currentEpoch: 4,
  });
  assert.equal(jailed.status, "JAILED");
  assert.equal(jailed.pendingCaseCount, 1);
  assert.equal(jailed.activeBondUnits, "1000000");
});

test("jailed validator returns only to probation after case settlement and security review", () => {
  const jailed = record({
    status: "JAILED",
    trustTier: "PROBATIONARY",
    activeBondUnits: "950000",
    pendingCaseCount: 1,
    pendingCaseIds: ["case-1"],
    settledCaseIds: [],
    settledCaseOutcomes: [],
    reasonCode: "PROVEN_PROTOCOL_FAULT:case-1:" + "b".repeat(64),
  });
  assert.throws(() => releaseJailedValidator({
    record: jailed,
    signerFencingVerified: false,
    securityReviewPassed: true,
    currentEpoch: 8,
  }), /VALIDATOR_JAIL_RELEASE_GATES_NOT_MET/);
  const settled = settleValidatorJailCase({
    record: jailed,
    caseId: "case-1",
    caseOutcome: "UPHELD_AND_SETTLED",
    slashSettlementComplete: true,
    currentEpoch: 7,
  });
  assert.equal(settled.pendingCaseCount, 0);
  assert.deepEqual(settled.pendingCaseIds, []);
  assert.deepEqual(settled.settledCaseIds, ["case-1"]);
  assert.throws(() => settleValidatorJailCase({
    record: settled,
    caseId: "case-1",
    caseOutcome: "UPHELD_AND_SETTLED",
    slashSettlementComplete: true,
    currentEpoch: 8,
  }), /VALIDATOR_JAIL_CASE_SETTLEMENT_INVALID/);
  const secondCase = jailValidatorForProvenFault({
    record: settled,
    caseId: "case-2",
    evidenceDigest: "c".repeat(64),
    slashableFaultVerified: true,
    currentEpoch: 8,
  });
  assert.equal(secondCase.pendingCaseCount, 1);
  const allSettled = settleValidatorJailCase({
    record: secondCase,
    caseId: "case-2",
    caseOutcome: "OVERTURNED",
    slashSettlementComplete: true,
    currentEpoch: 9,
  });
  assert.equal(allSettled.pendingCaseCount, 0);
  const released = releaseJailedValidator({
    record: allSettled,
    signerFencingVerified: true,
    securityReviewPassed: true,
    currentEpoch: 10,
  });
  assert.equal(released.status, "PROBATION");
  assert.equal(released.trustTier, "PROBATIONARY");
});

test("exit blocks new duties and waits for unbonding and all pending evidence", () => {
  const active = record({
    status: "ACTIVE",
    trustTier: "TRUSTED",
    activeBondUnits: "1000000",
  });
  const exiting = requestValidatorExit({
    record: active,
    currentEpoch: 10,
    unbondingEpochs: 5,
  });
  assert.equal(exiting.status, "EXITING");
  assert.equal(exiting.exitReleaseEpoch, 15);
  const blocked = completeValidatorExit({
    record: exiting,
    currentEpoch: 20,
    pendingEvidence: true,
    safetyHalt: false,
    allAssignedDutiesSettled: true,
  });
  assert.equal(blocked.status, "EXIT_BLOCKED");
  assert.equal(blocked.releasedBondUnits, "0");
  const complete = completeValidatorExit({
    record: exiting,
    currentEpoch: 15,
    pendingEvidence: false,
    safetyHalt: false,
    allAssignedDutiesSettled: true,
  });
  assert.equal(complete.status, "EXITED");
  assert.equal(complete.releasedBondUnits, "1000000");
  assert.equal(complete.record.activeBondUnits, "0");
});

test("exit cannot start while a slash case remains pending", () => {
  assert.throws(() => requestValidatorExit({
    record: record({
      status: "JAILED",
      trustTier: "PROBATIONARY",
      activeBondUnits: "1000000",
      pendingCaseCount: 1,
      pendingCaseIds: ["case-pending"],
    }),
    currentEpoch: 10,
    unbondingEpochs: 5,
  }), /VALIDATOR_EXIT_NOT_ALLOWED/);
});

test("governance revocation clears exit schedule but does not release bonded funds", () => {
  const exiting = requestValidatorExit({
    record: record({
      status: "ACTIVE",
      trustTier: "TRUSTED",
      activeBondUnits: "1000000",
    }),
    currentEpoch: 10,
    unbondingEpochs: 5,
  });
  const revoked = revokeValidator({
    record: exiting,
    governanceCertificateVerified: true,
    currentEpoch: 11,
  });
  assert.equal(revoked.status, "REVOKED");
  assert.equal(revoked.exitReleaseEpoch, null);
  assert.equal(revoked.activeBondUnits, "1000000");
});

test("governance revocation is explicit and terminal", () => {
  const revoked = revokeValidator({
    record: record({
      status: "ACTIVE",
      trustTier: "TRUSTED",
      activeBondUnits: "1000000",
    }),
    governanceCertificateVerified: true,
    currentEpoch: 30,
  });
  assert.equal(revoked.status, "REVOKED");
  assert.throws(() => revokeValidator({
    record: revoked,
    governanceCertificateVerified: true,
    currentEpoch: 31,
  }), /VALIDATOR_REVOCATION_NOT_AUTHORIZED/);
});
