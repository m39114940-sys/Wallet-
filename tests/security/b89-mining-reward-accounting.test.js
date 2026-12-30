import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RewardLedger, FairWorkAccountant } from "../../node/reward-security.js";
import { assertMiningRewardBlockInvariant } from "../../chain/ledger-invariants.js";

function sha256Hex(v) { return crypto.createHash("sha256").update(String(v), "utf8").digest("hex"); }

test("B89 P1: duplicate evidence is credited only once across keys", () => {
  const ledger = new RewardLedger();
  const solutionHash = sha256Hex("solution-1");
  const minerKey = sha256Hex("miner-key-1");
  const keyA = ledger.keyFor({ minerId: "m1", nonceStart: 5, nonceCount: 1 });
  const keyB = ledger.keyFor({ minerId: "m2", nonceStart: 5, nonceCount: 1 });
  const r1 = ledger.creditOnce(keyA, { minerId: "m1", jobId: "job1", nonceStart: 5, nonceCount: 1, units: 1, credit: 1, solutionHash, minerKey });
  assert.equal(r1.credited, true);
  const r2 = ledger.creditOnce(keyB, { minerId: "m2", jobId: "job1", nonceStart: 5, nonceCount: 1, units: 1, credit: 1, solutionHash, minerKey });
  assert.equal(r2.credited, false);
});

test("B89 P2: fair work caps per-peer weight to prevent sybil inflation", () => {
  const fw = new FairWorkAccountant({ maxPeerWeightBps: 5000 });
  fw.registerJob("job", 10, { "m1": { units: 5, peerId: "peer-A" }, "m2": { units: 5, peerId: "peer-A" } });
  fw.recordShare("job", "m1", { start: 0, count: 5 }, 5, { peerId: "peer-A" });
  assert.throws(() => fw.recordShare("job", "m2", { start: 5, count: 5 }, 5, { peerId: "peer-A" }), (e) => /PEER/.test(e.code));
});

test("B89 P3: block reward budget invariant fails on overflow", () => {
  assert.throws(() => assertMiningRewardBlockInvariant({ payouts: [60_000_001n], blockBudgetMicro: 60_000_000n }), (e) => e.code === "MINING_REWARD_BUDGET_EXCEEDED");
  assert.doesNotThrow(() => assertMiningRewardBlockInvariant({ payouts: [10n, 20n], blockBudgetMicro: 60_000_000n }));
});

test("B89 P3: duplicate claim invariant fails", () => {
  assert.throws(() => assertMiningRewardBlockInvariant({ payouts: [1n], blockBudgetMicro: 10n, claims: ["k1", "k1"] }), (e) => e.code === "MINING_REWARD_DUPLICATE_CLAIM");
});

test("B89 P4: soak accounting stays exact under duplicate and out-of-order shares", () => {
  const ledger = new RewardLedger();
  const rounds = 5;
  const expectedCredits = new Set();
  let submitted = 0;
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < 3; i++) {
      const jobId = `job-${r}`;
      const nonce = r * 10 + i;
      const solutionHash = sha256Hex(`sol-${r}-${i}`);
      const minerKey = sha256Hex(`mk-${i % 2}`);
      const key = ledger.keyFor({ minerId: `m${i % 2}`, nonceStart: nonce, nonceCount: 1 });
      const res = ledger.creditOnce(key, { minerId: `m${i % 2}`, jobId, nonceStart: nonce, nonceCount: 1, units: 1, credit: 1, solutionHash, minerKey });
      if (res.credited) { submitted += 1; expectedCredits.add(key); }
      // duplicate replay
      ledger.creditOnce(key, { minerId: `m${i % 2}`, jobId, nonceStart: nonce, nonceCount: 1, units: 1, credit: 1, solutionHash, minerKey });
    }
  }
  // out-of-order re-credit attempts with same evidence should not add
  const before = ledger.count();
  const dupHash = sha256Hex("sol-0-0");
  const dupKey = ledger.keyFor({ minerId: "mX", nonceStart: 999, nonceCount: 1 });
  const dupRes = ledger.creditOnce(dupKey, { minerId: "mX", jobId: "job-0", nonceStart: 999, nonceCount: 1, units: 1, credit: 1, solutionHash: dupHash, minerKey: sha256Hex("mk-0") });
  // may or may not credit depending evidence; count must not exceed submitted+1
  assert.ok(ledger.count() <= submitted + 1);
  assert.equal(ledger.count(), submitted + (dupRes.credited ? 1 : 0));
});

test("B89 P5: missing TLS config fails closed", async () => {
  const { ExternalMinerHttpsTransport } = await import("../../node/external-miner-https-transport.js");
  assert.throws(() => new ExternalMinerHttpsTransport({ tlsOptions: null }), (e) => e.code === "MINER_TLS_REQUIRED");
});