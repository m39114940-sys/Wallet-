import { test } from "node:test";
import assert from "node:assert/strict";
import { miningRewardAt, miningBudgetSpent, miningBudgetRemaining, DEFAULT_MINING_PARAMS, MICRO_SNN_PER_SNN } from "../econ/mining-emission.js";
import { ECON_MAX_SUPPLY_MICRO, ECON_MINING_BUDGET_MICRO, ECON_HALVING_BLOCKS, ECON_INITIAL_REWARD_MICRO, ECON_FEE_SPLIT_VALIDATORS_BPS, ECON_FEE_SPLIT_TREASURY_BPS, ECON_FEE_SPLIT_BURN_BPS } from "../chain/ledger-invariants.js";

const SNN = MICRO_SNN_PER_SNN;

test("B118 economy: halving boundaries at 300000 and 600000", () => {
  assert.equal(miningRewardAt(299999n), 100n * SNN);
  assert.equal(miningRewardAt(300000n), 50n * SNN);
  assert.equal(miningRewardAt(599999n), 50n * SNN);
  assert.equal(miningRewardAt(600000n), 25n * SNN);
  assert.equal(ECON_HALVING_BLOCKS, 300000);
  assert.equal(ECON_INITIAL_REWARD_MICRO, 100n * SNN);
});

test("B118 economy: fee split 90/5/5", () => {
  assert.equal(ECON_FEE_SPLIT_VALIDATORS_BPS, 9000);
  assert.equal(ECON_FEE_SPLIT_TREASURY_BPS, 500);
  assert.equal(ECON_FEE_SPLIT_BURN_BPS, 500);
  assert.equal(ECON_FEE_SPLIT_VALIDATORS_BPS + ECON_FEE_SPLIT_TREASURY_BPS + ECON_FEE_SPLIT_BURN_BPS, 10000);
});

test("B118 economy: 100M cap and 60M budget", () => {
  assert.equal(ECON_MAX_SUPPLY_MICRO, 100_000_000n * SNN);
  assert.equal(ECON_MINING_BUDGET_MICRO, 60_000_000n * SNN);
  assert.equal(miningBudgetSpent(3000000n), 60_000_000n * SNN);
  assert.equal(miningBudgetRemaining(3000000n), 0n);
});
