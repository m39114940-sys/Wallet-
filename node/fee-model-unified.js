// Unified fee model for SmartNode Network (B48).
//
// Single source of truth for fee arithmetic across native transfers, contract
// calls and EVM transactions. Amounts are in micro-SNN (BigInt). No floating
// point. Every charge is recorded in a durable feeOps JSONL log.

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, existsSync, mkdirSync, openSync, writeSync, closeSync, fsyncSync } from "node:fs";
import { dirname } from "node:path";

export const DEFAULT_SEND_FEE_MICRO = 1000n;
export const DEFAULT_GAS_PRICE_MICRO = 1n;
export const VALIDATOR_BPS = 9000;
export const TREASURY_BPS = 500;
export const BURN_BPS = 500;
export const TOTAL_BPS = 10000;

export class UnifiedFeeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UnifiedFeeError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new UnifiedFeeError(code, message); };

function toBigInt(value, name = "amount") {
  if (value === undefined || value === null) return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("FEE_AMOUNT_INVALID", `${name} must be a safe integer`);
    return BigInt(value);
  }
  if (typeof value === "string") {
    try { return BigInt(value); } catch { fail("FEE_AMOUNT_INVALID", `${name} must be an integer`); }
  }
  fail("FEE_AMOUNT_INVALID", `${name} must be an integer`);
}

function now() { return Date.now(); }

function fsyncFile(fd) {
  // Best-effort fsync; ignore on platforms without it.
  try {
    fsyncSync(fd);
  } catch {}
}

// ---------- Durable fee operation store (JSONL + fsync) ----------
export class FeeOpStore {
  constructor(options = {}) {
    this.filePath = options.filePath ?? options.path ?? null;
    this.fsync = options.fsync !== false;
    if (this.filePath) {
      const dir = dirname(this.filePath);
      try { mkdirSync(dir, { recursive: true }); } catch {}
    }
  }

  append(op) {
    const record = { ...op, recordedAt: op.recordedAt ?? now() };
    if (this.filePath) {
      const line = JSON.stringify(record) + "\n";
      const fd = openSync(this.filePath, "a");
      try {
        writeSync(fd, line, null, "utf8");
        if (this.fsync) { try { fsyncSync(fd); } catch {} }
      } finally {
        closeSync(fd);
      }
    }
    return record;
  }

  readAll() {
    if (!this.filePath || !existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, "utf8");
    const out = [];
    for (const line of raw.split(/\n/)) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch {}
    }
    return out;
  }

  summary() {
    const ops = this.readAll();
    let totalCharged = 0n;
    let totalRefund = 0n;
    let totalBurn = 0n;
    let totalValidator = 0n;
    let totalTreasury = 0n;
    for (const op of ops) {
      totalCharged += toBigInt(op.total ?? op.charged ?? 0);
      totalRefund += toBigInt(op.refund ?? 0);
      totalBurn += toBigInt(op.burn ?? 0);
      totalValidator += toBigInt(op.validatorShare ?? 0);
      totalTreasury += toBigInt(op.treasuryShare ?? 0);
    }
    return {
      count: ops.length,
      totalCharged: totalCharged.toString(),
      totalRefund: totalRefund.toString(),
      totalBurn: totalBurn.toString(),
      totalValidator: totalValidator.toString(),
      totalTreasury: totalTreasury.toString(),
    };
  }
}

// ---------- Split helpers ----------
export function splitFeeShares(total) {
  const t = toBigInt(total, "total");
  if (t < 0n) fail("FEE_AMOUNT_INVALID", "total must not be negative");
  const validatorShare = (t * BigInt(VALIDATOR_BPS)) / BigInt(TOTAL_BPS);
  const treasuryShare = (t * BigInt(TREASURY_BPS)) / BigInt(TOTAL_BPS);
  const burn = t - validatorShare - treasuryShare;
  return Object.freeze({ validatorShare, treasuryShare, burn, total: t });
}

export function computeSendFee(settings = {}) {
  if (settings && typeof settings === "object" && settings.sendFee !== undefined) {
    return toBigInt(settings.sendFee, "sendFee");
  }
  return DEFAULT_SEND_FEE_MICRO;
}

export function computeExecutionFee(gasUsed, gasPrice) {
  return toBigInt(gasUsed, "gasUsed") * toBigInt(gasPrice, "gasPrice");
}

export function estimateTotal(input = {}) {
  const sendFee = computeSendFee(input);
  const gasLimit = toBigInt(input.gasLimit ?? input.gas ?? input.resourceUnits ?? 0, "gasLimit");
  const gasPrice = toBigInt(input.gasPrice ?? input.price ?? input.baseFee ?? DEFAULT_GAS_PRICE_MICRO, "gasPrice");
  const baseFee = input.baseFee !== undefined ? toBigInt(input.baseFee, "baseFee") : gasPrice;
  const unitPrice = baseFee > gasPrice ? baseFee : gasPrice;
  let est = sendFee + gasLimit * unitPrice;
  if (input.maxFee !== undefined) {
    const maxFee = toBigInt(input.maxFee, "maxFee");
    if (est > maxFee) est = maxFee;
  }
  return est;
}

// ---------- Unified fee model ----------
export class UnifiedFeeModel {
  constructor(options = {}) {
    this.sendFee = computeSendFee(options);
    this.gasPrice = toBigInt(options.gasPrice ?? options.price ?? DEFAULT_GAS_PRICE_MICRO, "gasPrice");
    this.baseFee = toBigInt(options.baseFee ?? 0, "baseFee");
    this.feeOpStore = options.feeOpStore ?? options.store ?? (options.filePath ? new FeeOpStore({ filePath: options.filePath }) : null);
    this.ops = this.feeOpStore ? this.feeOpStore.readAll() : [];
  }

  // Quote the worst-case cost for a transaction.
  quote(input = {}) {
    const sendFee = input.sendFee !== undefined ? toBigInt(input.sendFee, "sendFee") : this.sendFee;
    const gasLimit = toBigInt(input.gasLimit ?? input.gas ?? input.resourceUnits ?? 0, "gasLimit");
    const gasPrice = toBigInt(input.gasPrice ?? input.price ?? this.gasPrice, "gasPrice");
    const baseFee = input.baseFee !== undefined ? toBigInt(input.baseFee, "baseFee") : (this.baseFee || gasPrice);
    const unitPrice = baseFee > gasPrice ? baseFee : gasPrice;
    const executionFee = gasLimit * unitPrice;
    const maxFee = input.maxFee !== undefined ? toBigInt(input.maxFee, "maxFee") : sendFee + executionFee;
    const estimatedTotal = sendFee + (gasLimit * unitPrice);
    const capped = estimatedTotal > maxFee ? maxFee : estimatedTotal;
    return Object.freeze({
      sendFee,
      executionFee,
      maxExecutionFee: executionFee,
      estimatedTotal: capped,
      maxFee,
      maxCost: maxFee,
      holdAmount: maxFee,
    });
  }

  estimate(input = {}) { return this.quote(input); }

  // Settle a charge according to the unified collection rules.
  // input: { txHash, type, started, success, maxFee, sendFee?, gasUsed?, gasPrice?, ... }
  charge(input = {}) {
    const txHash = input.txHash ?? input.hash ?? null;
    const type = input.type ?? "tx";
    const started = input.started === true || input.executionStarted === true || input.started === "true";
    const success = input.success === true || input.status === "success" || input.outcome === "success";
    const outcome = !started ? "notStarted" : (success ? "success" : "failed");
    const sendFee = input.sendFee !== undefined ? toBigInt(input.sendFee, "sendFee") : this.sendFee;
    const maxFee = toBigInt(input.maxFee ?? input.maxCost ?? input.holdAmount ?? (sendFee), "maxFee");
    const gasPrice = toBigInt(input.gasPrice ?? input.price ?? this.gasPrice, "gasPrice");
    const gasUsed = toBigInt(input.gasUsed ?? input.consumedGas ?? input.actualGas ?? 0, "gasUsed");

    let charged;
    if (!started) {
      charged = sendFee;
    } else {
      const executionFee = gasUsed * gasPrice;
      charged = sendFee + executionFee;
    }
    if (charged > maxFee) charged = maxFee;
    const refund = maxFee - charged;
    const executionFee = started ? (gasUsed * gasPrice) : 0n;
    const shares = splitFeeShares(charged);

    const op = {
      txHash,
      type,
      outcome,
      sendFee: sendFee.toString(),
      gasUsed: gasUsed.toString(),
      gasPrice: gasPrice.toString(),
      executionFee: executionFee.toString(),
      total: charged.toString(),
      charged: charged.toString(),
      refund: refund.toString(),
      maxFee: maxFee.toString(),
      burn: shares.burn.toString(),
      validatorShare: shares.validatorShare.toString(),
      treasuryShare: shares.treasuryShare.toString(),
    };
    if (this.feeOpStore) this.feeOpStore.append(op);
    this.ops.push(op);

    return Object.freeze({
      txHash,
      type,
      outcome,
      started,
      success: started ? success : false,
      sendFee,
      gasUsed,
      gasPrice,
      executionFee,
      charged,
      refund,
      total: charged,
      maxFee,
      burn: shares.burn,
      validatorShare: shares.validatorShare,
      treasuryShare: shares.treasuryShare,
    });
  }

  settle(input = {}) { return this.charge(input); }
  refund(input = {}) { return this.charge({ ...input, started: false }); }

  split(total) { return splitFeeShares(total); }
  distribute(total) { return splitFeeShares(total); }

  getOps() { return this.feeOpStore ? this.feeOpStore.readAll() : [...this.ops]; }
  getSummary() { return this.feeOpStore ? this.feeOpStore.summary() : { count: this.ops.length }; }
}

// Functional aliases
export function createUnifiedFeeModel(options = {}) { return new UnifiedFeeModel(options); }
export function unifiedFeeQuote(input = {}) { return new UnifiedFeeModel(input).quote(input); }
export function unifiedFeeCharge(input = {}) { return new UnifiedFeeModel(input).charge(input); }
export function unifiedFeeEstimate(input = {}) { return estimateTotal(input); }
export function unifiedFeeSplit(total) { return splitFeeShares(total); }

// Compatibility with B19-style API
export { UnifiedFeeModel as FeeModel };
export const quoteFee = (input = {}) => new UnifiedFeeModel(input).quote(input);

// Default singleton-ish factory for node integration
export function attachFeeModel(node, options = {}) {
  if (!node) return null;
  if (!node.unifiedFeeModel) node.unifiedFeeModel = new UnifiedFeeModel(options);
  if (!node.feeOpStore) node.feeOpStore = node.unifiedFeeModel.feeOpStore ?? new FeeOpStore({ filePath: options.filePath });
  node.unifiedFeeModel.feeOpStore = node.feeOpStore;
  return node.unifiedFeeModel;
}

// RPC helpers
export function feeGetOps(node) {
  const store = node?.feeOpStore ?? node?.unifiedFeeModel?.feeOpStore;
  return store ? store.readAll() : [];
}
export function feeGetSummary(node) {
  const store = node?.feeOpStore ?? node?.unifiedFeeModel?.feeOpStore;
  return store ? store.summary() : { count: 0 };
}
