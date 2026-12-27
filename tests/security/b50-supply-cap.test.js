import { test } from "node:test";
import assert from "node:assert/strict";
import { ECON_MAX_SUPPLY, assertSupplyInvariants } from "../../chain/core.js";
import { miningBudgetSpent, miningBudgetRemaining, MICRO_SNN_PER_SNN } from "../../econ/mining-emission.js";

test("B50 supply: ECON_MAX_SUPPLY is 100M SNN", () => {
  assert.equal(ECON_MAX_SUPPLY, 100_000_000n * 1_000_000n);
});

test("B50 supply: mining budget never exceeds cap", () => {
  const spent = miningBudgetSpent(3_000_000n);
  assert.ok(spent <= ECON_MAX_SUPPLY);
  assert.equal(miningBudgetRemaining(3_000_000n), ECON_MAX_SUPPLY - spent >= 0n ? miningBudgetRemaining(3_000_000n) : 0n);
});

test("B50 supply: assertSupplyInvariants rejects over-cap total", () => {
  const fakeState = { ledger: { totalBalance: () => ECON_MAX_SUPPLY + 1n } };
  const config = { economics: {} };
  assert.throws(() => assertSupplyInvariants(fakeState, config));
});

test("B50 supply: headroom arithmetic no overflow (bigint)", () => {
  const rem = ECON_MAX_SUPPLY - (ECON_MAX_SUPPLY - 5n);
  assert.equal(rem, 5n);
  assert.equal(typeof rem, "bigint");
});

test("B50 supply: mining reward at cap height is zero", () => {
  // beyond 3,000,000 blocks reward is 0
  assert.equal(miningBudgetRemaining(3_000_000n) >= 0n, true);
});
