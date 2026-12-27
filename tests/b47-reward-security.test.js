import { test } from "node:test";
import assert from "node:assert/strict";
import { RewardLedger, RewardAuditTrail, FairWorkAccountant, MiningShareQueue } from "../node/reward-security.js";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";

test("B47 reward: double claim is rejected", () => {
  const ledger = new RewardLedger();
  const key = ledger.keyFor({ minerId: "m1", nonceStart: 0, nonceCount: 2 });
  ledger.credit(key, { minerId: "m1", nonceStart: 0, nonceCount: 2 });
  assert.throws(() => ledger.credit(key, { minerId: "m1", nonceStart: 0, nonceCount: 2 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B47 reward: creditOnce reports duplicate", () => {
  const ledger = new RewardLedger();
  const key = ledger.keyFor({ minerId: "m2", nonceStart: 0, nonceCount: 1 });
  const first = ledger.creditOnce(key, { minerId: "m2", nonceStart: 0, nonceCount: 1 });
  const second = ledger.creditOnce(key, { minerId: "m2", nonceStart: 0, nonceCount: 1 });
  assert.equal(first.credited, true);
  assert.equal(second.credited, false);
});

test("B47 reward: audit trail detects tamper", () => {
  const trail = new RewardAuditTrail();
  trail.append({ jobId: "job1", minerKeyFingerprint: "fp", nonceRange: { start: 0, count: 1 } });
  const rec = { ...trail.read()[0], creditGiven: 999 };
  trail.records[0] = rec;
  assert.equal(trail.verify().ok, false);
});

test("B47 reward: fair accountant rejects over-share", () => {
  const accountant = new FairWorkAccountant();
  accountant.registerJob("job", 10, { m1: 1 });
  assert.throws(() => accountant.recordShare("job", "m1", { start: 0, count: 10 }, 10), (e) => e.code === "FAIR_WORK_OVER_SHARE");
});

test("B47 reward: blocked peer scoring", () => {
  const d = new MiningDistributor({ blockDurationMs: 1000 });
  d.addPeer("bad");
  for (let i = 0; i < 5; i++) d.penalizePeer("bad");
  assert.equal(d.isBlocked("bad"), true);
});

test("B47 reward: share queue backpressure", () => {
  const q = new MiningShareQueue({ capacity: 1 });
  q.submit({ id: 1 });
  assert.throws(() => q.submit({ id: 2 }), (e) => e.code === "MINING_BACKPRESSURE_QUEUE_FULL");
});

test("B47 reward: audit trail hash chain verifies", () => {
  const trail = new RewardAuditTrail();
  trail.append({ jobId: "job2", minerKeyFingerprint: "fp", nonceRange: { start: 0, count: 1 } });
  assert.equal(trail.verify().ok, true);
});
