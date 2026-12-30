// B104 — Dynamic unified fees (send vs execution), refund, burn once, fair ordering.
import {
  DEFAULT_FEES_V11,
  dynamicSendFee,
  executionFeeFor,
  splitBaseFee,
  validateParams,
} from "../econ/fee-policy.js";

export const DYNAMIC_FEE_CONDITIONS = Object.freeze(["bounds", "utilisation-only", "no-retroactive"]);

export function computeUnifiedFee(input = {}) {
  const params = input.params ?? DEFAULT_FEES_V11;
  validateParams(params);
  const utilisationBps = input.utilisationBps ?? 0n;
  const send = dynamicSendFee({ utilisationBps, params });
  const resourceUnits = input.resourceUnits ?? input.gasLimit ?? 0n;
  const execution = executionFeeFor(resourceUnits, params);
  // send and execution are computed independently and summed exactly once.
  const total = send.sendFee + execution;
  const split = splitBaseFee(total, { validatorsBps: params.validatorsBps, treasuryBps: params.treasuryBps, burnBps: params.burnBps });
  return Object.freeze({
    sendFee: send.sendFee,
    executionFee: execution,
    totalFee: total,
    utilisationBps: send.utilisationBps,
    split,
  });
}

export function refundExcess(paid, actual) {
  const p = typeof paid === "bigint" ? paid : BigInt(paid);
  const a = typeof actual === "bigint" ? actual : BigInt(actual);
  if (p < a) throw new Error("paid less than actual");
  return p - a;
}

export function executionCost(actualUnits, pricePer100 = DEFAULT_FEES_V11.executionPricePer100UnitsMicro, params = DEFAULT_FEES_V11) {
  return executionFeeFor(actualUnits, params);
}

export function actualFeeWithRefund({ maxFee, actualUnits, params = DEFAULT_FEES_V11 }) {
  const p = validateParams(params);
  const actual = executionFeeFor(actualUnits, p);
  const max = typeof maxFee === "bigint" ? maxFee : BigInt(maxFee);
  if (max < actual) throw new Error("maxFee below actual cost");
  return { actual, refund: max - actual };
}

// Fair ordering: arrival order first, fee only as tie-break. High-fee tx cannot
// jump ahead of older txs without bound.
export function fairOrder(transactions = []) {
  if (!Array.isArray(transactions)) throw new TypeError("transactions must be an array");
  return transactions
    .map((tx, index) => ({ tx, index, arrival: Number.isSafeInteger(tx?.arrivalIndex) ? tx.arrivalIndex : index }))
    .sort((a, b) => {
      if (a.arrival !== b.arrival) return a.arrival - b.arrival;
      const fa = typeof a.tx?.fee === "bigint" ? a.tx.fee : BigInt(a.tx?.fee ?? 0);
      const fb = typeof b.tx?.fee === "bigint" ? b.tx.fee : BigInt(b.tx?.fee ?? 0);
      if (fa !== fb) return fb > fa ? 1 : -1; // higher fee later among same arrival (no jump)
      return a.index - b.index;
    })
    .map((x) => x.tx);
}

export function burnOnce(split) {
  // Returns the burn amount; split already computed once. Re-calling would
  // re-split, so callers must use the original split.
  return split.burn;
}