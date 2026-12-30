// Unified fee policy for SmartNode Network.
//
// This module is the single source of truth for fee arithmetic. Every fee path
// delegates here: wallet send fee, resource/execution fee, EVM gas debit,
// EVM base fee market, ledger fee split, and reward accounting helpers.
//
// Amounts are in micro-SNN (BigInt). No floating point.
//
// Approved numbers (Tokenomics v1.1) are unchanged:
//   Send fee: 1,000 micro-SNN, dynamic within [1,000, 10,000] micro-SNN.
//   Execution fee: 1 micro-SNN per 100 resource units (rounded up).
//   Fee split: 90% validators, 5% treasury, 5% burn.
//
// Dynamic send fee has exactly three approved conditions and no others:
//   1. bounds: the fee stays within [sendFeeMicro, maxSendFeeMicro].
//   2. utilisation-only: only the parent block's utilisation (0..10000 bps)
//      changes the fee. Sender, amount, gas limit, priority, time and every
//      other input are not dynamic-fee conditions.
//   3. no-retroactive: a transaction pays the fee quoted for its admission or
//      block. The fee is never recalculated for an accepted transaction.

import { miningRewardAt } from "./mining-emission.js";

export const MICRO_SNN_PER_SNN = 1_000_000n;
export const BPS_DENOMINATOR = 10_000n;
export const MIN_BASE_FEE = 1n;

export class FeesV11Error extends Error {
  constructor(code, message) { super(message); this.name = "FeesV11Error"; this.code = code; }
}
export const FeePolicyError = FeesV11Error;
const fail = (code, message) => { throw new FeesV11Error(code, message); };

export const DEFAULT_FEES_V11 = Object.freeze({
  sendFeeMicro: 1_000n,          // 0.001 SNN
  maxSendFeeMicro: 10_000n,      // 0.01 SNN
  executionPricePer100UnitsMicro: 1n, // 1 micro-SNN per 100 resource units
  validatorsBps: 9_000n,
  treasuryBps: 500n,
  burnBps: 500n,
});

export const FEE_MODEL_APPROVED = DEFAULT_FEES_V11;

// Exactly the three approved conditions for a dynamic fee. Nothing else may
// change the send fee.
export const DYNAMIC_FEE_CONDITIONS = Object.freeze([
  "bounds",
  "utilisation-only",
  "no-retroactive",
]);

function isBigIntNonNeg(v) { return typeof v === "bigint" && v >= 0n; }

export function validateParams(params) {
  const p = params ?? DEFAULT_FEES_V11;
  if (typeof p !== "object") fail("FEES_V11_PARAMS_INVALID", "params must be an object");
  if (!isBigIntNonNeg(p.sendFeeMicro)) fail("FEES_V11_PARAMS_INVALID", "sendFeeMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.maxSendFeeMicro)) fail("FEES_V11_PARAMS_INVALID", "maxSendFeeMicro must be non-negative bigint");
  if (p.sendFeeMicro > p.maxSendFeeMicro) fail("FEES_V11_PARAMS_INVALID", "sendFeeMicro must not exceed maxSendFeeMicro");
  if (!isBigIntNonNeg(p.executionPricePer100UnitsMicro)) fail("FEES_V11_PARAMS_INVALID", "executionPricePer100UnitsMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.validatorsBps) || !isBigIntNonNeg(p.treasuryBps) || !isBigIntNonNeg(p.burnBps)) {
    fail("FEES_V11_PARAMS_INVALID", "bps values must be non-negative bigint");
  }
  if (p.validatorsBps + p.treasuryBps + p.burnBps !== BPS_DENOMINATOR) {
    fail("FEES_V11_PARAMS_INVALID", "fee split bps must sum to 10000");
  }
  return p;
}

// Dynamic send fee within bounds, based on utilisation (0..10000 bps).
// Linearly interpolates between sendFeeMicro and maxSendFeeMicro.
// Condition 1 (bounds) and condition 2 (utilisation-only) are enforced here.
export function sendFeeFor(utilisationBps, params = DEFAULT_FEES_V11) {
  const p = validateParams(params);
  if (typeof utilisationBps !== "bigint" && !Number.isSafeInteger(utilisationBps)) {
    fail("FEES_V11_UTILISATION_INVALID", "utilisation must be safe integer or bigint");
  }
  const u = typeof utilisationBps === "bigint" ? utilisationBps : BigInt(utilisationBps);
  if (u < 0n || u > BPS_DENOMINATOR) fail("FEES_V11_UTILISATION_INVALID", "utilisation must be between 0 and 10000 bps");
  if (p.sendFeeMicro === p.maxSendFeeMicro) return p.sendFeeMicro;
  const range = p.maxSendFeeMicro - p.sendFeeMicro;
  return p.sendFeeMicro + (range * u) / BPS_DENOMINATOR;
}

// Strict dynamic fee entry point. It accepts only utilisation and params.
// Any other field (sender, amount, gas limit, priority, time, and so on) is
// refused with FEE_POLICY_EXTRA_CONDITION, so no extra dynamic condition can
// enter the model.
export function dynamicSendFee(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("FEE_POLICY_INPUT_INVALID", "dynamic fee input must be an object");
  }
  for (const key of Object.keys(input)) {
    if (key !== "utilisationBps" && key !== "params") {
      fail("FEE_POLICY_EXTRA_CONDITION", `dynamic send fee accepts only utilisation and params; unexpected field: ${key}`);
    }
  }
  const utilisationBps = input.utilisationBps ?? 0n;
  const params = input.params ?? DEFAULT_FEES_V11;
  const sendFee = sendFeeFor(utilisationBps, params);
  const p = validateParams(params);
  // Condition 1: bounds are always respected.
  if (sendFee < p.sendFeeMicro || sendFee > p.maxSendFeeMicro) {
    fail("FEE_POLICY_OUT_OF_BOUNDS", "dynamic send fee left the approved bounds");
  }
  return Object.freeze({
    sendFee,
    utilisationBps: typeof utilisationBps === "bigint" ? utilisationBps : BigInt(utilisationBps),
    maxSendFee: p.maxSendFeeMicro,
    minSendFee: p.sendFeeMicro,
    conditions: DYNAMIC_FEE_CONDITIONS,
  });
}

// Execution fee for resource units (gas). 1 micro-SNN per 100 units, rounded up.
export function executionFeeFor(resourceUnits, params = DEFAULT_FEES_V11) {
  const p = validateParams(params);
  if (typeof resourceUnits !== "bigint" && !Number.isSafeInteger(resourceUnits)) {
    fail("FEES_V11_RESOURCES_INVALID", "resourceUnits must be safe integer or bigint");
  }
  const r = typeof resourceUnits === "bigint" ? resourceUnits : BigInt(resourceUnits);
  if (r < 0n) fail("FEES_V11_RESOURCES_INVALID", "resourceUnits must be non-negative");
  if (r === 0n) return 0n;
  // ceil(r / 100) * pricePer100Units
  const hundreds = (r + 99n) / 100n;
  return hundreds * p.executionPricePer100UnitsMicro;
}

// EVM gas cost: gas units times price per gas unit. Used by the EVM transfer
// debit, the EVM call engine and max-fee checks.
export function evmGasFee(gasUnits, gasPrice) {
  const isInt = (v) => typeof v === "bigint" || Number.isSafeInteger(v);
  if (!isInt(gasUnits) || !isInt(gasPrice)) {
    fail("FEES_V11_RESOURCES_INVALID", "gas units and gas price must be integers");
  }
  const g = typeof gasUnits === "bigint" ? gasUnits : BigInt(gasUnits);
  const p = typeof gasPrice === "bigint" ? gasPrice : BigInt(gasPrice);
  if (g < 0n || p < 0n) fail("FEES_V11_RESOURCES_INVALID", "gas units and gas price must be non-negative");
  return g * p;
}

// Generic exact split by basis points. Every bucket except `remainderKey` is
// floored; the remainder goes to `remainderKey`, so the parts always sum to fee.
export function splitByBps(fee, bps, remainderKey) {
  if (typeof fee !== "bigint" && !Number.isSafeInteger(fee)) {
    fail("FEES_V11_FEE_INVALID", "fee must be safe integer or bigint");
  }
  const f = typeof fee === "bigint" ? fee : BigInt(fee);
  if (f < 0n) fail("FEES_V11_FEE_INVALID", "fee must be non-negative");
  if (bps === null || typeof bps !== "object") fail("FEES_V11_PARAMS_INVALID", "fee split bps must be an object");
  const keys = Object.keys(bps);
  if (keys.length === 0) fail("FEES_V11_PARAMS_INVALID", "fee split bps must not be empty");
  if (!keys.includes(remainderKey)) fail("FEES_V11_PARAMS_INVALID", "remainder bucket is missing");
  let total = 0n;
  for (const key of keys) {
    if (!isBigIntNonNeg(bps[key]) || bps[key] > BPS_DENOMINATOR) {
      fail("FEES_V11_PARAMS_INVALID", "split bps must be non-negative bigint within 0..10000");
    }
    total += bps[key];
  }
  if (total !== BPS_DENOMINATOR) fail("FEES_V11_PARAMS_INVALID", "fee split bps must sum to 10000");
  const out = {};
  let allocated = 0n;
  for (const key of keys) {
    if (key === remainderKey) continue;
    const amount = (f * bps[key]) / BPS_DENOMINATOR;
    out[key] = amount;
    allocated += amount;
  }
  out[remainderKey] = f - allocated;
  return out;
}

// Split a base fee exactly into validators/treasury/burn (90/5/5 by default).
export function splitBaseFee(fee, opts = {}) {
  const validatorsBps = opts.validatorsBps ?? DEFAULT_FEES_V11.validatorsBps;
  const treasuryBps = opts.treasuryBps ?? DEFAULT_FEES_V11.treasuryBps;
  const burnBps = opts.burnBps ?? DEFAULT_FEES_V11.burnBps;
  return splitByBps(fee, { validators: validatorsBps, treasury: treasuryBps, burn: burnBps }, "validators");
}

// Renamed buckets of the same arithmetic (validators, treasury, burn).
export function splitApprovedFee(fee, opts = {}) {
  const validatorsBps = opts.validatorsBps ?? DEFAULT_FEES_V11.validatorsBps;
  const treasuryBps = opts.treasuryBps ?? DEFAULT_FEES_V11.treasuryBps;
  const burnBps = opts.burnBps ?? DEFAULT_FEES_V11.burnBps;
  const split = splitByBps(fee, { validators: validatorsBps, treasury: treasuryBps, burn: burnBps }, "validators");
  return split;
}

// Legacy fee tiers and split (still used by chains whose Genesis names feeTiers).
// The split arithmetic is the same single splitByBps implementation.
export function splitLegacyFee(fee, feeSplitBps) {
  return splitByBps(fee, {
    validators: feeSplitBps.validators,
    securityTreasury: feeSplitBps.securityTreasury,
    burn: feeSplitBps.burn,
  }, "validators");
}

// ---- EVM base fee market (EIP-1559 style), integer-only ----
// Kept here so all fee arithmetic lives in one module. chain/fees.js
// re-exports these functions and keeps the same number/bigint return types.

function isBigIntValue(value) { return typeof value === "bigint"; }
function wantsBigInt(...values) { return values.some(isBigIntValue); }
function toBigIntFee(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new TypeError("fee inputs must be safe integers");
    return BigInt(value);
  }
  if (typeof value === "string") return BigInt(value);
  throw new TypeError("fee inputs must be integers");
}
function fromBigIntFee(value, asBigInt) { return asBigInt ? value : Number(value); }

export function evmNextBaseFee({ parentBaseFee, parentGasUsed, gasLimit }) {
  const asBigInt = wantsBigInt(parentBaseFee, parentGasUsed, gasLimit);
  const base = toBigIntFee(parentBaseFee);
  const used = toBigIntFee(parentGasUsed);
  const limit = toBigIntFee(gasLimit);
  if (base < 0n || used < 0n || limit <= 0n) {
    throw new RangeError("parentBaseFee and parentGasUsed must be non-negative and gasLimit positive");
  }
  const target = limit / 2n;
  let next;
  if (target === 0n || used === target) {
    next = base;
  } else if (used > target) {
    const delta = (base * (used - target)) / (target * 8n);
    next = base + delta;
  } else {
    const delta = (base * (target - used)) / (target * 8n);
    next = base - delta;
  }
  if (next < MIN_BASE_FEE) next = MIN_BASE_FEE;
  return fromBigIntFee(next, asBigInt);
}

export function evmEffectiveGasPrice({ baseFee, maxFeePerGas, maxPriorityFeePerGas }) {
  const asBigInt = wantsBigInt(baseFee, maxFeePerGas, maxPriorityFeePerGas);
  const base = toBigIntFee(baseFee);
  const maxFee = toBigIntFee(maxFeePerGas);
  const priority = toBigIntFee(maxPriorityFeePerGas);
  if (maxFee < base) throw new RangeError("maxFeePerGas must be at least baseFee");
  if (priority < 0n) throw new RangeError("maxPriorityFeePerGas must be non-negative");
  const candidate = base + priority;
  const effective = candidate < maxFee ? candidate : maxFee;
  return fromBigIntFee(effective, asBigInt);
}

export function evmFeeSplit({ effectiveGasPrice, baseFee, gasUsed }) {
  const asBigInt = wantsBigInt(effectiveGasPrice, baseFee, gasUsed);
  const effective = toBigIntFee(effectiveGasPrice);
  const base = toBigIntFee(baseFee);
  const used = toBigIntFee(gasUsed);
  if (effective < base) throw new RangeError("effectiveGasPrice must be at least baseFee");
  if (used < 0n) throw new RangeError("gasUsed must be non-negative");
  const burned = base * used;
  const tip = (effective - base) * used;
  if (asBigInt) return { burned, tip };
  return { burned: Number(burned), tip: Number(tip) };
}

// ---- Deterministic transaction order (no fee-based cherry-picking) ----
// Order is fixed by (sender, nonce, tx id). Fees, arrival time and producer
// preference are not part of the key, so a producer cannot skip a lower-fee
// transaction and include a later higher-fee one.
export function compareMempoolOrder(left, right) {
  if (left.from !== right.from) return left.from < right.from ? -1 : 1;
  if (left.nonce !== right.nonce) return left.nonce < right.nonce ? -1 : 1;
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;
  return 0;
}

export function orderMempoolTxs(items, { txOf = (item) => item, idOf = () => "" } = {}) {
  if (!Array.isArray(items)) fail("FEE_POLICY_INPUT_INVALID", "items must be an array");
  const decorated = items.map((item, index) => {
    const tx = txOf(item);
    const from = String(tx?.from ?? "");
    let nonce = 0n;
    try { nonce = BigInt(tx?.nonce ?? 0); } catch { nonce = 0n; }
    return { item, from, nonce, id: String(idOf(item) ?? ""), index };
  });
  decorated.sort((a, b) => compareMempoolOrder(a, b) || a.index - b.index);
  return decorated.map((entry) => entry.item);
}

// ---- Deterministic transaction fee (B94) ----
// Single source of truth: fee from size + priority + load-adjusted minimum fee.
// BigInt only. Same input always yields the same output, regardless of order.
export function toFeeBigIntLocal(value, name = "fee") {
  if (value === null || value === undefined) throw new FeesV11Error("FEE_MAX_FEE_INVALID", `${name} is required`);
  if (typeof value === "bigint") {
    if (value < 0n) throw new FeesV11Error("FEE_MAX_FEE_INVALID", `${name} must be non-negative`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) throw new FeesV11Error("FEE_MAX_FEE_INVALID", `${name} must be a finite non-negative safe integer`);
    return BigInt(value);
  }
  if (typeof value === "string") {
    let parsed;
    try { parsed = BigInt(value.trim()); } catch { throw new FeesV11Error("FEE_MAX_FEE_INVALID", `${name} must be an integer`); }
    if (parsed < 0n) throw new FeesV11Error("FEE_MAX_FEE_INVALID", `${name} must be non-negative`);
    return parsed;
  }
  throw new FeesV11Error("FEE_MAX_FEE_INVALID", `${name} must be a number, bigint or integer string`);
}

export function loadAdjustedMinFee(loadBps = 0, params = DEFAULT_FEES_V11) {
  // Adjusts only the minimum send fee based on block/mempool utilisation.
  return sendFeeFor(loadBps, params);
}
export const minFeeForLoad = loadAdjustedMinFee;
export const dynamicMinFee = loadAdjustedMinFee;
export const feeFloorForLoad = loadAdjustedMinFee;
export const adjustedMinFee = loadAdjustedMinFee;

export function validateMaxFee(maxFee, sendFee) {
  const m = toFeeBigIntLocal(maxFee, "maxFee");
  const s = typeof sendFee === "bigint" ? sendFee : toFeeBigIntLocal(sendFee, "sendFee");
  if (m < s) throw new FeesV11Error("FEE_MAX_FEE_INVALID", "maxFee must be at least the send fee");
  return m;
}
export const assertMaxFee = validateMaxFee;
export const checkMaxFee = validateMaxFee;

export function computeTransactionFee(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    fail("FEE_POLICY_INPUT_INVALID", "fee input must be an object");
  }
  const params = input.params ?? input.feeParams ?? DEFAULT_FEES_V11;
  const p = validateParams(params);
  const loadBps = input.utilisationBps ?? input.utilizationBps ?? input.loadBps ?? input.blockUtilisationBps ?? 0;
  const sendFee = loadAdjustedMinFee(loadBps, p);
  const size = input.size ?? input.sizeBytes ?? input.resourceUnits ?? input.gasUnits ?? input.bytes ?? 0;
  const execFee = executionFeeFor(size, p);
  const priorityRaw = input.priority ?? input.priorityFee ?? input.maxPriorityFeePerGas ?? input.tip ?? 0;
  const priorityFee = typeof priorityRaw === "bigint" ? priorityRaw : toFeeBigIntLocal(priorityRaw, "priority");
  if (priorityFee < 0n) fail("FEES_V11_RESOURCES_INVALID", "priority must be non-negative");
  const total = sendFee + execFee + priorityFee;
  if (input.maxFee !== undefined) {
    validateMaxFee(input.maxFee, sendFee);
  }
  return total;
}
export const calculateTransactionFee = computeTransactionFee;
export const calculateFee = computeTransactionFee;
export const transactionFee = computeTransactionFee;
export const computeFee = computeTransactionFee;
export const feeForTransaction = computeTransactionFee;
export const unifiedTransactionFee = computeTransactionFee;

export function computeTransactionFeeBreakdown(input = {}) {
  const params = input.params ?? input.feeParams ?? DEFAULT_FEES_V11;
  const p = validateParams(params);
  const loadBps = input.utilisationBps ?? input.utilizationBps ?? input.loadBps ?? input.blockUtilisationBps ?? 0;
  const sendFee = loadAdjustedMinFee(loadBps, p);
  const size = input.size ?? input.sizeBytes ?? input.resourceUnits ?? input.gasUnits ?? input.bytes ?? 0;
  const execFee = executionFeeFor(size, p);
  const priorityRaw = input.priority ?? input.priorityFee ?? input.maxPriorityFeePerGas ?? input.tip ?? 0;
  const priorityFee = typeof priorityRaw === "bigint" ? priorityRaw : toFeeBigIntLocal(priorityRaw, "priority");
  const total = sendFee + execFee + priorityFee;
  const split = splitBaseFee(total, { validatorsBps: p.validatorsBps, treasuryBps: p.treasuryBps, burnBps: p.burnBps });
  return Object.freeze({
    sendFee,
    executionFee: execFee,
    priorityFee,
    total,
    minFee: p.sendFeeMicro,
    maxFee: p.maxSendFeeMicro,
    loadAdjustedMinFee: sendFee,
    validators: split.validators,
    treasury: split.treasury,
    burn: split.burn,
  });
}
export const feeBreakdown = computeTransactionFeeBreakdown;
export const transactionFeeBreakdown = computeTransactionFeeBreakdown;

// ---- Reward consistency helpers ----

// Miner block reward: approved emission schedule, clamped to the mining pool so
// it never pays more than the pool holds. Numbers are unchanged.
export function minerRewardFor(height, miningParams, poolBalance) {
  const raw = miningRewardAt(BigInt(height), miningParams);
  const available = typeof poolBalance === "bigint" ? poolBalance : 0n;
  return raw > available ? available : raw;
}

// Validator share of collected fees: 90% by default, distributed by work points
// elsewhere. Treasury and burn shares are the same split.
export function validatorFeeShare(fee, params = DEFAULT_FEES_V11) {
  const p = validateParams(params);
  return splitBaseFee(fee, {
    validatorsBps: p.validatorsBps, treasuryBps: p.treasuryBps, burnBps: p.burnBps,
  }).validators;
}
