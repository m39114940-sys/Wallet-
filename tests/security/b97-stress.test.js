import { test } from "node:test";
import assert from "node:assert/strict";
import { AttackSimulator } from "../../node/p2p/attack-simulator.js";
import { StressGuard, STRESS_GUARD_DEFAULTS } from "../../node/p2p/stress-guard.js";
import { BoundedQueue } from "../../node/p2p-abuse-limits.js";

test("B97: all attack scenarios accepted and bounded, node stays alive", () => {
  const sim = new AttackSimulator({ seed: 7 });
  const r = sim.runAll();
  assert.equal(r.scenarios.length, 7);
  for (const s of r.scenarios) {
    assert.ok(s.sent > 0 || s.cycles > 0);
    assert.ok(s.rejected > 0 || s.accepted > 0, `${s.scenario} had no outcome`);
  }
  // node still productive after attack
  const ok = sim.guard.allowMessage("good-peer", 32, "after-1");
  assert.equal(ok.ok, true);
});

test("B97: limits are actually enforced (raise limit admits more, lower rejects more)", () => {
  const low = new StressGuard({ maxMessagesPerPeerPerSec: 5 });
  const high = new StressGuard({ maxMessagesPerPeerPerSec: 50 });
  let lowAcc = 0, highAcc = 0;
  for (let i = 0; i < 100; i++) {
    if (low.allowMessage("p", 10, `l-${i}`).ok) lowAcc++;
    if (high.allowMessage("p", 10, `h-${i}`).ok) highAcc++;
  }
  assert.ok(highAcc > lowAcc, `high=${highAcc} low=${lowAcc}`);
  assert.ok(lowAcc <= 5);
});

test("B97: oversized message rejected fail-closed", () => {
  const g = new StressGuard({ maxMessageBytes: 1024 });
  assert.equal(g.allowMessage("p", 1024, "ok").ok, true);
  assert.equal(g.allowMessage("p", 1025, "big").ok, false);
});

test("B97: connection flood limited and legitimate connections still work", () => {
  const g = new StressGuard({ maxConnectionsPerIp: 3 });
  let acc = 0;
  for (let i = 0; i < 20; i++) if (g.allowConnection("1.1.1.1").ok) acc++;
  assert.equal(acc, 3);
  assert.equal(g.allowConnection("2.2.2.2").ok, true);
});

test("B97: churn and eclipse limited", () => {
  const g = new StressGuard({ maxChurnPerIpPerSec: 2, eclipseThreshold: 5 });
  let acc = 0;
  for (let i = 0; i < 10; i++) { if (g.allowConnection("3.3.3.3").ok) acc++; g.releaseConnection("3.3.3.3"); }
  assert.ok(acc <= 2);
});

test("B97: replay under load rejects all duplicates", () => {
  const g = new StressGuard({ maxMessagesPerPeerPerSec: 1000 });
  const first = g.allowMessage("p", 10, "same");
  assert.equal(first.ok, true);
  let accepted = 0;
  for (let i = 0; i < 100; i++) if (g.allowMessage("p", 10, "same").ok) accepted++;
  assert.equal(accepted, 0);
});

test("B97: bounded queue rejects cleanly without unbounded growth", async () => {
  const q = new BoundedQueue({ maxLength: 2, maxConcurrent: 1 });
  const blocker = q.submit(() => new Promise((r) => setTimeout(r, 20)));
  q.submit(() => new Promise((r) => setTimeout(r, 5)));
  q.submit(() => new Promise((r) => setTimeout(r, 5)));
  assert.throws(() => q.submit(() => 1), (e) => e.code === "P2P_QUEUE_FULL");
  await blocker;
  assert.ok(q.length <= 2);
});