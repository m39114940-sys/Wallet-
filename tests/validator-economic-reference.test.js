import test from "node:test";
import assert from "node:assert/strict";
import {
  applyValidatorSlash,
  calculateEffectiveStake,
  calculateEffectiveStakeWeights,
  distributeDutyRewards,
  releaseStakeUnbond,
  requestStakeUnbond,
  splitFeeUnits,
  ValidatorEconomicsError,
} from "../node/validator-economic-reference.js";

const position = (overrides = {}) => ({
  positionId: "bond-1",
  ownerId: "owner-1",
  validatorId: "validator-1",
  amountUnits: "1000000",
  activationEpoch: 5,
  unbondRequestEpoch: null,
  releaseEpoch: null,
  status: "ACTIVE",
  slashLocked: false,
  slashEvidenceIds: [],
  ...overrides,
});

test("effective stake counts only activated active unlocked positions", () => {
  const result = calculateEffectiveStake([
    position(),
    position({ positionId: "bond-2", amountUnits: "500000" }),
    position({ positionId: "bond-pending", validatorId: "validator-2", activationEpoch: 9 }),
    position({ positionId: "bond-locked", validatorId: "validator-3", slashLocked: true }),
    position({ positionId: "bond-exit", validatorId: "validator-4", status: "UNBONDING", unbondRequestEpoch: 8, releaseEpoch: 12 }),
  ], 8);
  assert.deepEqual(result, [{ validatorId: "validator-1", effectiveStakeUnits: "1500000" }]);
});

test("effective stake applies the existing maxShareBps cap deterministically", () => {
  const positions = [
    position({ positionId: "bond-heavy", validatorId: "validator-a", amountUnits: "8000000" }),
    position({ positionId: "bond-b", validatorId: "validator-b", amountUnits: "1000000" }),
    position({ positionId: "bond-c", validatorId: "validator-c", amountUnits: "1000000" }),
  ];
  const result = calculateEffectiveStakeWeights(positions, 8, 4000);
  const total = result.reduce((sum, item) => sum + BigInt(item.weightUnits), 0n);
  for (const item of result) {
    assert.ok(BigInt(item.weightUnits) * 10_000n <= total * 4_000n);
  }
  assert.deepEqual(result, calculateEffectiveStakeWeights(positions.slice().reverse(), 8, 4000));
});

test("stake weight cap rejects impossible validator counts and invalid policy", () => {
  assert.throws(() => calculateEffectiveStakeWeights([
    position({ validatorId: "validator-a" }),
    position({ positionId: "bond-b", validatorId: "validator-b" }),
  ], 8, 4000), /VALIDATOR_STAKE_WEIGHT_CAP_INFEASIBLE/);
  assert.throws(() => calculateEffectiveStakeWeights([position()], 8, 0),
    /VALIDATOR_STAKE_WEIGHT_CAP_INVALID/);
});

test("duplicate stake position IDs are rejected", () => {
  assert.throws(() => calculateEffectiveStake([position(), position()], 8),
    /VALIDATOR_STAKE_POSITION_ID_DUPLICATE/);
});

test("unbonding is an epoch-based transition and exact retries are idempotent", () => {
  const first = requestStakeUnbond(position(), { currentEpoch: 10, unbondingEpochs: 5 });
  assert.equal(first.position.status, "UNBONDING");
  assert.equal(first.position.releaseEpoch, 15);
  assert.equal(first.idempotent, false);
  const retry = requestStakeUnbond(first.position, { currentEpoch: 11, unbondingEpochs: 5 });
  assert.equal(retry.idempotent, true);
  assert.equal(retry.position.releaseEpoch, 15);
});

test("unbond release is blocked by pending evidence or a safety halt", () => {
  const pending = requestStakeUnbond(position(), { currentEpoch: 10, unbondingEpochs: 5 }).position;
  const evidenceHold = releaseStakeUnbond(pending, {
    currentEpoch: 20, pendingEvidence: true, safetyHalt: false,
  });
  const safetyHold = releaseStakeUnbond(pending, {
    currentEpoch: 20, pendingEvidence: false, safetyHalt: true,
  });
  assert.equal(evidenceHold.blocked, true);
  assert.equal(evidenceHold.releasedUnits, "0");
  assert.equal(safetyHold.blocked, true);
  const lockedPosition = Object.freeze({ ...pending, slashLocked: true });
  const lockedHold = releaseStakeUnbond(lockedPosition, {
    currentEpoch: 20, pendingEvidence: false, safetyHalt: false,
  });
  assert.equal(lockedHold.blocked, true);
});

test("unbond release waits for maturity and returns exact integer units", () => {
  const pending = requestStakeUnbond(position(), { currentEpoch: 10, unbondingEpochs: 5 }).position;
  assert.throws(() => releaseStakeUnbond(pending, {
    currentEpoch: 14, pendingEvidence: false, safetyHalt: false,
  }), /VALIDATOR_STAKE_UNBOND_NOT_MATURE/);
  const released = releaseStakeUnbond(pending, {
    currentEpoch: 15, pendingEvidence: false, safetyHalt: false,
  });
  assert.equal(released.releasedUnits, "1000000");
  assert.equal(released.position.amountUnits, "0");
  assert.equal(released.position.status, "RELEASED");
});

test("validator-wide slashing is integer-only and idempotent per evidence ID", () => {
  const first = applyValidatorSlash([position()], {
    validatorId: "validator-1",
    evidenceId: "double-sign-42",
    slashBps: 500,
    appliedEvidenceIds: [],
  });
  assert.equal(first.burnedUnits, "50000");
  assert.equal(first.positions[0].amountUnits, "950000");
  const retry = applyValidatorSlash(first.positions, {
    validatorId: "validator-1",
    evidenceId: "double-sign-42",
    slashBps: 500,
    appliedEvidenceIds: first.appliedEvidenceIds,
  });
  assert.equal(retry.idempotent, true);
  assert.equal(retry.burnedUnits, "0");
  assert.equal(retry.positions[0].amountUnits, "950000");
});

test("validator-wide slashing validates every position before sorting", () => {
  assert.throws(() => applyValidatorSlash([null], {
    validatorId: "validator-1",
    evidenceId: "bad-input",
    slashBps: 500,
    appliedEvidenceIds: [],
  }), /VALIDATOR_STAKE_POSITION_INVALID/);
});

test("splitting stake across positions cannot reduce the aggregate slash", () => {
  const result = applyValidatorSlash([
    position({ positionId: "bond-b", amountUnits: "500000" }),
    position({ positionId: "bond-a", amountUnits: "500000" }),
  ], {
    validatorId: "validator-1",
    evidenceId: "same-offense",
    slashBps: 500,
    appliedEvidenceIds: [],
  });
  assert.equal(result.burnedUnits, "50000");
  assert.deepEqual(result.positions.map((item) => item.amountUnits), ["475000", "475000"]);
});

test("validator-level evidence ledger prevents replay against later deposits", () => {
  const result = applyValidatorSlash([position()], {
    validatorId: "validator-1",
    evidenceId: "one-offense",
    slashBps: 500,
    appliedEvidenceIds: [],
  });
  const laterDeposit = position({ positionId: "later-bond", amountUnits: "2000000" });
  const retry = applyValidatorSlash([laterDeposit], {
    validatorId: "validator-1",
    evidenceId: "one-offense",
    slashBps: 500,
    appliedEvidenceIds: result.appliedEvidenceIds,
  });
  assert.equal(retry.idempotent, true);
  assert.equal(retry.burnedUnits, "0");
  assert.equal(retry.positions[0].amountUnits, "2000000");
});

test("a full validator slash moves every bond to terminal SLASHED state", () => {
  const result = applyValidatorSlash([
    position(),
    position({ positionId: "bond-2", amountUnits: "500000" }),
  ], {
    validatorId: "validator-1",
    evidenceId: "proven-equivocation",
    slashBps: 10000,
    appliedEvidenceIds: [],
  });
  assert.equal(result.burnedUnits, "1500000");
  assert.deepEqual(result.positions.map((item) => item.status), ["SLASHED", "SLASHED"]);
});

test("released stake is excluded and cannot be slashed", () => {
  const pending = requestStakeUnbond(position(), { currentEpoch: 10, unbondingEpochs: 1 }).position;
  const released = releaseStakeUnbond(pending, {
    currentEpoch: 11, pendingEvidence: false, safetyHalt: false,
  }).position;
  assert.throws(() => applyValidatorSlash([released], {
    validatorId: "validator-1",
    evidenceId: "late-evidence",
    slashBps: 1000,
    appliedEvidenceIds: [],
  }), /VALIDATOR_SLASH_NO_SLASHABLE_STAKE/);
});

test("partial per-position evidence state fails closed", () => {
  assert.throws(() => applyValidatorSlash([
    position({ slashEvidenceIds: ["same-offense"] }),
    position({ positionId: "bond-2", amountUnits: "500000" }),
  ], {
    validatorId: "validator-1",
    evidenceId: "same-offense",
    slashBps: 500,
    appliedEvidenceIds: [],
  }), /VALIDATOR_SLASH_PARTIAL_EVIDENCE_STATE/);
});

test("fee split preserves every micro-unit with configurable policy", () => {
  const result = splitFeeUnits("101", {
    validatorMiner: 8500, treasury: 1000, burn: 500,
  });
  assert.equal(result.validatorMinerUnits, "86");
  assert.equal(result.treasuryUnits, "10");
  assert.equal(result.burnUnits, "5");
  assert.equal(result.totalUnits, "101");
});

test("duty rewards are allocated by finalized timely work, not stake", () => {
  const result = distributeDutyRewards({
    poolUnits: "1001",
    policyVersion: 3,
    duties: [
      { dutyId: "d-1", validatorId: "validator-b", points: 2, outcome: "VALID_TIMELY", finalized: true },
      { dutyId: "d-2", validatorId: "validator-a", points: 1, outcome: "VALID_TIMELY", finalized: true },
      { dutyId: "d-3", validatorId: "validator-a", points: 0, outcome: "VALID_LATE", finalized: true },
      { dutyId: "d-4", validatorId: "validator-c", points: 0, outcome: "MISSED", finalized: true },
    ],
  });
  assert.deepEqual(result.allocations, [
    { validatorId: "validator-a", points: "1", rewardUnits: "334" },
    { validatorId: "validator-b", points: "2", rewardUnits: "667" },
  ]);
  assert.equal(result.unallocatedUnits, "0");
});

test("zero valid reward points leave the pool unallocated", () => {
  const result = distributeDutyRewards({
    poolUnits: "500",
    policyVersion: 1,
    duties: [
      { dutyId: "d-late", validatorId: "validator-a", points: 0, outcome: "VALID_LATE", finalized: true },
      { dutyId: "d-missed", validatorId: "validator-b", points: 0, outcome: "MISSED", finalized: true },
    ],
  });
  assert.equal(result.totalPoints, "0");
  assert.equal(result.unallocatedUnits, "500");
  assert.deepEqual(result.allocations, []);
});

test("duplicate duty IDs cannot be paid twice", () => {
  const duty = { dutyId: "same-duty", validatorId: "validator-a", points: 1, outcome: "VALID_TIMELY", finalized: true };
  assert.throws(() => distributeDutyRewards({
    poolUnits: "10", policyVersion: 1, duties: [duty, duty],
  }), /VALIDATOR_REWARD_DUTY_DUPLICATE/);
});

test("unfinalized or late duties cannot earn positive points", () => {
  assert.throws(() => distributeDutyRewards({
    poolUnits: "10",
    policyVersion: 1,
    duties: [{ dutyId: "d-1", validatorId: "validator-a", points: 1, outcome: "VALID_TIMELY", finalized: false }],
  }), /VALIDATOR_REWARD_DUTY_INVALID/);
  assert.throws(() => distributeDutyRewards({
    poolUnits: "10",
    policyVersion: 1,
    duties: [{ dutyId: "d-2", validatorId: "validator-a", points: 1, outcome: "VALID_LATE", finalized: true }],
  }), /VALIDATOR_REWARD_DUTY_INVALID/);
});

test("invalid fee policy and malformed unit amounts fail closed", () => {
  assert.throws(() => splitFeeUnits("10", {
    validatorMiner: 8500, treasury: 1000, burn: 499,
  }), /VALIDATOR_FEE_POLICY_NOT_10000_BPS/);
  assert.throws(() => splitFeeUnits("-1", {
    validatorMiner: 8500, treasury: 1000, burn: 500,
  }), /VALIDATOR_ECONOMICS_UNITS_INVALID/);
  assert.equal(new ValidatorEconomicsError("fixture").name, "ValidatorEconomicsError");
});
