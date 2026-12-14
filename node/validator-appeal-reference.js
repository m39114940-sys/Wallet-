// Deterministic reference appeal adjudication for validator slash cases.
// This module does not apply a slash or restore balances; the consensus state
// transition must atomically consume its decision and update the canonical ledger.

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const HASH = /^[0-9a-f]{64}$/;

export class ValidatorAppealError extends Error {
  constructor(code) {
    super(code);
    this.name = "ValidatorAppealError";
    this.code = code;
  }
}

function fail(code) {
  throw new ValidatorAppealError(code);
}

function safeEpoch(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail("VALIDATOR_APPEAL_EPOCH_INVALID:" + field);
  }
}

function validateCase(caseRecord) {
  const keys = [
    "caseId", "validatorId", "evidenceDigest", "policyVersion",
    "slashBps", "createdEpoch", "appealDeadlineEpoch", "status",
  ];
  if (!caseRecord || typeof caseRecord !== "object" || Array.isArray(caseRecord) ||
      Object.keys(caseRecord).sort().join("|") !== keys.slice().sort().join("|") ||
      !ID.test(caseRecord.caseId ?? "") ||
      !ID.test(caseRecord.validatorId ?? "") ||
      !HASH.test(caseRecord.evidenceDigest ?? "") ||
      !Number.isSafeInteger(caseRecord.policyVersion) || caseRecord.policyVersion < 1 ||
      !Number.isSafeInteger(caseRecord.slashBps) || caseRecord.slashBps < 1 || caseRecord.slashBps > 10_000 ||
      !["PENDING_ADJUDICATION", "APPEAL_OPEN", "SLASH_CONFIRMED", "SLASH_CANCELLED"].includes(caseRecord.status)) {
    fail("VALIDATOR_APPEAL_CASE_INVALID");
  }
  safeEpoch(caseRecord.createdEpoch, "createdEpoch");
  safeEpoch(caseRecord.appealDeadlineEpoch, "appealDeadlineEpoch");
  if (caseRecord.appealDeadlineEpoch < caseRecord.createdEpoch) {
    fail("VALIDATOR_APPEAL_CASE_WINDOW_INVALID");
  }
}

export function openValidatorAppeal({
  caseRecord,
  appealId,
  appellantValidatorId,
  currentEpoch,
}) {
  validateCase(caseRecord);
  safeEpoch(currentEpoch, "currentEpoch");
  if (!ID.test(appealId ?? "") || appellantValidatorId !== caseRecord.validatorId) {
    fail("VALIDATOR_APPEAL_IDENTITY_INVALID");
  }
  if (caseRecord.status !== "PENDING_ADJUDICATION") {
    fail("VALIDATOR_APPEAL_CASE_NOT_OPEN");
  }
  if (currentEpoch < caseRecord.createdEpoch || currentEpoch > caseRecord.appealDeadlineEpoch) {
    fail("VALIDATOR_APPEAL_WINDOW_CLOSED");
  }
  return Object.freeze({
    appeal: Object.freeze({
      appealId,
      caseId: caseRecord.caseId,
      validatorId: caseRecord.validatorId,
      evidenceDigest: caseRecord.evidenceDigest,
      policyVersion: caseRecord.policyVersion,
      openedEpoch: currentEpoch,
      status: "OPEN",
    }),
    caseRecord: Object.freeze({ ...caseRecord, status: "APPEAL_OPEN" }),
    slashExecutionAllowed: false,
    stakeReleaseAllowed: false,
    validatorSigningAllowed: false,
  });
}

export function resolveValidatorAppeal({
  appeal,
  caseRecord,
  currentEpoch,
  reviewerPanel,
  votes,
  decisionThresholdBps = 6667,
}) {
  validateCase(caseRecord);
  safeEpoch(currentEpoch, "currentEpoch");
  const appealKeys = [
    "appealId", "caseId", "validatorId", "evidenceDigest",
    "policyVersion", "openedEpoch", "status",
  ];
  if (!appeal || typeof appeal !== "object" || Array.isArray(appeal) ||
      Object.keys(appeal).sort().join("|") !== appealKeys.slice().sort().join("|") ||
      !ID.test(appeal.appealId ?? "") || appeal.status !== "OPEN" ||
      appeal.caseId !== caseRecord.caseId ||
      appeal.validatorId !== caseRecord.validatorId ||
      appeal.evidenceDigest !== caseRecord.evidenceDigest ||
      appeal.policyVersion !== caseRecord.policyVersion ||
      caseRecord.status !== "APPEAL_OPEN") {
    fail("VALIDATOR_APPEAL_BINDING_INVALID");
  }
  safeEpoch(appeal.openedEpoch, "openedEpoch");
  if (appeal.openedEpoch < caseRecord.createdEpoch ||
      appeal.openedEpoch > caseRecord.appealDeadlineEpoch ||
      currentEpoch < appeal.openedEpoch) {
    fail("VALIDATOR_APPEAL_EPOCH_ORDER_INVALID");
  }
  if (!Number.isSafeInteger(decisionThresholdBps) ||
      decisionThresholdBps < 5001 || decisionThresholdBps > 10_000) {
    fail("VALIDATOR_APPEAL_THRESHOLD_INVALID");
  }
  if (!Array.isArray(reviewerPanel) || reviewerPanel.length < 3 || reviewerPanel.length > 32 ||
      !Array.isArray(votes) || votes.length === 0) {
    fail("VALIDATOR_APPEAL_PANEL_INVALID");
  }

  const reviewers = new Map();
  const operators = new Set();
  for (const reviewer of reviewerPanel) {
    const keys = ["reviewerId", "operatorId", "independenceProofHash", "conflictFree"];
    if (!reviewer || typeof reviewer !== "object" || Array.isArray(reviewer) ||
        Object.keys(reviewer).sort().join("|") !== keys.slice().sort().join("|") ||
        !ID.test(reviewer.reviewerId ?? "") ||
        !ID.test(reviewer.operatorId ?? "") ||
        !HASH.test(reviewer.independenceProofHash ?? "") ||
        reviewer.conflictFree !== true ||
        reviewer.reviewerId === appeal.validatorId ||
        reviewers.has(reviewer.reviewerId) || operators.has(reviewer.operatorId)) {
      fail("VALIDATOR_APPEAL_REVIEWER_NOT_INDEPENDENT");
    }
    reviewers.set(reviewer.reviewerId, reviewer);
    operators.add(reviewer.operatorId);
  }

  const seenVotes = new Set();
  let uphold = 0;
  let overturn = 0;
  for (const vote of votes) {
    const keys = ["reviewerId", "decision"];
    if (!vote || typeof vote !== "object" || Array.isArray(vote) ||
        Object.keys(vote).sort().join("|") !== keys.slice().sort().join("|") ||
        !reviewers.has(vote.reviewerId) || seenVotes.has(vote.reviewerId) ||
        !["UPHOLD", "OVERTURN"].includes(vote.decision)) {
      fail("VALIDATOR_APPEAL_VOTE_INVALID");
    }
    seenVotes.add(vote.reviewerId);
    if (vote.decision === "UPHOLD") uphold += 1;
    else overturn += 1;
  }

  const requiredVotes = Math.floor((reviewerPanel.length * decisionThresholdBps + 9_999) / 10_000);
  if (votes.length < requiredVotes) {
    return Object.freeze({
      status: "REVIEW_INCOMPLETE",
      requiredVotes,
      receivedVotes: votes.length,
      appeal: Object.freeze({ ...appeal }),
      caseRecord: Object.freeze({ ...caseRecord }),
      slashExecutionAllowed: false,
      stakeReleaseAllowed: false,
      validatorSigningAllowed: false,
    });
  }
  if (BigInt(uphold) * 10_000n >= BigInt(reviewerPanel.length) * BigInt(decisionThresholdBps)) {
    const nextCase = Object.freeze({ ...caseRecord, status: "SLASH_CONFIRMED" });
    return Object.freeze({
      status: "UPHELD",
      requiredVotes,
      receivedVotes: votes.length,
      upholdVotes: uphold,
      overturnVotes: overturn,
      appeal: Object.freeze({ ...appeal, status: "RESOLVED_UPHELD" }),
      caseRecord: nextCase,
      slashExecutionAllowed: true,
      stakeReleaseAllowed: false,
      validatorSigningAllowed: false,
    });
  }
  if (BigInt(overturn) * 10_000n >= BigInt(reviewerPanel.length) * BigInt(decisionThresholdBps)) {
    const nextCase = Object.freeze({ ...caseRecord, status: "SLASH_CANCELLED" });
    return Object.freeze({
      status: "OVERTURNED",
      requiredVotes,
      receivedVotes: votes.length,
      upholdVotes: uphold,
      overturnVotes: overturn,
      appeal: Object.freeze({ ...appeal, status: "RESOLVED_OVERTURNED" }),
      caseRecord: nextCase,
      slashExecutionAllowed: false,
      stakeReleaseAllowed: true,
      // Suspension remains until a separate security re-admission transition.
      validatorSigningAllowed: false,
    });
  }
  return Object.freeze({
    status: "NO_DECISION",
    requiredVotes,
    receivedVotes: votes.length,
    upholdVotes: uphold,
    overturnVotes: overturn,
    appeal: Object.freeze({ ...appeal }),
    caseRecord: Object.freeze({ ...caseRecord }),
    slashExecutionAllowed: false,
    stakeReleaseAllowed: false,
    validatorSigningAllowed: false,
  });
}
