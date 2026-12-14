// Deterministic, integer-only sustainability accounting for validator compensation.
// Reference module: it does not mint, transfer, or mutate consensus state.
// A production caller must supply finalized transaction counts/rewards and atomically
// commit the returned reserve balance, fee split, burn, and validator payouts.

const BPS = 10_000n;
const UNITS = /^(0|[1-9][0-9]*)$/;

export class FeeSustainabilityError extends Error {
  constructor(code) {
    super(code);
    this.name = "FeeSustainabilityError";
    this.code = code;
  }
}

function fail(code) {
  throw new FeeSustainabilityError(code);
}

function amount(value, field) {
  if (typeof value !== "string" || !UNITS.test(value)) fail("FEE_SUSTAINABILITY_AMOUNT_INVALID:" + field);
  return BigInt(value);
}

function bps(value, field) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) {
    fail("FEE_SUSTAINABILITY_BPS_INVALID:" + field);
  }
  return BigInt(value);
}

function validatePolicy(policy) {
  const keys = ["validatorFeeBps", "reserveFeeBps", "burnFeeBps", "validatorRewardContributionBps", "reserveFloorUnits"];
  if (!policy || typeof policy !== "object" || Array.isArray(policy) ||
      Object.keys(policy).sort().join("|") !== keys.slice().sort().join("|")) {
    fail("FEE_SUSTAINABILITY_POLICY_SCHEMA_INVALID");
  }
  const validatorFeeBps = bps(policy.validatorFeeBps, "validatorFeeBps");
  const reserveFeeBps = bps(policy.reserveFeeBps, "reserveFeeBps");
  const burnFeeBps = bps(policy.burnFeeBps, "burnFeeBps");
  const validatorRewardContributionBps = bps(policy.validatorRewardContributionBps, "validatorRewardContributionBps");
  if (validatorFeeBps + reserveFeeBps + burnFeeBps !== BPS) {
    fail("FEE_SUSTAINABILITY_FEE_SPLIT_NOT_10000_BPS");
  }
  return {
    validatorFeeBps,
    reserveFeeBps,
    burnFeeBps,
    validatorRewardContributionBps,
    reserveFloor: amount(policy.reserveFloorUnits, "reserveFloorUnits"),
  };
}

/**
 * Settle one finalized accounting period.
 *
 * feesTotalUnits is the aggregate of actual finalized transaction fees for the period,
 * not a txCount multiplied by a presumed flat fee. Inputs are canonical decimal micro-SNN strings.
 * grossValidatorRewardUnits is an
 * already-authorized reward budget, not a mint instruction. The configured contribution
 * is withheld into the reserve; it is not charged to users a second time.
 *
 * Any requested reserve subsidy is capped by the balance above reserveFloorUnits.
 * Thus no period can spend the protected floor or create an unfunded validator payout.
 */
export function settleFeeSustainabilityPeriod({
  feesTotalUnits,
  priorReserveUnits,
  grossValidatorRewardUnits,
  requestedSubsidyUnits,
  policy,
}) {
  const p = validatePolicy(policy);
  const feesTotal = amount(feesTotalUnits, "feesTotalUnits");
  const priorReserve = amount(priorReserveUnits, "priorReserveUnits");
  const grossReward = amount(grossValidatorRewardUnits, "grossValidatorRewardUnits");
  const requestedSubsidy = amount(requestedSubsidyUnits, "requestedSubsidyUnits");

  const validatorFee = (feesTotal * p.validatorFeeBps) / BPS;
  const reserveFee = (feesTotal * p.reserveFeeBps) / BPS;
  const burn = (feesTotal * p.burnFeeBps) / BPS;
  // Assign integer-division dust to validators; no fee unit disappears.
  const validatorFeeFinal = validatorFee + feesTotal - validatorFee - reserveFee - burn;

  const validatorContribution = (grossReward * p.validatorRewardContributionBps) / BPS;
  const reserveBeforeSubsidy = priorReserve + reserveFee + validatorContribution;
  const spendableReserve = reserveBeforeSubsidy > p.reserveFloor
    ? reserveBeforeSubsidy - p.reserveFloor
    : 0n;
  const subsidy = requestedSubsidy < spendableReserve ? requestedSubsidy : spendableReserve;
  const reserveAfter = reserveBeforeSubsidy - subsidy;
  const validatorRewardNet = grossReward - validatorContribution + subsidy;

  return Object.freeze({
    feesTotalUnits: feesTotal.toString(),
    validatorFeeUnits: validatorFeeFinal.toString(),
    reserveFeeUnits: reserveFee.toString(),
    burnedUnits: burn.toString(),
    grossValidatorRewardUnits: grossReward.toString(),
    validatorReserveContributionUnits: validatorContribution.toString(),
    validatorSubsidyUnits: subsidy.toString(),
    validatorTotalIncomeUnits: (validatorFeeFinal + validatorRewardNet).toString(),
    reserveBeforeSubsidyUnits: reserveBeforeSubsidy.toString(),
    reserveAfterUnits: reserveAfter.toString(),
    reserveFloorUnits: p.reserveFloor.toString(),
    unfundedSubsidyUnits: (requestedSubsidy - subsidy).toString(),
    // Auditable conservation identities for callers and tests.
    feeAccountingBalanced: validatorFeeFinal + reserveFee + burn === feesTotal,
    rewardAccountingBalanced: validatorRewardNet + validatorContribution === grossReward + subsidy,
    reserveFloorPreserved: reserveAfter >= p.reserveFloor,
  });
}


/**
 * Replay a bounded sequence of already-finalized accounting periods.
 *
 * This is a scenario-analysis helper only: it does not infer transaction volume,
 * create reward budgets, issue tokens, or authorize subsidies. Each period must
 * provide actual aggregate fees and an already-authorized gross reward budget.
 * Reserve state is carried forward deterministically from one period to the next.
 */
export function simulateFeeSustainability({ initialReserveUnits, policy, periods }) {
  if (!Array.isArray(periods) || periods.length > 10_000) {
    fail("FEE_SUSTAINABILITY_PERIODS_INVALID");
  }
  const initialReserve = amount(initialReserveUnits, "initialReserveUnits");
  let reserve = initialReserve;
  const totals = {
    fees: 0n,
    validatorFees: 0n,
    reserveFees: 0n,
    burned: 0n,
    grossRewards: 0n,
    rewardContributions: 0n,
    subsidies: 0n,
    unfundedSubsidies: 0n,
    validatorIncome: 0n,
    netRewards: 0n,
  };
  let periodsBelowReserveFloor = 0;

  for (let index = 0; index < periods.length; index += 1) {
    if (!Object.hasOwn(periods, index)) fail("FEE_SUSTAINABILITY_PERIODS_INVALID");
    const period = periods[index];
    const expectedKeys = [
      "feesTotalUnits",
      "grossValidatorRewardUnits",
      "requestedSubsidyUnits",
    ];
    if (!period || typeof period !== "object" || Array.isArray(period) ||
        Object.keys(period).sort().join("|") !== expectedKeys.slice().sort().join("|")) {
      fail("FEE_SUSTAINABILITY_PERIOD_SCHEMA_INVALID:" + index);
    }
    const settled = settleFeeSustainabilityPeriod({
      ...period,
      priorReserveUnits: reserve.toString(),
      policy,
    });
    reserve = BigInt(settled.reserveAfterUnits);
    totals.fees += BigInt(settled.feesTotalUnits);
    totals.validatorFees += BigInt(settled.validatorFeeUnits);
    totals.reserveFees += BigInt(settled.reserveFeeUnits);
    totals.burned += BigInt(settled.burnedUnits);
    totals.grossRewards += BigInt(settled.grossValidatorRewardUnits);
    totals.rewardContributions += BigInt(settled.validatorReserveContributionUnits);
    totals.subsidies += BigInt(settled.validatorSubsidyUnits);
    totals.unfundedSubsidies += BigInt(settled.unfundedSubsidyUnits);
    totals.validatorIncome += BigInt(settled.validatorTotalIncomeUnits);
    totals.netRewards += BigInt(settled.validatorTotalIncomeUnits) -
      BigInt(settled.validatorFeeUnits);
    if (!settled.reserveFloorPreserved) periodsBelowReserveFloor += 1;
  }

  const finalPolicy = validatePolicy(policy);
  return Object.freeze({
    periodCount: periods.length,
    initialReserveUnits: initialReserve.toString(),
    finalReserveUnits: reserve.toString(),
    totalFeesUnits: totals.fees.toString(),
    totalValidatorFeeUnits: totals.validatorFees.toString(),
    totalReserveFeeUnits: totals.reserveFees.toString(),
    totalBurnedUnits: totals.burned.toString(),
    totalGrossValidatorRewardUnits: totals.grossRewards.toString(),
    totalValidatorReserveContributionUnits: totals.rewardContributions.toString(),
    totalValidatorSubsidyUnits: totals.subsidies.toString(),
    totalUnfundedSubsidyUnits: totals.unfundedSubsidies.toString(),
    totalValidatorIncomeUnits: totals.validatorIncome.toString(),
    periodsBelowReserveFloor,
    feeAccountingBalanced: totals.validatorFees + totals.reserveFees + totals.burned === totals.fees,
    rewardAccountingBalanced: totals.netRewards + totals.rewardContributions ===
      totals.grossRewards + totals.subsidies,
    finalReserveFloorPreserved: reserve >= finalPolicy.reserveFloor,
  });
}
