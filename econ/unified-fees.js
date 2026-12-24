// Canonical, deterministic fee calculation shared by SNN and future EVM adapters.
// All monetary values are expressed in micro-SNN. Resource units and basis points are integers.
// This module is deliberately not wired into consensus until signed priority fields, fee denomination
// adapters, and the activation/migration rules are approved.
export const FEE_BPS_DENOMINATOR = 10_000n;
export const MAX_CONGESTION_BPS = 10_000n;

function requireNonNegativeBigInt(name, value) {
  if (typeof value !== "bigint" || value < 0n) {
    throw new TypeError(`${name} must be a non-negative bigint`);
  }
}

function ceilDiv(numerator, denominator) {
  return (numerator + denominator - 1n) / denominator;
}

// Deterministically maps previous-block usage to a bounded congestion input.
// 0 means no congestion surcharge; 10,000 means the maximum 2x resource price.
export function congestionBpsFromUsage({ gasUsed, gasTarget }) {
  requireNonNegativeBigInt("gasUsed", gasUsed);
  if (typeof gasTarget !== "bigint" || gasTarget <= 0n) {
    throw new TypeError("gasTarget must be a positive bigint");
  }
  const raw = (gasUsed * FEE_BPS_DENOMINATOR) / gasTarget;
  return raw > MAX_CONGESTION_BPS ? MAX_CONGESTION_BPS : raw;
}

// One fee equation for resource execution:
//   resourceFee = ceil(units * basePrice * (1 + congestionBps / 10,000))
//   priorityFee = units * priorityPrice
//   totalFee = clamp(resourceFee + priorityFee, minFee, maxFee)
// Inputs and outputs are micro-SNN. The caller must supply a signed/committed priority price;
// never infer it from a proposer or validator.
export function calculateUnifiedFee({
  resourceUnits,
  basePricePerUnitMicro,
  congestionBps,
  priorityPricePerUnitMicro = 0n,
  minFeeMicro = 0n,
  maxFeeMicro,
}) {
  requireNonNegativeBigInt("resourceUnits", resourceUnits);
  requireNonNegativeBigInt("basePricePerUnitMicro", basePricePerUnitMicro);
  requireNonNegativeBigInt("priorityPricePerUnitMicro", priorityPricePerUnitMicro);
  requireNonNegativeBigInt("minFeeMicro", minFeeMicro);
  requireNonNegativeBigInt("maxFeeMicro", maxFeeMicro);
  requireNonNegativeBigInt("congestionBps", congestionBps);
  if (congestionBps > MAX_CONGESTION_BPS) {
    throw new RangeError("congestionBps must be between 0 and 10000");
  }
  if (maxFeeMicro < minFeeMicro) {
    throw new RangeError("maxFeeMicro must be greater than or equal to minFeeMicro");
  }

  const multiplierBps = FEE_BPS_DENOMINATOR + congestionBps;
  const resourceFee = ceilDiv(
    resourceUnits * basePricePerUnitMicro * multiplierBps,
    FEE_BPS_DENOMINATOR,
  );
  const priorityFee = resourceUnits * priorityPricePerUnitMicro;
  const uncappedFee = resourceFee + priorityFee;
  const boundedFee = uncappedFee < minFeeMicro ? minFeeMicro : uncappedFee;
  const totalFee = boundedFee > maxFeeMicro ? maxFeeMicro : boundedFee;

  return Object.freeze({
    resourceFee,
    priorityFee,
    uncappedFee,
    totalFee,
    capped: totalFee !== uncappedFee,
    multiplierBps,
  });
}
