import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateUnifiedFee, congestionBpsFromUsage } from "../econ/unified-fees.js";

test("congestion is derived deterministically and capped at 10000 bps", () => {
  assert.equal(congestionBpsFromUsage({ gasUsed: 0n, gasTarget: 100n }), 0n);
  assert.equal(congestionBpsFromUsage({ gasUsed: 50n, gasTarget: 100n }), 5000n);
  assert.equal(congestionBpsFromUsage({ gasUsed: 200n, gasTarget: 100n }), 10000n);
  assert.throws(() => congestionBpsFromUsage({ gasUsed: 1n, gasTarget: 0n }));
});

test("resource use, congestion and priority all contribute to one fee", () => {
  const result = calculateUnifiedFee({
    resourceUnits: 100n,
    basePricePerUnitMicro: 2n,
    congestionBps: 5000n,
    priorityPricePerUnitMicro: 1n,
    minFeeMicro: 0n,
    maxFeeMicro: 1000n,
  });
  assert.equal(result.resourceFee, 300n);
  assert.equal(result.priorityFee, 100n);
  assert.equal(result.totalFee, 400n);
  assert.equal(result.capped, false);
});

test("rounds resource fee up using integer arithmetic", () => {
  const result = calculateUnifiedFee({
    resourceUnits: 1n,
    basePricePerUnitMicro: 1n,
    congestionBps: 1n,
    maxFeeMicro: 10n,
  });
  assert.equal(result.resourceFee, 2n);
});

test("applies minimum and maximum fee bounds", () => {
  const minimum = calculateUnifiedFee({
    resourceUnits: 0n,
    basePricePerUnitMicro: 0n,
    congestionBps: 0n,
    minFeeMicro: 5n,
    maxFeeMicro: 10n,
  });
  assert.equal(minimum.totalFee, 5n);
  assert.equal(minimum.capped, true);

  const maximum = calculateUnifiedFee({
    resourceUnits: 100n,
    basePricePerUnitMicro: 10n,
    congestionBps: 10000n,
    priorityPricePerUnitMicro: 10n,
    minFeeMicro: 0n,
    maxFeeMicro: 100n,
  });
  assert.equal(maximum.totalFee, 100n);
  assert.equal(maximum.capped, true);
});

test("rejects invalid inputs and inconsistent bounds", () => {
  assert.throws(() => calculateUnifiedFee({
    resourceUnits: -1n,
    basePricePerUnitMicro: 1n,
    congestionBps: 0n,
    maxFeeMicro: 10n,
  }));
  assert.throws(() => calculateUnifiedFee({
    resourceUnits: 1n,
    basePricePerUnitMicro: 1n,
    congestionBps: 10001n,
    maxFeeMicro: 10n,
  }));
  assert.throws(() => calculateUnifiedFee({
    resourceUnits: 1n,
    basePricePerUnitMicro: 1n,
    congestionBps: 0n,
    minFeeMicro: 11n,
    maxFeeMicro: 10n,
  }));
});
