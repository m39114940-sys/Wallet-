import { test } from "node:test";
import assert from "node:assert/strict";
import { splitBps, simulateScenario, buildIllustrativeMatrix } from "../scripts/simulate-miner-validator-economics.mjs";

test("basis-point split conserves every micro-SNN including rounding remainder", () => {
  for (let amount = 0n; amount < 5000n; amount += 7n) {
    const parts = splitBps(amount, [2125n, 6375n, 1000n, 500n]);
    assert.equal(parts.reduce((a, b) => a + b, 0n), amount);
    assert.ok(parts.every(x => x >= 0n));
  }
});

test("rejects fee allocation that changes the 85/10/5 total", () => {
  assert.throws(() => simulateScenario({
    monthlyTransactions: 1n, feeMicroSnn: 1n, minerFeeBps: 8500n, validatorFeeBps: 8500n,
    monthlyIssuanceBudget: 1n, minerReserveBps: 5000n,
  }), /8500/);
});

test("zero eligible validators defer their issuance rather than redirecting it", () => {
  const r = simulateScenario({
    monthlyTransactions: 10n, feeMicroSnn: 100n, minerFeeBps: 4250n, validatorFeeBps: 4250n,
    monthlyIssuanceBudget: 1000n, minerReserveBps: 5000n, eligibleValidatorFractionBps: 0n,
  });
  assert.equal(r.issuance.validatorPaid, 0n);
  assert.equal(r.issuance.validatorDeferredForNoEligibleSigners, 6000n);
  assert.equal(r.conservation.feePartsEqualTotal, true);
});

test("supply headroom caps issuance without exceeding either budget or headroom", () => {
  const r = simulateScenario({
    monthlyTransactions: 0n, feeMicroSnn: 0n, minerFeeBps: 0n, validatorFeeBps: 8500n,
    monthlyIssuanceBudget: 1000n, minerReserveBps: 5000n, supplyHeadroom: 2500n,
  });
  assert.equal(r.issuance.totalPaid, 2500n);
  assert.equal(r.conservation.issuancePaidWithinHeadroom, true);
  assert.equal(r.conservation.issuancePaidWithinSchedule, true);
});

test("illustrative matrix covers activity, fee and issuance splits and validator absence", () => {
  const rows = buildIllustrativeMatrix();
  assert.equal(rows.length, 225);
  assert.ok(rows.every(r => r.conservation.feePartsEqualTotal && r.conservation.issuancePaidWithinSchedule));
});
