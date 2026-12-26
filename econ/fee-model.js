// Unified fee model for SmartNode Network.
//
// One source of truth for fee arithmetic. Every path (wallet send, node admission,
// block execution, mining reward split, treasury, burn) must use these helpers
// instead of its own math.
//
// Amounts are in micro-SNN (BigInt). No floating point.

import { createHash } from "node:crypto";
import {
  sendFeeFor,
  executionFeeFor,
  splitBaseFee,
  DEFAULT_FEES_V11,
} from "./fee-policy.js";

export {
  sendFeeFor,
  executionFeeFor,
  splitBaseFee,
  splitApprovedFee,
  DEFAULT_FEES_V11,
  FEE_MODEL_APPROVED,
  DYNAMIC_FEE_CONDITIONS,
  dynamicSendFee,
  splitByBps,
  evmGasFee,
  evmNextBaseFee,
  evmEffectiveGasPrice,
  evmFeeSplit,
  orderMempoolTxs,
  compareMempoolOrder,
  minerRewardFor,
  validatorFeeShare,
} from "./fee-policy.js";

export class FeeModelError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FeeModelError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new FeeModelError(code, message); };

function toBigInt(value, name = "amount") {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string") {
    try { return BigInt(value); } catch { fail("FEE_MODEL_AMOUNT_INVALID", `${name} must be an integer`); }
  }
  fail("FEE_MODEL_AMOUNT_INVALID", `${name} must be a safe integer or bigint`);
}

function normalizeParams(params) {
  return params ?? DEFAULT_FEES_V11;
}

// Quote the maximum possible cost for a transaction: send fee plus worst-case
// execution fee. The hold is for this amount.
export function quoteFee(input = {}) {
  const params = normalizeParams(input.params);
  const sendFee = input.sendFee !== undefined
    ? toBigInt(input.sendFee, "sendFee")
    : sendFeeFor(input.utilisationBps ?? 0n, params);
  const executionFee = input.executionFee !== undefined
    ? toBigInt(input.executionFee, "executionFee")
    : executionFeeFor(input.resourceUnits ?? input.gas ?? input.gasLimit ?? 0n, params);
  const maxCost = sendFee + executionFee;
  return Object.freeze({
    sendFee,
    executionFee,
    maxExecutionFee: executionFee,
    maxCost,
    holdAmount: maxCost,
    params,
  });
}

let holdCounter = 0;
function nextHoldId() {
  holdCounter += 1;
  return `fee-hold-${holdCounter}`;
}

export class FeeHold {
  constructor({ id, txId = null, account, amount, quote = null }) {
    this.id = id;
    this.txId = txId;
    this.account = account;
    this.amount = toBigInt(amount, "amount");
    this.quote = quote;
    this.chargedSendFee = 0n;
    this.chargedExecutionFee = 0n;
    this.charged = 0n;
    this.refunded = 0n;
    this.released = 0n;
    this.status = "held"; // held | charged | refunded | released
    this.outcome = null;
    this.reasonCode = null;
    this.admissionReason = null;
    this.executionReason = null;
    this.settled = false;
    this.settledAt = null;
    this.createdAt = Date.now();
  }
  get admissionFee() { return this.chargedSendFee; }
  get executionFee() { return this.chargedExecutionFee; }
  get remaining() {
    return this.amount - this.charged - this.released;
  }
}

export class FeeModel {
  constructor(options = {}) {
    this.params = normalizeParams(options.params);
    this.holds = new Map();
    this.settled = new Set();
  }

  paramsFor(input) {
    return normalizeParams(input?.params ?? this.params);
  }

  quote(input = {}) {
    return quoteFee({ ...input, params: this.paramsFor(input) });
  }

  // Flexible hold creation. Returns the hold object.
  hold(...args) {
    let txId = null;
    let account = null;
    let amount = null;
    let quote = null;
    if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
      const o = args[0];
      txId = o.txId ?? o.id ?? null;
      account = o.account ?? o.from ?? o.sender ?? null;
      amount = o.amount ?? o.holdAmount ?? o.maxCost ?? null;
      quote = o.quote ?? null;
      if (amount === null && quote) amount = quote.holdAmount ?? quote.maxCost;
      if (amount === null && o.resourceUnits !== undefined) {
        quote = this.quote(o);
        amount = quote.holdAmount;
      }
    } else {
      // positional: hold(account, amount, txId?) or hold(amount, txId?)
      if (typeof args[0] === "string" && args.length >= 2 && (typeof args[1] === "bigint" || typeof args[1] === "number")) {
        account = args[0];
        amount = args[1];
        txId = args[2] ?? null;
      } else if (typeof args[0] === "bigint" || typeof args[0] === "number") {
        amount = args[0];
        txId = args[1] ?? null;
      } else {
        account = args[0];
        amount = args[1];
        txId = args[2] ?? null;
      }
    }
    if (amount === null) fail("FEE_MODEL_HOLD_INVALID", "hold amount is required");
    const id = nextHoldId();
    const hold = new FeeHold({ id, txId, account, amount, quote });
    this.holds.set(id, hold);
    if (txId !== null) this.holds.set(String(txId), hold);
    return hold;
  }

  #resolveHold(holdOrId) {
    if (holdOrId instanceof FeeHold) return holdOrId;
    if (typeof holdOrId === "string") {
      const h = this.holds.get(holdOrId);
      if (h) return h;
    }
    if (holdOrId && typeof holdOrId === "object") {
      if (holdOrId.id) {
        const h = this.holds.get(holdOrId.id);
        if (h) return h;
      }
      if (holdOrId.holdId) {
        const h = this.holds.get(holdOrId.holdId);
        if (h) return h;
      }
    }
    fail("FEE_MODEL_HOLD_NOT_FOUND", "unknown fee hold");
  }

  // One explicit settlement path. A second debit or settlement for the same hold is refused.
  // outcome: Committed | ExecutionFailed | Expired | Cancelled | NetworkFailure
  settle(holdOrId, outcome, options = {}) {
    const hold = this.#resolveHold(holdOrId);
    if (hold.status !== "held" || hold.settled || this.settled.has(hold.id)) {
      fail("FEE_DOUBLE_DEBIT", "hold is already settled; second debit refused");
    }
    if (!["Committed", "ExecutionFailed", "Expired", "Cancelled", "NetworkFailure"].includes(outcome)) {
      fail("FEE_MODEL_OUTCOME_INVALID", "unknown settlement outcome");
    }
    const actualExecution = options.actualExecutionFee ?? options.executionFee ?? options.consumedExecutionFee ?? 0n;
    const consumedExecution = toBigInt(actualExecution, "executionFee");
    if (consumedExecution < 0n) fail("FEE_MODEL_AMOUNT_INVALID", "executionFee must not be negative");
    let sendFee = null;
    if (options.sendFee !== undefined) sendFee = toBigInt(options.sendFee, "sendFee");
    else if (hold.quote) sendFee = toBigInt(hold.quote.sendFee, "sendFee");
    else sendFee = toBigInt(this.params.sendFeeMicro ?? DEFAULT_FEES_V11.sendFeeMicro ?? 0n, "sendFee");
    if (sendFee < 0n) sendFee = 0n;

    let admissionFee;
    let executionFee;
    let admissionReason;
    let executionReason;
    let status;
    if (outcome === "NetworkFailure") {
      admissionFee = 0n;
      executionFee = 0n;
      admissionReason = "ADMISSION_FEE_REFUNDED_NETWORK_FAILURE";
      executionReason = "EXECUTION_COST_NONE_NETWORK_FAILURE";
      status = "refunded";
    } else if (outcome === "Expired" || outcome === "Cancelled") {
      // Not executed: admission fee only; the execution hold is never charged.
      admissionFee = sendFee;
      executionFee = 0n;
      admissionReason = outcome === "Expired" ? "ADMISSION_FEE_EXPIRED" : "ADMISSION_FEE_CANCELLED";
      executionReason = "EXECUTION_COST_ZERO_NOT_EXECUTED";
      status = admissionFee > 0n ? "charged" : "released";
    } else if (outcome === "ExecutionFailed") {
      admissionFee = sendFee;
      executionFee = consumedExecution;
      admissionReason = "ADMISSION_FEE_EXECUTED";
      executionReason = "EXECUTION_COST_REAL_FAILED";
      status = "charged";
    } else {
      admissionFee = sendFee;
      executionFee = consumedExecution;
      admissionReason = "ADMISSION_FEE_EXECUTED";
      executionReason = "EXECUTION_COST_REAL";
      status = "charged";
    }
    const totalCharged = admissionFee + executionFee;
    if (totalCharged > hold.amount) {
      fail("FEE_MODEL_OVERCHARGE", "charged amount exceeds hold");
    }
    const refunded = hold.amount - totalCharged;
    hold.chargedSendFee = admissionFee;
    hold.chargedExecutionFee = executionFee;
    hold.charged = totalCharged;
    hold.refunded = refunded;
    hold.released = refunded;
    hold.status = status;
    hold.outcome = outcome;
    hold.reasonCode = options.reasonCode ?? null;
    hold.admissionReason = admissionReason;
    hold.executionReason = executionReason;
    hold.settled = true;
    hold.settledAt = Date.now();
    this.settled.add(hold.id);
    if (hold.txId !== null) this.settled.add(String(hold.txId));
    return Object.freeze({
      holdId: hold.id,
      held: hold.amount,
      admissionFee,
      executionFee,
      charged: totalCharged,
      sendFee: admissionFee,
      refunded,
      released: refunded,
      remaining: 0n,
      outcome,
      reason: options.reasonCode ?? outcome,
      admissionReason,
      executionReason,
    });
  }

  // Charge the admission fee plus the execution actually consumed. Refund the excess.
  charge(holdOrId, consumed = {}) {
    let executionFee = 0n;
    let sendFee;
    let reasonCode;
    if (consumed && typeof consumed === "object" && !Array.isArray(consumed)) {
      if (consumed.executionFee !== undefined || consumed.consumedExecutionFee !== undefined ||
          consumed.execution !== undefined || consumed.consumed !== undefined) {
        executionFee = consumed.executionFee ?? consumed.consumedExecutionFee ?? consumed.execution ?? consumed.consumed ?? 0n;
      }
      if (consumed.sendFee !== undefined) sendFee = consumed.sendFee;
      reasonCode = consumed.reasonCode;
    } else {
      executionFee = consumed;
    }
    return this.settle(holdOrId, "Committed", { executionFee, sendFee, reasonCode });
  }

  // A transaction that is never executed pays the admission fee only; execution cost is zero.
  refund(holdOrId, options = {}) {
    const outcome = options && typeof options === "object" && options.outcome === "Cancelled" ? "Cancelled" : "Expired";
    return this.settle(holdOrId, outcome, { reasonCode: options?.reasonCode });
  }

  // Network failure refunds the whole hold.
  release(holdOrId, options = {}) {
    return this.settle(holdOrId, "NetworkFailure", { reasonCode: options?.reasonCode });
  }

  // Idempotent settlement helper for "same work pays once".
  settleOnce(key, fn) {
    const k = String(key);
    if (this.settled.has(k)) {
      return Object.freeze({ applied: false, key: k, reason: "already-settled" });
    }
    const result = typeof fn === "function" ? fn() : undefined;
    this.settled.add(k);
    return Object.freeze({ applied: true, key: k, result });
  }

  holdsFor(account) {
    return [...this.holds.values()].filter((h) => h.account === account);
  }
}

// Standalone convenience functions operating on an optional FeeModel.
export function holdFee(modelOrAccount, ...rest) {
  const model = modelOrAccount instanceof FeeModel ? modelOrAccount : new FeeModel();
  if (modelOrAccount instanceof FeeModel) {
    return model.hold(...rest);
  }
  // holdFee(account, amount, txId?)
  return model.hold(modelOrAccount, ...rest);
}

export function chargeFee(modelOrHold, ...rest) {
  if (modelOrHold instanceof FeeModel) {
    const model = modelOrHold;
    return model.charge(...rest);
  }
  const model = new FeeModel();
  model.holds.set(modelOrHold.id ?? modelOrHold, modelOrHold instanceof FeeHold ? modelOrHold : modelOrHold);
  return model.charge(modelOrHold, ...rest);
}

export function refundFee(modelOrHold, ...rest) {
  if (modelOrHold instanceof FeeModel) {
    const model = modelOrHold;
    return model.refund(...rest);
  }
  const model = new FeeModel();
  return model.refund(modelOrHold, ...rest);
}

// Deterministic validator selection from chain state.
export function validatorSelectionSeed(height, chainSeed = "") {
  return createHash("sha256")
    .update(`${chainSeed}|${height}`)
    .digest("hex");
}

export function selectValidator(height, validators, weights = new Map(), chainSeed = "") {
  const list = [...validators].sort();
  if (list.length === 0) return null;
  // Weighted selection.
  const totalWeight = list.reduce((sum, v) => sum + (weights instanceof Map ? (weights.get(v) ?? 1n) : 1n), 0n);
  if (totalWeight <= 0n) return list[0];
  const seed = validatorSelectionSeed(height, chainSeed);
  const pick = BigInt("0x" + seed.slice(0, 16)) % totalWeight;
  let cursor = 0n;
  for (const v of list) {
    const w = weights instanceof Map ? (weights.get(v) ?? 1n) : 1n;
    cursor += w;
    if (pick < cursor) return v;
  }
  return list[list.length - 1];
}

export function selectValidatorForHeight(height, validators, chainSeed = "") {
  return selectValidator(height, validators, new Map(), chainSeed);
}

// Distribution helper: counts selections over a range of heights.
export function validatorSelectionCounts(fromHeight, toHeight, validators, chainSeed = "") {
  const counts = new Map(validators.map((v) => [v, 0]));
  for (let h = fromHeight; h <= toHeight; h++) {
    const v = selectValidatorForHeight(h, validators, chainSeed);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return counts;
}

// Idempotent settlement container (re-export friendly).
export class SettlementDedup {
  constructor() { this.keys = new Set(); }
  has(key) { return this.keys.has(String(key)); }
  mark(key) { this.keys.add(String(key)); }
  runOnce(key, fn) {
    const k = String(key);
    if (this.keys.has(k)) return { applied: false, key: k };
    const result = typeof fn === "function" ? fn() : undefined;
    this.keys.add(k);
    return { applied: true, key: k, result };
  }
}

// Split a fee using the unified model (delegates to fees-v11).
export function splitFeeUnified(fee, params = DEFAULT_FEES_V11) {
  return splitBaseFee(fee, {
    validatorsBps: params.validatorsBps,
    treasuryBps: params.treasuryBps,
    burnBps: params.burnBps,
  });
}

// Re-export mining reward constants source.
export { miningRewardAt } from "./mining-emission.js";

export default FeeModel;
