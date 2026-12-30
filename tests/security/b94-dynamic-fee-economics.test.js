import { test } from "node:test";
import assert from "node:assert/strict";
import * as feePolicy from "../../econ/fee-policy.js";
import { computeTransactionFee, computeTransactionFeeBreakdown } from "../../node/fee-model-unified.js";

test("B94: deterministic fee same input twice", () => {
  const a = feePolicy.computeTransactionFee({ size: 123, priority: 5, utilisationBps: 5000 });
  const b = feePolicy.computeTransactionFee({ size: 123, priority: 5, utilisationBps: 5000 });
  assert.equal(a, b);
});

test("B94: order independence", () => {
  const x = feePolicy.computeTransactionFee({ size: 123, priority: 5, utilisationBps: 5000 });
  const y = feePolicy.computeTransactionFee({ utilisationBps: 5000, priority: 5, size: 123 });
  assert.equal(x, y);
});

test("B94: exact split no remainder", () => {
  const bd = feePolicy.computeTransactionFeeBreakdown({ size: 1000, priority: 10, utilisationBps: 7000 });
  assert.equal(bd.validators + bd.treasury + bd.burn, bd.total);
});

test("B94: invalid maxFee rejected", () => {
  const minFee = feePolicy.loadAdjustedMinFee(0);
  assert.throws(() => feePolicy.computeTransactionFee({ size: 10, maxFee: minFee - 1n }), (e) => e.code === "FEE_MAX_FEE_INVALID");
});

test("B94: size bounds / BigInt no NaN", () => {
  const fee = feePolicy.computeTransactionFee({ size: 0, priority: 0 });
  assert.equal(typeof fee, "bigint");
  assert.ok(fee >= 0n);
});

test("B94: load pricing respects bounds", () => {
  const low = feePolicy.loadAdjustedMinFee(0);
  const high = feePolicy.loadAdjustedMinFee(10000);
  assert.ok(low >= 1000n);
  assert.ok(high <= 10000n);
  assert.ok(high >= low);
});

test("B94: economics numbers unchanged", () => {
  assert.equal(feePolicy.DEFAULT_FEES_V11.sendFeeMicro, 1000n);
  assert.equal(feePolicy.DEFAULT_FEES_V11.maxSendFeeMicro, 10000n);
  assert.equal(feePolicy.DEFAULT_FEES_V11.validatorsBps, 9000n);
  assert.equal(feePolicy.DEFAULT_FEES_V11.treasuryBps, 500n);
  assert.equal(feePolicy.DEFAULT_FEES_V11.burnBps, 500n);
});

test("B94: unified wrapper works", () => {
  const a = feePolicy.computeTransactionFee({ size: 50 });
  const b = computeTransactionFee({ size: 50 });
  assert.equal(a, b);
});