// Deterministic staking and duty-reward reference transitions.
// This module is deliberately not connected to chain state, Genesis, or Mainnet economics.
// All monetary values are canonical integer micro-SNN decimal strings.

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const UNITS = /^(0|[1-9][0-9]*)$/;
const BPS = 10_000;

export class ValidatorEconomicsError extends Error {
  constructor(code) {
    super(code);
    this.name = "ValidatorEconomicsError";
    this.code = code;
  }
}

function fail(code) {
  throw new ValidatorEconomicsError(code);
}

function units(value, field, allowZero = true) {
  if (typeof value !== "string" || !UNITS.test(value) || (!allowZero && value === "0")) {
    fail("VALIDATOR_ECONOMICS_UNITS_INVALID:" + field);
  }
  return BigInt(value);
}

function compareIds(left, right) {\n  return Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8"));\n}\n\nfunction epoch(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail("VALIDATOR_ECONOMICS_EPOCH_INVALID:" + field);
  }
  return value;
}

function validatePosition(position) {
  const keys = [
    "positionId", "ownerId", "validatorId", "amountUnits",
    "activationEpoch", "unbondRequestEpoch", "releaseEpoch",
    "status", "slashLocked", "slashEvidenceIds",
  ];
  if (!position || typeof position !== "object" || Array.isArray(position) ||
      Object.keys(position).sort().join("|") !== keys.slice().sort().join("|") ||
      !ID.test(position.positionId ?? "") ||
      !ID.test(position.ownerId ?? "") ||
      !ID.test(position.validatorId ?? "") ||
      typeof position.slashLocked !== "boolean" ||
      !Array.isArray(position.slashEvidenceIds) ||
      position.slashEvidenceIds.some((id) => typeof id !== "string" || !ID.test(id)) ||
      new Set(position.slashEvidenceIds).size !== position.slashEvidenceIds.length ||
      !["ACTIVE", "UNBONDING", "RELEASED", "SLASHED"].includes(position.status)) {
    fail("VALIDATOR_STAKE_POSITION_INVALID");
  }
  const amount = units(position.amountUnits, "amountUnits");
  epoch(position.activationEpoch, "activationEpoch");
  if (position.unbondRequestEpoch !== null) epoch(position.unbondRequestEpoch, "unbondRequestEpoch");
  if (position.releaseEpoch !== null) epoch(position.releaseEpoch, "releaseEpoch");
  if (position.status === "ACTIVE" &&
      (position.unbondRequestEpoch !== null || position.releaseEpoch !== null || amount === 0n)) {
    fail("VALIDATOR_STAKE_POSITION_STATE_INVALID");
  }
  if (position.status === "UNBONDING" &&
      (position.unbondRequestEpoch === null || position.releaseEpoch === null ||
       position.releaseEpoch <= position.unbondRequestEpoch || amount === 0n)) {
    fail("VALIDATOR_STAKE_POSITION_STATE_INVALID");
  }
  if (position.status === "RELEASED" && (amount !== 0n || position.releaseEpoch === null)) {
    fail("VALIDATOR_STAKE_POSITION_STATE_INVALID");
  }
  if (position.status === "SLASHED" && (amount !== 0n || position.slashEvidenceIds.length === 0)) {
    fail("VALIDATOR_STAKE_POSITION_STATE_INVALID");
  }
  return amount;
}

export function calculateEffectiveStake(positions, currentEpoch) {
  epoch(currentEpoch, "currentEpoch");
  if (!Array.isArray(positions)) fail("VALIDATOR_STAKE_POSITIONS_INVALID");
  const seen = new Set();
  const totals = new Map();
  for (const position of positions) {
    const amount = validatePosition(position);
    if (seen.has(position.positionId)) fail("VALIDATOR_STAKE_POSITION_ID_DUPLICATE");
    seen.add(position.positionId);
    if (position.status !== "ACTIVE" || position.slashLocked ||
        position.activationEpoch > currentEpoch) continue;
    totals.set(position.validatorId, (totals.get(position.validatorId) ?? 0n) + amount);
  }
  return Object.freeze([...totals.entries()]
    .sort(([left], [right]) => compareIds(left, right))
    .map(([validatorId, amount]) => Object.freeze({
      validatorId,
      effectiveStakeUnits: amount.toString(),
    })));
}

export function requestStakeUnbond(position, { currentEpoch, unbondingEpochs }) {
  const amount = validatePosition(position);
  epoch(currentEpoch, "currentEpoch");
  if (!Number.isSafeInteger(unbondingEpochs) || unbondingEpochs < 1) {
    fail("VALIDATOR_UNBONDING_POLICY_INVALID");
  }
  if (position.status === "UNBONDING") {
    return Object.freeze({ position: Object.freeze({ ...position }), idempotent: true });
  }
  if (position.status !== "ACTIVE" || amount === 0n || currentEpoch < position.activationEpoch) {
    fail("VALIDATOR_STAKE_UNBOND_NOT_ALLOWED");
  }
  if (currentEpoch > Number.MAX_SAFE_INTEGER - unbondingEpochs) {
    fail("VALIDATOR_STAKE_EPOCH_OVERFLOW");
  }
  const next = Object.freeze({
    ...position,
    status: "UNBONDING",
    unbondRequestEpoch: currentEpoch,
    releaseEpoch: currentEpoch + unbondingEpochs,
  });
  return Object.freeze({ position: next, idempotent: false });
}

export function releaseStakeUnbond(position, {
  currentEpoch,
  pendingEvidence,
  safetyHalt,
}) {
  const amount = validatePosition(position);
  epoch(currentEpoch, "currentEpoch");
  if (typeof pendingEvidence !== "boolean" || typeof safetyHalt !== "boolean") {
    fail("VALIDATOR_STAKE_RELEASE_GATES_INVALID");
  }
  if (position.status !== "UNBONDING" || amount === 0n || position.releaseEpoch === null) {
    fail("VALIDATOR_STAKE_RELEASE_NOT_PENDING");
  }
  if (pendingEvidence || position.slashLocked || safetyHalt) {
    return Object.freeze({ position: Object.freeze({ ...position }), releasedUnits: "0", blocked: true });
  }
  if (currentEpoch < position.releaseEpoch) {
    fail("VALIDATOR_STAKE_UNBOND_NOT_MATURE");
  }
  const released = position.amountUnits;
  const next = Object.freeze({
    ...position,
    amountUnits: "0",
    status: "RELEASED",
    slashLocked: false,
  });
  return Object.freeze({ position: next, releasedUnits: released, blocked: false });
}

export function applyStakeSlash(position, {
  evidenceId,
  slashBps,
}) {
  const amount = validatePosition(position);
  if (!ID.test(evidenceId ?? "") ||
      !Number.isSafeInteger(slashBps) || slashBps < 1 || slashBps > BPS) {
    fail("VALIDATOR_SLASH_POLICY_OR_EVIDENCE_INVALID");
  }
  if (position.status === "RELEASED") fail("VALIDATOR_SLASH_AFTER_RELEASE");
  if (position.slashEvidenceIds.includes(evidenceId)) {
    return Object.freeze({
      position: Object.freeze({ ...position }),
      burnedUnits: "0",
      idempotent: true,
    });
  }
  if (amount === 0n) fail("VALIDATOR_SLASH_POSITION_EMPTY");\n  const burned = (amount * BigInt(slashBps)) / 10_000n;
  const remaining = amount - burned;
  const next = Object.freeze({
    ...position,
    amountUnits: remaining.toString(),
    status: remaining === 0n ? "SLASHED" : position.status,
    slashLocked: remaining === 0n ? false : position.slashLocked,
    slashEvidenceIds: Object.freeze([...position.slashEvidenceIds, evidenceId]),
  });
  return Object.freeze({
    position: next,
    burnedUnits: burned.toString(),
    idempotent: false,
  });
}

export function splitFeeUnits(feeUnits, policyBps) {
  const fee = units(feeUnits, "feeUnits");
  const keys = ["validatorMiner", "treasury", "burn"];
  if (!policyBps || typeof policyBps !== "object" || Array.isArray(policyBps) ||
      Object.keys(policyBps).sort().join("|") !== keys.slice().sort().join("|")) {
    fail("VALIDATOR_FEE_POLICY_INVALID");
  }
  let total = 0;
  for (const key of keys) {
    const value = policyBps[key];
    if (!Number.isSafeInteger(value) || value < 0 || value > BPS) {
      fail("VALIDATOR_FEE_POLICY_INVALID");
    }
    total += value;
  }
  if (total !== BPS) fail("VALIDATOR_FEE_POLICY_NOT_10000_BPS");

  const validatorMiner = (fee * BigInt(policyBps.validatorMiner)) / 10_000n;
  const treasury = (fee * BigInt(policyBps.treasury)) / 10_000n;
  const burn = (fee * BigInt(policyBps.burn)) / 10_000n;
  // All division dust is assigned to the validator/miner pool, preserving every micro-unit.
  const remainder = fee - validatorMiner - treasury - burn;
  return Object.freeze({
    validatorMinerUnits: (validatorMiner + remainder).toString(),
    treasuryUnits: treasury.toString(),
    burnUnits: burn.toString(),
    totalUnits: fee.toString(),
  });
}

export function distributeDutyRewards({ poolUnits, duties, policyVersion }) {
  const pool = units(poolUnits, "poolUnits");
  if (!Array.isArray(duties) || !Number.isSafeInteger(policyVersion) || policyVersion < 1) {
    fail("VALIDATOR_REWARD_INPUT_INVALID");
  }
  const seen = new Set();
  const pointsByValidator = new Map();
  for (const duty of duties) {
    const keys = ["dutyId", "validatorId", "points", "outcome", "finalized"];
    if (!duty || typeof duty !== "object" || Array.isArray(duty) ||
        Object.keys(duty).sort().join("|") !== keys.slice().sort().join("|") ||
        !ID.test(duty.dutyId ?? "") || !ID.test(duty.validatorId ?? "") ||
        !Number.isSafeInteger(duty.points) || duty.points < 0 ||
        !["VALID_TIMELY", "VALID_LATE", "INVALID", "MISSED"].includes(duty.outcome) ||
        duty.finalized !== true ||
        (duty.outcome === "VALID_TIMELY" && duty.points < 1) ||
        (duty.outcome !== "VALID_TIMELY" && duty.points !== 0)) {
      fail("VALIDATOR_REWARD_DUTY_INVALID");
    }
    if (seen.has(duty.dutyId)) fail("VALIDATOR_REWARD_DUTY_DUPLICATE");
    seen.add(duty.dutyId);
    if (duty.outcome === "VALID_TIMELY") {
      pointsByValidator.set(
        duty.validatorId,
        (pointsByValidator.get(duty.validatorId) ?? 0n) + BigInt(duty.points),
      );
    }
  }

  const entries = [...pointsByValidator.entries()].sort(([left], [right]) =>
    left.localeCompare(right, "en"));
  const totalPoints = entries.reduce((sum, [, points]) => sum + points, 0n);
  if (totalPoints === 0n) {
    return Object.freeze({
      policyVersion,
      totalPoints: "0",
      unallocatedUnits: pool.toString(),
      allocations: Object.freeze([]),
    });
  }

  const allocations = entries.map(([validatorId, points]) => ({
    validatorId,
    points: points.toString(),
    rewardUnits: ((pool * points) / totalPoints).toString(),
  }));
  const allocated = allocations.reduce((sum, item) => sum + BigInt(item.rewardUnits), 0n);
  let dust = pool - allocated;
  // Floor allocation leaves fewer residual micro-units than recipient count.
  for (let index = 0; dust > 0n; index += 1, dust -= 1n) {
    allocations[index].rewardUnits = (BigInt(allocations[index].rewardUnits) + 1n).toString();
  }
  return Object.freeze({
    policyVersion,
    totalPoints: totalPoints.toString(),
    unallocatedUnits: "0",
    allocations: Object.freeze(allocations.map((item) => Object.freeze(item))),
  });
}
