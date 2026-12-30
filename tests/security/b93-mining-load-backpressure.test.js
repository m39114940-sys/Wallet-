import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningPeerQuota, MiningShareQueue, MiningMessageValidator } from "../../node/reward-security.js";
import { BoundedQueue } from "../../node/p2p-abuse-limits.js";

test("B93: single-peer flood is rejected by quota", () => {
  const q = new MiningPeerQuota({ messagesPerSec: 2, jobsPerPeer: 100, sharesPerJob: 100, cooldownMs: 5 });
  assert.equal(q.checkMessage("peer1").ok, true);
  assert.equal(q.checkMessage("peer1").ok, true);
  const r = q.checkMessage("peer1");
  assert.equal(r.ok, false);
  assert.match(r.code, /QUOTA|COOLDOWN/);
});

test("B93: cooldown resets after time", () => {
  let now = 0;
  const q = new MiningPeerQuota({ messagesPerSec: 1, jobsPerPeer: 100, sharesPerJob: 100, cooldownMs: 10, now: () => now });
  assert.equal(q.checkMessage("p").ok, true);
  const r = q.checkMessage("p");
  assert.equal(r.ok, false);
  now = 2000;
  assert.equal(q.checkMessage("p").ok, true);
});

test("B93: share queue full rejects", () => {
  const q = new MiningShareQueue({ capacity: 1 });
  q.submit("a");
  assert.throws(() => q.submit("b"), (e) => e.code === "MINING_BACKPRESSURE_QUEUE_FULL");
});

test("B93: bounded queue full rejects", () => {
  const q = new BoundedQueue({ maxLength: 1, maxConcurrent: 1 });
  let resolveTask;
  const deferred = new Promise((r) => { resolveTask = r; });
  const p = q.submit(() => deferred);
  q.submit(() => {}); // fills the single waiting slot
  assert.throws(() => q.submit(() => {}), (e) => e.code === "P2P_QUEUE_FULL");
  resolveTask();
  return p;
});

test("B93: large payload rejected before parsing", () => {
  const v = new MiningMessageValidator();
  const big = "x".repeat(70 * 1024);
  assert.throws(() => v.cheapCheck({ type: "x", blob: big }, "peer"), (e) => e.code === "MINING_MSG_TOO_LARGE");
});

test("B93: many peers respect global-ish per-peer limits", () => {
  const q = new MiningPeerQuota({ messagesPerSec: 1, jobsPerPeer: 1, sharesPerJob: 1, cooldownMs: 5 });
  // 5 peers each one message ok
  for (let i = 0; i < 5; i++) assert.equal(q.checkMessage("p" + i).ok, true);
  // second message from each rejected
  for (let i = 0; i < 5; i++) assert.equal(q.checkMessage("p" + i).ok, false);
});

test("B93: normal operation no extra rejection", () => {
  const q = new MiningPeerQuota({ messagesPerSec: 10, jobsPerPeer: 10, sharesPerJob: 10, cooldownMs: 5 });
  for (let i = 0; i < 5; i++) assert.equal(q.checkMessage("p").ok, true);
  assert.equal(q.checkMessage("p").ok, true);
});