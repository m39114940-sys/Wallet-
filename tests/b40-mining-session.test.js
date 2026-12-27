import { test } from "node:test";
import assert from "node:assert/strict";
import { generateMinerKey } from "../mining/identity.js";
import { MiningSession } from "../mining/session.js";

test("session pause/resume preserves progress", async () => {
  const identity = await generateMinerKey();
  const job = { jobId: "0".repeat(64), chainId: "c", height: 1, parentHash: "1".repeat(64), merkleRoot: "2".repeat(64), timestamp: 1, target: (1n << 255n).toString(16), expiresAt: Date.now() + 60000, issuedAt: Date.now() };
  const session = new MiningSession({ identity, workSource: async () => job, submitShare: async (s) => ({ ok: true }) });
  await session.requestWork();
  session.pause();
  const cp = session.checkpoint();
  assert.ok(cp.nonceRange);
  session.resume(cp);
  assert.equal(session.state, "running");
  assert.ok(session.range);
});

test("session runOnce with easy target finds share", async () => {
  const identity = await generateMinerKey();
  const job = { jobId: "0".repeat(64), chainId: "c", height: 1, parentHash: "1".repeat(64), merkleRoot: "2".repeat(64), timestamp: 1, target: (1n << 255n).toString(16), expiresAt: Date.now() + 60000, issuedAt: Date.now() };
  const shares = [];
  const session = new MiningSession({ identity, workSource: async () => job, submitShare: async (s) => { shares.push(s); return { ok: true }; } });
  const share = await session.runOnce();
  assert.ok(share);
  assert.equal(share.jobId, job.jobId);
  assert.equal(shares.length, 1);
});
