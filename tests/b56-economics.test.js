import { test } from "node:test";
import assert from "node:assert/strict";
import { ECON_MAX_SUPPLY } from "../chain/core.js";
import { miningRewardAt, miningBudgetSpent, DEFAULT_MINING_PARAMS } from "../econ/mining-emission.js";
import { MAINNET_TOKENOMICS_V1 } from "../econ/mainnet-tokenomics-v1.js";
import { RewardClaimStore } from "../node/reward-claim-store.js";

const MICRO = 1_000_000n;

test("B56 economics: halving boundary 299999 -> 100 SNN, 300000 -> 50 SNN", () => {
  const before = miningRewardAt(299999n, DEFAULT_MINING_PARAMS);
  const at = miningRewardAt(300000n, DEFAULT_MINING_PARAMS);
  assert.equal(before, 100n * MICRO);
  assert.equal(at, 50n * MICRO);
});

test("B56 economics: total distribution equals ECON_MAX_SUPPLY", () => {
  const d = MAINNET_TOKENOMICS_V1.distribution;
  const total = d.reserve + d.founder + d.faucet + d.miningBudget + d.community;
  assert.equal(total, ECON_MAX_SUPPLY);
  assert.equal(MAINNET_TOKENOMICS_V1.maxSupplyMicro, ECON_MAX_SUPPLY);
});

test("B56 economics: mining budget never exceeds 60,000,000 SNN", () => {
  const spent = miningBudgetSpent(3_000_000n, DEFAULT_MINING_PARAMS);
  assert.equal(spent, 60_000_000n * MICRO);
  assert.ok(spent <= 60_000_000n * MICRO);
});

test("B56 economics: concurrent claims credit exactly once", async () => {
  const store = new RewardClaimStore({ filePath: null, maxPerMinute: 1000 });
  const verify = async () => true;
  const sig = "aa".repeat(32);
  const pk = "bb".repeat(32);
  const identity = (await import("../node/reward-claim-store.js")).identityFromPublicKey(pk);
  const calls = Array.from({ length: 5 }, () =>
    store.recordClaim({ identity, height: 10, blockHash: "blockhash", peerId: "peer", publicKey: pk, signature: sig, chainId: "c", message: "m", verifyHybrid: verify })
  );
  const results = await Promise.allSettled(calls);
  const fulfilled = results.filter(r => r.status === "fulfilled").length;
  const rejected = results.filter(r => r.status === "rejected").length;
  assert.equal(fulfilled, 1);
  assert.equal(rejected, 4);
  assert.equal(store.claims.size, 1);
});
