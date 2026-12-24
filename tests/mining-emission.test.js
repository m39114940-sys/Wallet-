import { test } from "node:test";
import assert from "node:assert/strict";
import { miningRewardAt, miningBudgetSpent, miningBudgetRemaining, DEFAULT_MINING_PARAMS, MICRO_SNN_PER_SNN } from "../econ/mining-emission.js";

const SNN = MICRO_SNN_PER_SNN;

test("period 0 reward is 100 SNN", () => {
  assert.equal(miningRewardAt(0n), 100n * SNN);
  assert.equal(miningRewardAt(299999n), 100n * SNN);
});

test("halving periods", () => {
  assert.equal(miningRewardAt(300000n), 50n * SNN);
  assert.equal(miningRewardAt(600000n), 25n * SNN);
  assert.equal(miningRewardAt(2100000n), (100n * SNN) / 128n);
});

test("period 8 tail reward 0.390625 SNN", () => {
  assert.equal(miningRewardAt(2400000n), 390625n);
});

test("budget exhausted after 3000000 blocks", () => {
  assert.equal(miningRewardAt(3000000n), 0n);
  assert.equal(miningBudgetSpent(3000000n), 60_000_000n * SNN);
  assert.equal(miningBudgetRemaining(3000000n), 0n);
});

test("no float: all bigint", () => {
  const r = miningRewardAt(100n);
  assert.equal(typeof r, "bigint");
});
