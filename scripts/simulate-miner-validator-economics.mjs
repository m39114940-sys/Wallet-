// Illustrative, dependency-free economic scenarios. Never imported by consensus code.
export const BPS = 10_000n;
export const MICRO_SNN_PER_SNN = 1_000_000n;

export function splitBps(amount, weights) {
  if (typeof amount !== "bigint" || amount < 0n) throw new TypeError("amount must be a non-negative BigInt");
  if (!Array.isArray(weights) || weights.length === 0 || weights.some(x => typeof x !== "bigint" || x < 0n)) {
    throw new TypeError("weights must be a non-empty array of non-negative BigInts");
  }
  if (weights.reduce((a, b) => a + b, 0n) !== BPS) throw new RangeError("weights must sum to 10000 bps");
  const parts = weights.map(weight => amount * weight / BPS);
  const remainder = amount - parts.reduce((a, b) => a + b, 0n);
  parts[parts.length - 1] += remainder; // deterministic remainder recipient
  return parts;
}

export function simulateScenario({
  monthlyTransactions,
  feeMicroSnn,
  minerFeeBps,
  validatorFeeBps,
  monthlyIssuanceBudget,
  minerReserveBps,
  eligibleValidatorFractionBps = 10_000n,
  periods = 12,
  supplyHeadroom = null,
}) {
  const nonNegative = [monthlyTransactions, feeMicroSnn, minerFeeBps, validatorFeeBps, monthlyIssuanceBudget, minerReserveBps, eligibleValidatorFractionBps];
  if (nonNegative.some(x => typeof x !== "bigint" || x < 0n)) throw new TypeError("scenario inputs must be non-negative BigInts");
  if (!Number.isSafeInteger(periods) || periods < 1) throw new RangeError("periods must be a positive safe integer");
  if (minerFeeBps + validatorFeeBps !== 8_500n) throw new RangeError("miner + validator fee shares must equal 8500 bps");
  if (minerReserveBps > BPS || eligibleValidatorFractionBps > BPS) throw new RangeError("fraction exceeds 10000 bps");
  if (supplyHeadroom !== null && (typeof supplyHeadroom !== "bigint" || supplyHeadroom < 0n)) throw new TypeError("invalid supply headroom");

  const feeTotal = monthlyTransactions * feeMicroSnn * BigInt(periods);
  const [minerFees, validatorFees, treasuryFees, burnedFees] = splitBps(feeTotal, [
    minerFeeBps, validatorFeeBps, 1_000n, 500n,
  ]);
  const scheduledIssuance = monthlyIssuanceBudget * BigInt(periods);
  const [scheduledMinerIssuance, scheduledValidatorIssuance] = splitBps(scheduledIssuance, [
    minerReserveBps, BPS - minerReserveBps,
  ]);
  const validatorIssuancePaid = scheduledValidatorIssuance * eligibleValidatorFractionBps / BPS;
  const validatorIssuanceDeferred = scheduledValidatorIssuance - validatorIssuancePaid;
  const requestedIssuance = scheduledMinerIssuance + validatorIssuancePaid;
  const actualIssuance = supplyHeadroom === null || requestedIssuance <= supplyHeadroom
    ? requestedIssuance : supplyHeadroom;
  // If headroom is exhausted, cap both reward classes proportionally; remainder goes to validators.
  const minerIssuancePaid = requestedIssuance === 0n
    ? 0n : actualIssuance * scheduledMinerIssuance / requestedIssuance;
  const validatorIssuanceCapped = actualIssuance - minerIssuancePaid;
  const issuanceDeferredByCap = requestedIssuance - actualIssuance;

  return {
    periods,
    fees: { total: feeTotal, miner: minerFees, validator: validatorFees, treasury: treasuryFees, burned: burnedFees },
    issuance: {
      scheduled: scheduledIssuance,
      minerScheduled: scheduledMinerIssuance,
      validatorScheduled: scheduledValidatorIssuance,
      minerPaid: minerIssuancePaid,
      validatorPaid: validatorIssuanceCapped,
      validatorDeferredForNoEligibleSigners: validatorIssuanceDeferred,
      deferredBySupplyCap: issuanceDeferredByCap,
      totalPaid: actualIssuance,
    },
    conservation: {
      feePartsEqualTotal: minerFees + validatorFees + treasuryFees + burnedFees === feeTotal,
      issuancePaidWithinSchedule: actualIssuance <= scheduledIssuance,
      issuancePaidWithinHeadroom: supplyHeadroom === null || actualIssuance <= supplyHeadroom,
    },
  };
}

export function buildIllustrativeMatrix() {
  const activity = [
    { name: "low", monthlyTransactions: 100_000n, feeMicroSnn: 100n },
    { name: "medium", monthlyTransactions: 1_000_000n, feeMicroSnn: 200n },
    { name: "high", monthlyTransactions: 10_000_000n, feeMicroSnn: 1_000n },
  ];
  const feeSplits = [
    { name: "all-validator", miner: 0n, validator: 8_500n },
    { name: "miner-25pct-of-85", miner: 2_125n, validator: 6_375n },
    { name: "equal-within-85", miner: 4_250n, validator: 4_250n },
    { name: "miner-75pct-of-85", miner: 6_375n, validator: 2_125n },
    { name: "all-miner", miner: 8_500n, validator: 0n },
  ];
  const reserveSplits = [2_500n, 4_000n, 5_000n, 6_000n, 7_500n];
  const validatorParticipation = [0n, 5_000n, 10_000n];
  const rows = [];
  for (const a of activity) for (const f of feeSplits) for (const reserve of reserveSplits) {
    for (const participation of validatorParticipation) {
      rows.push({
        activity: a.name, feeSplit: f.name, minerReserveBps: reserve,
        validatorParticipationBps: participation,
        ...simulateScenario({
          monthlyTransactions: a.monthlyTransactions, feeMicroSnn: a.feeMicroSnn,
          minerFeeBps: f.miner, validatorFeeBps: f.validator,
          monthlyIssuanceBudget: 1_000_000_000n, minerReserveBps: reserve,
          eligibleValidatorFractionBps: participation, periods: 12,
        }),
      });
    }
  }
  return rows;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const rows = buildIllustrativeMatrix();
  const toString = value => typeof value === "bigint" ? value.toString() : value;
  console.log(JSON.stringify(rows, (_, value) => toString(value), 2));
}
