import { test } from "node:test";
import assert from "node:assert/strict";
import { PeerPool } from "../mining/peer-pool.js";

test("peer pool failover and validation", async () => {
  const job = { jobId: "a".repeat(64), chainId: "c", height: 2, parentHash: "p".repeat(64), expiresAt: Date.now() + 60000 };
  let calls = 0;
  const pool = new PeerPool({
    peers: ["p1", "p2"],
    chainId: "c",
    knownTip: { height: 1, hash: "p".repeat(64) },
    fetchWorkFn: async (peer) => {
      calls++;
      if (peer === "p1") throw new Error("down");
      return job;
    },
  });
  const got = await pool.fetchWork();
  assert.equal(got.jobId, job.jobId);
  assert.ok(calls >= 2);
});

test("rejects conflicting job", async () => {
  const job1 = { jobId: "a".repeat(64), chainId: "c", height: 2, parentHash: "p".repeat(64), target: "t1", merkleRoot: "m", expiresAt: Date.now() + 60000 };
  const job2 = { jobId: "b".repeat(64), chainId: "c", height: 2, parentHash: "p".repeat(64), target: "t2", merkleRoot: "m", expiresAt: Date.now() + 60000 };
  const pool = new PeerPool({
    peers: ["p1"],
    chainId: "c",
    knownTip: { height: 1, hash: "p".repeat(64) },
    fetchWorkFn: async () => job1,
  });
  await pool.fetchWork();
  // second fetch returns conflicting job
  pool.fetchWorkFn = async () => job2;
  await assert.rejects(() => pool.fetchWork(), /conflicting/);
});

test("duplicate identical accepted", async () => {
  const job = { jobId: "a".repeat(64), chainId: "c", height: 2, parentHash: "p".repeat(64), expiresAt: Date.now() + 60000 };
  const pool = new PeerPool({
    peers: ["p1"],
    chainId: "c",
    knownTip: { height: 1, hash: "p".repeat(64) },
    fetchWorkFn: async () => job,
  });
  const g1 = await pool.fetchWork();
  const g2 = await pool.fetchWork();
  assert.equal(g1.jobId, g2.jobId);
});
