// Dynamic EVM fee market helpers (EIP-1559 style), integer-only.
//
// These helpers are pure: they take BigInt or safe integers and return the same kind.
// MIN_BASE_FEE is deliberately small but non-zero, so a base fee can never reach zero.

export const MIN_BASE_FEE = 1n;

function isBigIntValue(value) {
  return typeof value === "bigint";
}

function wantsBigInt(...values) {
  return values.some(isBigIntValue);
}

function toBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("fee inputs must be safe integers");
    return BigInt(value);
  }
  if (typeof value === "string") return BigInt(value);
  throw new TypeError("fee inputs must be integers");
}

function fromBigInt(value, asBigInt) {
  return asBigInt ? value : Number(value);
}

export function nextBaseFee({ parentBaseFee, parentGasUsed, gasLimit }) {
  const asBigInt = wantsBigInt(parentBaseFee, parentGasUsed, gasLimit);
  const base = toBigInt(parentBaseFee);
  const used = toBigInt(parentGasUsed);
  const limit = toBigInt(gasLimit);
  if (base < 0n || used < 0n || limit <= 0n) {
    throw new RangeError("parentBaseFee and parentGasUsed must be non-negative and gasLimit positive");
  }
  const target = limit / 2n;
  let next;
  if (target === 0n || used === target) {
    next = base;
  } else if (used > target) {
    // Increase by up to 12.5%, proportional to how far usage exceeds the target.
    const delta = (base * (used - target)) / (target * 8n);
    next = base + delta;
  } else {
    // Decrease by the same proportion, but never below MIN_BASE_FEE.
    const delta = (base * (target - used)) / (target * 8n);
    next = base - delta;
  }
  if (next < MIN_BASE_FEE) next = MIN_BASE_FEE;
  return fromBigInt(next, asBigInt);
}

export function effectiveGasPrice({ baseFee, maxFeePerGas, maxPriorityFeePerGas }) {
  const asBigInt = wantsBigInt(baseFee, maxFeePerGas, maxPriorityFeePerGas);
  const base = toBigInt(baseFee);
  const maxFee = toBigInt(maxFeePerGas);
  const priority = toBigInt(maxPriorityFeePerGas);
  if (maxFee < base) {
    throw new RangeError("maxFeePerGas must be at least baseFee");
  }
  if (priority < 0n) {
    throw new RangeError("maxPriorityFeePerGas must be non-negative");
  }
  const candidate = base + priority;
  const effective = candidate < maxFee ? candidate : maxFee;
  return fromBigInt(effective, asBigInt);
}

export function splitFee({ effectiveGasPrice, baseFee, gasUsed }) {
  const asBigInt = wantsBigInt(effectiveGasPrice, baseFee, gasUsed);
  const effective = toBigInt(effectiveGasPrice);
  const base = toBigInt(baseFee);
  const used = toBigInt(gasUsed);
  if (effective < base) {
    throw new RangeError("effectiveGasPrice must be at least baseFee");
  }
  if (used < 0n) {
    throw new RangeError("gasUsed must be non-negative");
  }
  const burned = base * used;
  const tip = (effective - base) * used;
  if (asBigInt) return { burned, tip };
  return { burned: Number(burned), tip: Number(tip) };
}