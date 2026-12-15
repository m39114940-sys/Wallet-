import test from "node:test";
import assert from "node:assert/strict";
import {
  openValidatorAppeal,
  resolveValidatorAppeal,
} from "../node/validator-appeal-reference.js";

const caseRecord = (overrides = {}) => ({
  caseId: "case-001",
  validatorId: "validator-target",
  evidenceDigest: "a".repeat(64),
  policyVersion: 2,
  slashBps: 500,
  createdEpoch: 100,
  appealDeadlineEpoch: 110,
  status: "PENDING_ADJUDICATION",
  ...overrides,
});
const panel = [
  { reviewerId: "reviewer-a", operatorId: "operator-a", independenceProofHash: "1".repeat(64), conflictFree: true },
  { reviewerId: "reviewer-b", operatorId: "operator-b", independenceProofHash: "2".repeat(64), conflictFree: true },
  { reviewerId: "reviewer-c", operatorId: "operator-c", independenceProofHash: "3".repeat(64), conflictFree: true },
];
const open = () => openValidatorAppeal({
  caseRecord: caseRecord(),
  appealId: "appeal-001",
  appellantValidatorId: "validator-target",
  currentEpoch: 105,
});
const vote = (reviewerId, decision) => ({ reviewerId, decision });

test("appeal opens only for the affected validator inside the fixed epoch window", () => {
  const result = open();
  assert.equal(result.appeal.status, "OPEN");
  assert.equal(result.caseRecord.status, "APPEAL_OPEN");
  assert.equal(result.slashExecutionAllowed, false);
  assert.equal(result.stakeReleaseAllowed, false);
  assert.equal(result.validatorSigningAllowed, false);
});

test("appeal cannot be opened by another validator or after its deadline", () => {
  assert.throws(() => openValidatorAppeal({
    caseRecord: caseRecord(),
    appealId: "appeal-001",
    appellantValidatorId: "attacker",
    currentEpoch: 105,
  }), /VALIDATOR_APPEAL_IDENTITY_INVALID/);
  assert.throws(() => openValidatorAppeal({
    caseRecord: caseRecord(),
    appealId: "appeal-001",
    appellantValidatorId: "validator-target",
    currentEpoch: 111,
  }), /VALIDATOR_APPEAL_WINDOW_CLOSED/);
});

test("independent panel upholds proven slash with two thirds vote", () => {
  const opened = open();
  const result = resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: panel,
    votes: [vote("reviewer-a", "UPHOLD"), vote("reviewer-b", "UPHOLD")],
  });
  assert.equal(result.status, "UPHELD");
  assert.equal(result.caseRecord.status, "SLASH_CONFIRMED");
  assert.equal(result.slashExecutionAllowed, true);
  assert.equal(result.stakeReleaseAllowed, false);
  assert.equal(result.validatorSigningAllowed, false);
});

test("independent panel overturns case but does not automatically restore signing", () => {
  const opened = open();
  const result = resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: panel,
    votes: [vote("reviewer-a", "OVERTURN"), vote("reviewer-b", "OVERTURN")],
  });
  assert.equal(result.status, "OVERTURNED");
  assert.equal(result.caseRecord.status, "SLASH_CANCELLED");
  assert.equal(result.slashExecutionAllowed, false);
  assert.equal(result.stakeReleaseAllowed, true);
  assert.equal(result.validatorSigningAllowed, false);
});

test("one vote is insufficient and keeps slash, stake and signing locked", () => {
  const opened = open();
  const result = resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: panel,
    votes: [vote("reviewer-a", "OVERTURN")],
  });
  assert.equal(result.status, "REVIEW_INCOMPLETE");
  assert.equal(result.slashExecutionAllowed, false);
  assert.equal(result.stakeReleaseAllowed, false);
  assert.equal(result.validatorSigningAllowed, false);
});

test("four-member appeal panel requires three votes for a two-thirds quorum", () => {
  const opened = open();
  const four = [
    ...panel,
    { reviewerId: "reviewer-d", operatorId: "operator-d", independenceProofHash: "4".repeat(64), conflictFree: true },
  ];
  const twoVotes = resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: four,
    votes: [vote("reviewer-a", "UPHOLD"), vote("reviewer-b", "UPHOLD")],
  });
  assert.equal(twoVotes.status, "REVIEW_INCOMPLETE");
  assert.equal(twoVotes.requiredVotes, 3);
  const threeVotes = resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: four,
    votes: [
      vote("reviewer-a", "UPHOLD"),
      vote("reviewer-b", "UPHOLD"),
      vote("reviewer-c", "UPHOLD"),
    ],
  });
  assert.equal(threeVotes.status, "UPHELD");
});

test("reviewers must have unique independent operator identities and no conflicts", () => {
  const opened = open();
  const duplicateOperators = [
    panel[0],
    { ...panel[1], operatorId: panel[0].operatorId },
    panel[2],
  ];
  assert.throws(() => resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: duplicateOperators,
    votes: [vote("reviewer-a", "OVERTURN"), vote("reviewer-b", "OVERTURN")],
  }), /VALIDATOR_APPEAL_REVIEWER_NOT_INDEPENDENT/);
  assert.throws(() => resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: panel.map((reviewer, index) => index === 2 ? { ...reviewer, conflictFree: false } : reviewer),
    votes: [vote("reviewer-a", "OVERTURN"), vote("reviewer-b", "OVERTURN")],
  }), /VALIDATOR_APPEAL_REVIEWER_NOT_INDEPENDENT/);
});

test("duplicate, foreign, or malformed votes are rejected", () => {
  const opened = open();
  assert.throws(() => resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: panel,
    votes: [vote("reviewer-a", "UPHOLD"), vote("reviewer-a", "OVERTURN")],
  }), /VALIDATOR_APPEAL_VOTE_INVALID/);
  assert.throws(() => resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: opened.caseRecord,
    currentEpoch: 106,
    reviewerPanel: panel,
    votes: [vote("outsider", "OVERTURN"), vote("reviewer-a", "OVERTURN")],
  }), /VALIDATOR_APPEAL_VOTE_INVALID/);
});

test("appeal cannot change if the evidence digest or policy version differs", () => {
  const opened = open();
  assert.throws(() => resolveValidatorAppeal({
    appeal: opened.appeal,
    caseRecord: caseRecord({ status: "APPEAL_OPEN", evidenceDigest: "b".repeat(64) }),
    currentEpoch: 106,
    reviewerPanel: panel,
    votes: [vote("reviewer-a", "OVERTURN"), vote("reviewer-b", "OVERTURN")],
  }), /VALIDATOR_APPEAL_BINDING_INVALID/);
});
