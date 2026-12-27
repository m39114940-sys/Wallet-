// Dynamic EVM fee market helpers (EIP-1559 style), integer-only.
//
// The arithmetic lives in econ/fee-policy.js (single source of truth). This
// file keeps the chain module names and the same number/bigint return types.

export { MIN_BASE_FEE } from "../econ/fee-policy.js";

import {
  evmNextBaseFee,
  evmEffectiveGasPrice,
  evmFeeSplit,
} from "../econ/fee-policy.js";

export function nextBaseFee(input) {
  return evmNextBaseFee(input);
}

export function effectiveGasPrice(input) {
  return evmEffectiveGasPrice(input);
}

export function splitFee(input) {
  return evmFeeSplit(input);
}

// B48: re-export unified fee helpers so all paths share one implementation.
export { computeExecutionFee, computeSendFee, estimateTotal, splitFeeShares } from "../node/fee-model-unified.js";
