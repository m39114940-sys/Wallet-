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
} from "./fees-v11.js";

export { sendFeeFor, executionFeeFor, splitBaseFee, DEFAULT_FEES_V11 } from "./fees-v11.js";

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
    this.createdAt = Date.now();
  }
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

  // Charge the send fee plus the execution actually consumed. Release the rest.
  charge(holdOrId, consumed = {}) {
    const hold = this.#resolveHold(holdOrId);
    if (hold.status === "charged" || hold.status === "refunded" || hold.status === "released") {
      return Object.freeze({
        holdId: hold.id,
        charged: hold.charged,
        refunded: hold.refunded,
        released: hold.released,
        remaining: hold.remaining,
        alreadySettled: true,
      });
    }
    let consumedExecution = 0n;
    let sendFee = null;
    if (consumed && typeof consumed === "object" && !Array.isArray(consumed)) {
      if (consumed.executionFee !== undefined || consumed.consumedExecutionFee !== undefined ||
          consumed.execution !== undefined || consumed.consumed !== undefined) {
        consumedExecution = toBigInt(
          consumed.executionFee ?? consumed.consumedExecutionFee ?? consumed.execution ?? consumed.consumed ?? 0n,
          "executionFee");
      }
      if (consumed.sendFee !== undefined) sendFee = toBigInt(consumed.sendFee, "sendFee");
    } else {
      consumedExecution = toBigInt(consumed, "executionFee");
    }
    if (sendFee === null) {
      if (hold.quote) sendFee = hold.quote.sendFee;
      else sendFee = this.params.sendFeeMicro ?? DEFAULT_FEES_V11.sendFeeMicro;
      if (sendFee < 0n) sendFee = 0n;
    }
    // If no quote, derive send fee as min(sendFeeFor default, hold.amount).
    if (!hold.quote && sendFee === 0n && hold.amount > 0n) {
      sendFee = 0n;
    }
    const totalCharged = sendFee + consumedExecution;
    if (totalCharged > hold.amount) {
      fail("FEE_MODEL_OVERCHARGE", "charged amount exceeds hold");
    }
    hold.chargedSendFee = sendFee;
    hold.chargedExecutionFee = consumedExecution;
    hold.charged = totalCharged;
    hold.refunded = 0n;
    hold.released = hold.amount - totalCharged;
    hold.status = "charged";
    return Object.freeze({
      holdId: hold.id,
      charged: hold.charged,
      sendFee: hold.chargedSendFee,
      executionFee: hold.chargedExecutionFee,
      refunded: 0n,
      released: hold.released,
      remaining: 0n,
    });
  }

  // Release the whole hold without spending execution (still charges send fee).
  refund(holdOrId, consumedExecution = 0n) {
    const hold = this.#resolveHold(holdOrId);
    if (hold.status === "charged") {
      // Already charged; nothing to release.
      return Object.freeze({
        holdId: hold.id,
        charged: hold.charged,
        released: hold.released,
        remaining: 0n,
        alreadySettled: true,
      });
    }
    // Never executed: pay send fee only.
    const sendFee = hold.quote ? hold.quote.sendFee : (this.params.sendFeeMicro ?? DEFAULT_FEES_V11.sendFeeMicro);
    return this.charge(hold, { sendFee, executionFee: consumedExecution });
  }

  release(holdOrId) {
    const hold = this.#resolveHold(holdOrId);
    if (hold.status === "held") {
      hold.released = hold.amount;
      hold.charged = 0n;
      hold.status = "released";
    }
    return Object.freeze({
      holdId: hold.id,
      charged: hold.charged,
      released: hold.released,
      remaining: hold.remaining,
    });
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
