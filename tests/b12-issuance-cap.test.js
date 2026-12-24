import { test } from "node:test";
import assert from "node:assert/strict";
import { miningRewardAt, miningBudgetSpent, miningBudgetRemaining, DEFAULT_MINING_PARAMS, MICRO_SNN_PER_SNN } from "../econ/mining-emission.js";
import { ECON_MAX_SUPPLY } from "../chain/core.js";

test("issuance stops at budget and never exceeds cap", () => {
  const SNN = MICRO_SNN_PER_SNN;
  let total = 0n;
  for (let h = 0; h < 3_000_001; h++) {
    total += miningRewardAt(BigInt(h));
    assert.ok(total <= 60_000_000n * SNN, `exceeded mining budget at height ${h}`);
  }
  assert.equal(miningRewardAt(3_000_000n), 0n);
  assert.equal(miningBudgetRemaining(3_000_000n), 0n);
  // total supply cap sanity: mining budget <= max supply
  assert.ok(60_000_000n * SNN <= ECON_MAX_SUPPLY);
});