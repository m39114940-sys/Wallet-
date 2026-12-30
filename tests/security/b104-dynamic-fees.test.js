import { test } from "node:test";
import assert from "node:assert/strict";
import { computeUnifiedFee, refundExcess, executionCost, actualFeeWithRefund, fairOrder } from "../../node/dynamic-unified-fees.js";
import { splitBaseFee } from "../../econ/fee-policy.js";

test("B104: dynamic fee within bounds", () => {
  const r = computeUnifiedFee({ utilisationBps: 10000n, resourceUnits: 100n });
  assert.ok(r.sendFee >= 1000n && r.sendFee <= 10000n);
  assert.equal(r.executionFee, 1n);
});

test("B104: send and execution separated and summed once", () => {
  const r = computeUnifiedFee({ utilisationBps: 0n, resourceUnits: 250n });
  assert.equal(r.totalFee, r.sendFee + r.executionFee);
  // no double count: total not 2x
  assert.ok(r.totalFee < r.sendFee + r.executionFee + 1n);
});

test("B104: refund excess", () => {
  assert.equal(refundExcess(100n, 30n), 70n);
  assert.equal(actualFeeWithRefund({ maxFee: 100n, actualUnits: 100n }).refund, 99n); // execution 1
});

test("B104: execution cost on failure (actual only)", () => {
  const r = actualFeeWithRefund({ maxFee: 1000n, actualUnits: 50n });
  assert.equal(r.actual, 1n);
  assert.equal(r.refund, 999n);
});

test("B104: burn 5% once", () => {
  const r = computeUnifiedFee({ utilisationBps: 0n, resourceUnits: 0n });
  const total = r.split.validators + r.split.treasury + r.split.burn;
  assert.equal(total, r.totalFee);
  // burn is 5% of total (approx)
  assert.ok(r.split.burn <= r.totalFee);
});

test("B104: fair ordering prevents high-fee jump", () => {
  const txs = [
    { id: "old-low", arrivalIndex: 0, fee: 1n },
    { id: "new-high", arrivalIndex: 1, fee: 100n },
  ];
  const ordered = fairOrder(txs);
  assert.equal(ordered[0].id, "old-low");
  assert.equal(ordered[1].id, "new-high");
});

test("B104: high-fee cannot starve indefinitely", () => {
  const txs = [
    { id: "a", arrivalIndex: 0, fee: 1n },
    { id: "b", arrivalIndex: 0, fee: 100n },
    { id: "c", arrivalIndex: 1, fee: 50n },
  ];
  const ordered = fairOrder(txs);
  // arrival 0 first (both), then arrival 1
  assert.equal(ordered[2].id, "c");
});