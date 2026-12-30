// Thin unified wrapper over the single fee source in econ/fee-policy.js.
// All constants come from DEFAULT_FEES_V11; no fee math is duplicated here.
import { appendFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_FEES_V11,
  sendFeeFor,
  evmGasFee,
  splitBaseFee,
  computeTransactionFee,
  computeTransactionFeeBreakdown,
  loadAdjustedMinFee,
  validateMaxFee,
  minFeeForLoad,
} from "../econ/fee-policy.js";

export const DEFAULT_SEND_FEE_MICRO = DEFAULT_FEES_V11.sendFeeMicro;
export const DEFAULT_GAS_PRICE_MICRO = DEFAULT_FEES_V11.executionPricePer100UnitsMicro;

export function computeSendFee(settings = {}) {
  const params = settings.params ?? DEFAULT_FEES_V11;
  const utilisationBps = settings.utilisationBps ?? 0n;
  return sendFeeFor(utilisationBps, params);
}

export function computeExecutionFee(gasUsed, gasPrice) {
  return evmGasFee(gasUsed, gasPrice);
}

function toFeeBigInt(value, name = "maxFee") {
  if (value === null || value === undefined) throw new Error(`${name} is required`);
  if (typeof value === "bigint") {
    if (value < 0n) throw Object.assign(new Error(`${name} must be non-negative`), { code: "FEE_MAX_FEE_INVALID" });
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) {
      const err = new Error(`${name} must be a finite non-negative safe integer`);
      err.code = "FEE_MAX_FEE_INVALID";
      throw err;
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    let parsed;
    try { parsed = BigInt(value.trim()); } catch {
      const err = new Error(`${name} must be an integer`);
      err.code = "FEE_MAX_FEE_INVALID";
      throw err;
    }
    if (parsed < 0n) {
      const err = new Error(`${name} must be non-negative`);
      err.code = "FEE_MAX_FEE_INVALID";
      throw err;
    }
    return parsed;
  }
  const err = new Error(`${name} must be a number, bigint or integer string`);
  err.code = "FEE_MAX_FEE_INVALID";
  throw err;
}

export function estimateTotal(input = {}) {
  const sendFee = input.sendFee !== undefined ? BigInt(input.sendFee) : computeSendFee(input);
  const gasLimit = input.gasLimit ?? input.resourceUnits ?? 0n;
  const baseFee = input.baseFee ?? input.gasPrice ?? DEFAULT_FEES_V11.executionPricePer100UnitsMicro;
  const executionFee = computeExecutionFee(gasLimit, baseFee);
  const total = sendFee + executionFee;
  if (input.maxFee !== undefined) {
    const maxFee = toFeeBigInt(input.maxFee);
    if (maxFee < sendFee) {
      const err = new Error("maxFee must be at least the send fee");
      err.code = "FEE_MAX_FEE_INVALID";
      throw err;
    }
    return total > maxFee ? maxFee : total;
  }
  return total;
}

export function splitFeeShares(total) {
  const split = splitBaseFee(BigInt(total));
  return {
    validatorShare: split.validators,
    treasuryShare: split.treasury,
    burn: split.burn,
  };
}

export class FeeOpStore {
  constructor(options = {}) {
    this.filePath = options.filePath ?? null;
    if (this.filePath) {
      const dir = dirname(this.filePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    }
  }
  append(op) {
    if (!this.filePath) return;
    appendFileSync(this.filePath, JSON.stringify(op) + "\n", { encoding: "utf8" });
  }
  readAll() {
    const loadErrors = [];
    if (!this.filePath || !existsSync(this.filePath)) {
      this.loadErrors = loadErrors;
      const out = [];
      out.ops = out;
      out.loadErrors = loadErrors;
      return out;
    }
    const raw = readFileSync(this.filePath, "utf8");
    const lines = raw.split("\n");
    const ops = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "") continue;
      let parsed;
      try { parsed = JSON.parse(line); }
      catch (err) {
        loadErrors.push({ line: i + 1, raw: line, error: String(err && err.message ? err.message : err) });
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        loadErrors.push({ line: i + 1, raw: line, error: "fee op must be an object" });
        continue;
      }
      ops.push(parsed);
    }
    this.loadErrors = loadErrors;
    const out = ops;
    out.ops = out;
    out.loadErrors = loadErrors;
    return out;
  }
}

export class UnifiedFeeModel {
  constructor(options = {}) {
    this.sendFee = options.sendFee !== undefined ? BigInt(options.sendFee) : DEFAULT_FEES_V11.sendFeeMicro;
    this.gasPrice = options.gasPrice !== undefined ? BigInt(options.gasPrice) : DEFAULT_FEES_V11.executionPricePer100UnitsMicro;
    this.params = options.params ?? DEFAULT_FEES_V11;
    this.store = new FeeOpStore({ filePath: options.filePath ?? null });
    this.ops = this.store.readAll();
    this.loadErrors = this.store.loadErrors ?? [];
  }
  quote(input = {}) {
    const gasLimit = input.gasLimit ?? 0n;
    const estimatedTotal = this.sendFee + computeExecutionFee(gasLimit, this.gasPrice);
    let maxFee;
    if (input.maxFee !== undefined) {
      maxFee = toFeeBigInt(input.maxFee);
    } else {
      maxFee = this.sendFee + computeExecutionFee(gasLimit, this.gasPrice);
    }
    return { estimatedTotal, maxFee };
  }
  charge(input = {}) {
    const txHash = input.txHash ?? input.txId ?? null;
    const type = input.type ?? "transfer";
    const started = input.started !== undefined ? !!input.started : true;
    const success = input.success !== false;
    const sendFee = input.sendFee !== undefined ? BigInt(input.sendFee) : this.sendFee;
    const gasUsed = BigInt(input.gasUsed ?? 0n);
    const gasPrice = input.gasPrice !== undefined ? BigInt(input.gasPrice) : this.gasPrice;
    let executionFee = 0n;
    if (input.executionFee !== undefined) executionFee = BigInt(input.executionFee);
    else if (started) executionFee = computeExecutionFee(gasUsed, gasPrice);
    let maxFee;
    if (input.maxFee !== undefined) {
      maxFee = toFeeBigInt(input.maxFee);
      if (maxFee < sendFee) {
        const err = new Error("maxFee must be at least the send fee");
        err.code = "FEE_MAX_FEE_INVALID";
        throw err;
      }
    } else {
      maxFee = sendFee + executionFee;
    }
    let charged = sendFee + executionFee;
    if (charged > maxFee) charged = maxFee;
    if (charged < sendFee) charged = sendFee <= maxFee ? sendFee : maxFee;
    if (charged > maxFee) charged = maxFee;
    const refund = maxFee - charged;
    const shares = splitFeeShares(charged);
    const outcome = !started ? "not-started" : success ? "success" : "failed";
    const op = {
      txHash,
      type,
      sendFee: sendFee.toString(),
      gasUsed: gasUsed.toString(),
      executionFee: executionFee.toString(),
      total: charged.toString(),
      refund: refund.toString(),
      burn: shares.burn.toString(),
      validatorShare: shares.validatorShare.toString(),
      treasuryShare: shares.treasuryShare.toString(),
      outcome,
      reasonCode: input.reasonCode ?? null,
    };
    this.ops.push(op);
    this.store.append(op);
    return {
      charged,
      refund,
      executionFee,
      sendFee,
      outcome,
      burn: shares.burn,
      validatorShare: shares.validatorShare,
      treasuryShare: shares.treasuryShare,
    };
  }
  recordSettlement(input = {}) {
    const total = BigInt(input.total ?? 0n);
    const shares = splitFeeShares(total);
    const op = {
      txHash: input.txHash ?? null,
      type: input.type ?? "transfer",
      sendFee: String(input.sendFee ?? 0n),
      gasUsed: String(input.gasUsed ?? 0n),
      executionFee: String(input.executionFee ?? 0n),
      total: total.toString(),
      refund: String(input.refund ?? 0n),
      burn: shares.burn.toString(),
      validatorShare: shares.validatorShare.toString(),
      treasuryShare: shares.treasuryShare.toString(),
      outcome: input.outcome ?? "committed",
    };
    this.ops.push(op);
    this.store.append(op);
    return op;
  }
  getOps() { return this.ops; }
  getSummary() {
    let totalCharged = 0n;
    for (const op of this.ops) totalCharged += BigInt(op.total);
    return { count: this.ops.length, totalCharged };
  }
}

export function validateFeeOp(op) {
  if (!op || typeof op !== "object" || Array.isArray(op)) {
    const err = new Error("fee op must be an object"); err.code = "FEE_OP_INVALID"; throw err;
  }
  let total, burn, validatorShare, treasuryShare;
  try { total = BigInt(op.total); } catch { const err = new Error("fee op total invalid"); err.code = "FEE_OP_INVALID"; throw err; }
  try { burn = BigInt(op.burn); } catch { const err = new Error("fee op burn invalid"); err.code = "FEE_OP_INVALID"; throw err; }
  try { validatorShare = BigInt(op.validatorShare); } catch { const err = new Error("fee op validatorShare invalid"); err.code = "FEE_OP_INVALID"; throw err; }
  try { treasuryShare = BigInt(op.treasuryShare); } catch { const err = new Error("fee op treasuryShare invalid"); err.code = "FEE_OP_INVALID"; throw err; }
  if (total < 0n || burn < 0n || validatorShare < 0n || treasuryShare < 0n) {
    const err = new Error("fee op amounts must be non-negative"); err.code = "FEE_OP_INVALID"; throw err;
  }
  if (validatorShare + treasuryShare + burn !== total) {
    const err = new Error("fee op shares must sum to total"); err.code = "FEE_OP_INVALID"; throw err;
  }
  return true;
}

export function verifyFeeOps(ops) {
  const errors = [];
  const list = Array.isArray(ops) ? ops : (ops && Array.isArray(ops.ops) ? ops.ops : []);
  for (let i = 0; i < list.length; i++) {
    try { validateFeeOp(list[i]); }
    catch (e) { errors.push({ index: i, code: e.code, message: e.message }); }
  }
  return { ok: errors.length === 0, count: list.length, errors };
}

export function validateFeeOps(ops) { return verifyFeeOps(ops); }

export function createUnifiedFeeModel(options = {}) { return new UnifiedFeeModel(options); }
export function unifiedFeeQuote(input = {}) { return new UnifiedFeeModel(input).quote(input); }
export function unifiedFeeCharge(input = {}) { return new UnifiedFeeModel(input).charge(input); }
export function unifiedFeeEstimate(input = {}) { return estimateTotal(input); }
export function unifiedTransactionFee(input = {}) { return computeTransactionFee(input); }
export function unifiedComputeTransactionFee(input = {}) { return computeTransactionFee(input); }
export { computeTransactionFee, computeTransactionFeeBreakdown, loadAdjustedMinFee, validateMaxFee, minFeeForLoad };
export const computeFee = computeTransactionFee;
export const calculateFee = computeTransactionFee;
export const calculateTransactionFee = computeTransactionFee;
export const transactionFee = computeTransactionFee;
export const feeForTransaction = computeTransactionFee;
export const computeTransactionFeeUnified = computeTransactionFee;
export const loadAdjustedFee = loadAdjustedMinFee;
export const dynamicMinFee = loadAdjustedMinFee;
export function unifiedFeeSplit(total) { return splitFeeShares(total); }

export function attachFeeModel(node, options = {}) {
  if (!node.feeModel) node.feeModel = new UnifiedFeeModel(options);
  else if (options.filePath && !node.feeModel.store.filePath) node.feeModel.store = new FeeOpStore({ filePath: options.filePath });
  return node.feeModel;
}
export function feeGetOps(node) {
  const model = node.feeModel ?? attachFeeModel(node, {});
  return model.getOps();
}
export function feeGetSummary(node) {
  const model = node.feeModel ?? attachFeeModel(node, {});
  return model.getSummary();
}
