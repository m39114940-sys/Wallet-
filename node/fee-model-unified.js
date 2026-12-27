// Thin unified wrapper over the single fee source in econ/fee-policy.js.
// All constants come from DEFAULT_FEES_V11; no fee math is duplicated here.
import { appendFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  DEFAULT_FEES_V11,
  sendFeeFor,
  evmGasFee,
  splitBaseFee,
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

export function estimateTotal(input = {}) {
  const sendFee = input.sendFee !== undefined ? BigInt(input.sendFee) : computeSendFee(input);
  const gasLimit = input.gasLimit ?? input.resourceUnits ?? 0n;
  const baseFee = input.baseFee ?? input.gasPrice ?? DEFAULT_FEES_V11.executionPricePer100UnitsMicro;
  const executionFee = computeExecutionFee(gasLimit, baseFee);
  const total = sendFee + executionFee;
  if (input.maxFee !== undefined) return total > BigInt(input.maxFee) ? BigInt(input.maxFee) : total;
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
    if (!this.filePath || !existsSync(this.filePath)) return [];
    const raw = readFileSync(this.filePath, "utf8").trim();
    if (!raw) return [];
    return raw.split("\n").map((line) => JSON.parse(line));
  }
}

export class UnifiedFeeModel {
  constructor(options = {}) {
    this.sendFee = options.sendFee !== undefined ? BigInt(options.sendFee) : DEFAULT_FEES_V11.sendFeeMicro;
    this.gasPrice = options.gasPrice !== undefined ? BigInt(options.gasPrice) : DEFAULT_FEES_V11.executionPricePer100UnitsMicro;
    this.params = options.params ?? DEFAULT_FEES_V11;
    this.store = new FeeOpStore({ filePath: options.filePath ?? null });
    this.ops = this.store.readAll();
  }
  quote(input = {}) {
    const gasLimit = input.gasLimit ?? 0n;
    const maxFee = input.maxFee ?? this.sendFee + computeExecutionFee(gasLimit, this.gasPrice);
    const estimatedTotal = this.sendFee + computeExecutionFee(gasLimit, this.gasPrice);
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
    const maxFee = BigInt(input.maxFee ?? (sendFee + executionFee));
    let charged = sendFee + executionFee;
    if (charged > maxFee) charged = maxFee;
    if (charged < sendFee && maxFee >= sendFee) charged = sendFee > maxFee ? maxFee : sendFee;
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

export function createUnifiedFeeModel(options = {}) { return new UnifiedFeeModel(options); }
export function unifiedFeeQuote(input = {}) { return new UnifiedFeeModel(input).quote(input); }
export function unifiedFeeCharge(input = {}) { return new UnifiedFeeModel(input).charge(input); }
export function unifiedFeeEstimate(input = {}) { return estimateTotal(input); }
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
