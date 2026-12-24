import { test } from "node:test";
import assert from "node:assert/strict";
import { sendFeeFor, executionFeeFor, splitBaseFee, DEFAULT_FEES_V11, MICRO_SNN_PER_SNN } from "../econ/fees-v11.js";

test("sendFeeFor within bounds", () => {
  assert.equal(sendFeeFor(0n), 1000n);
  assert.equal(sendFeeFor(10000n), 10000n);
});

test("executionFeeFor per 100 units", () => {
  assert.equal(executionFeeFor(0n), 0n);
  assert.equal(executionFeeFor(100n), 1n);
  assert.equal(executionFeeFor(101n), 2n);
  assert.equal(executionFeeFor(250n), 3n);
});

test("splitBaseFee sums exactly", () => {
  const f = 10000n;
  const s = splitBaseFee(f);
  assert.equal(s.validators + s.treasury + s.burn, f);
  assert.equal(s.validators, 9000n);
  assert.equal(s.treasury, 500n);
  assert.equal(s.burn, 500n);
});

test("splitBaseFee 90/5/5", () => {
  const f = 12345n;
  const s = splitBaseFee(f);
  assert.equal(s.validators + s.treasury + s.burn, f);
});
