// Fee rules for SmartNode Network Tokenomics v1.1.
//
// The arithmetic lives in econ/fee-policy.js (single source of truth). This
// file keeps the v1.1 module names for existing callers and tests, and
// re-exports the same functions. No calculation is duplicated here.

export {
  MICRO_SNN_PER_SNN,
  BPS_DENOMINATOR,
  DEFAULT_FEES_V11,
  FEE_MODEL_APPROVED,
  DYNAMIC_FEE_CONDITIONS,
  FeesV11Error,
  FeePolicyError,
  validateParams,
  sendFeeFor,
  dynamicSendFee,
  executionFeeFor,
  splitByBps,
  splitBaseFee,
  splitApprovedFee,
} from "./fee-policy.js";
