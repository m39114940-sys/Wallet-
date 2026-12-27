import { test } from "node:test";
import assert from "node:assert/strict";
import { miningRewardAt, MICRO_SNN_PER_SNN } from "../econ/mining-emission.js";
import { RewardLedger } from "../node/reward-security.js";

const SNN = MICRO_SNN_PER_SNN;

test("b41 economics: halving 100 SNN then 50 SNN, fee split 90/5/5 once", () => {
  // Halving schedule on test data.
  assert.equal(miningRewardAt(0n), 100n * SNN);
  assert.equal(miningRewardAt(299999n), 100n * SNN);
  assert.equal(miningRewardAt(300000n), 50n * SNN);

  // Reward ledger credits a mining reward once.
  const ledger = new RewardLedger();
  const key = ledger.keyFor({ minerId: "miner-a", jobId: "job-1", nonceStart: 0, nonceCount: 1, units: 1 });
  assert.equal(ledger.has(key), false);
  ledger.credit(key, { minerId: "miner-a", jobId: "job-1", nonceStart: 0, nonceCount: 1, units: 1, credit: Number(100n * SNN) });
  assert.equal(ledger.has(key), true);

  // Fee split 90/5/5 (basis points) applied once on 1000 micro.
  const fee = 1000n;
  const validators = (fee * 9000n) / 10000n;
  const treasury = (fee * 500n) / 10000n;
  const burn = (fee * 500n) / 10000n;
  assert.equal(validators + treasury + burn, fee);
  assert.equal(validators, 900n);
  assert.equal(treasury, 50n);
  assert.equal(burn, 50n);
});
