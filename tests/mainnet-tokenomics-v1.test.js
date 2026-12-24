import { test } from "node:test";
import assert from "node:assert/strict";
import { MAINNET_TOKENOMICS_V1, validateDistribution, founderVestedAmount } from "../econ/mainnet-tokenomics-v1.js";

test("distribution sums to 100M", () => {
  assert.doesNotThrow(() => validateDistribution());
  const d = MAINNET_TOKENOMICS_V1.distribution;
  assert.equal(d.reserve + d.founder + d.faucet + d.miningBudget + d.community, MAINNET_TOKENOMICS_V1.maxSupplyMicro);
});

test("founder vesting respects months", () => {
  const total = 1_000_000n * 1_000_000n;
  assert.equal(founderVestedAmount(total, 0), 0n);
  assert.equal(founderVestedAmount(total, 11), 0n);
  assert.equal(founderVestedAmount(total, 12), total / 4n);
  assert.equal(founderVestedAmount(total, 48), total);
});
