import test from "node:test";
import assert from "node:assert/strict";
import { simulateEconomics, runMatrix } from "../scripts/simulate-snn-economics-v1.mjs";

test("97/2/1 fee split conserves exact units", () => {
  const r = simulateEconomics({ transactionsPerDay: 10000, feePerTransactionSnn: "0.0001" });
  assert.equal(r.totalsSnn.fees, "365");
  assert.equal(r.totalsSnn.validatorPool, "354.05");
  assert.equal(r.totalsSnn.burned, "7.3");
  assert.equal(r.totalsSnn.operationsPool, "3.65");
  assert.equal(r.invariants.feeConservation, true);
});

test("founder variable reward cannot exceed operations pool", () => {
  const r = simulateEconomics({
    transactionsPerDay: 100,
    feePerTransactionSnn: "0.000001",
    eligibleFounderTransactions: 36500
  });
  assert.equal(r.totalsSnn.founderRewardDue, "0.0036");
  assert.equal(r.totalsSnn.founderRewardPaid, "0.000365");
  assert.equal(r.totalsSnn.founderRewardUnpaidAndForfeited, "0.003235");
});

test("validator rate is derived from pool, not invented", () => {
  const r = simulateEconomics({ transactionsPerDay: 100, feePerTransactionSnn: "0.0001" });
  assert.equal(r.validatorBreakEven[0].maximumFullyFundedRateSnnPerUnit, "0.000097");
  assert.equal(r.validatorBreakEven[1].maximumFullyFundedRateSnnPerUnit, "0.0000097");
  assert.equal(r.validatorBreakEven[2].maximumFullyFundedRateSnnPerUnit, "0.00000097");
});

test("scenario matrix contains nine combinations", () => {
  assert.equal(runMatrix().length, 9);
});

test("rejects precision beyond current six decimals", () => {
  assert.throws(() => simulateEconomics({
    transactionsPerDay: 1,
    feePerTransactionSnn: "0.000000001"
  }));
});
