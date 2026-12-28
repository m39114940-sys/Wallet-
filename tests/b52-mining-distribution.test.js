import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";

test("B52: announce dedupes by messageId across peers", () => {
  const d = new MiningDistributor({ fanout: 2, peerPoolSize: 8 });
  d.addPeer("b"); d.addPeer("c");
  const msg = { type: "WORK_ANNOUNCE", jobId: "j1", messageId: "m1", hopCount: 0, height: 1, parentHash: "p".repeat(64) };
  const first = d.announce(msg, { originPeerId: "a" });
  assert.equal(first.duplicate, false);
  assert.ok(first.targets.length <= 2);
  const second = d.announce(msg, { originPeerId: "a" });
  assert.equal(second.duplicate, true);
  assert.deepEqual(second.targets, []);
});

test("B52: same solution twice is deduped and peer penalized", () => {
  const d = new MiningDistributor({ fanout: 2, peerPoolSize: 8 });
  assert.equal(d.recordSolution("sol-1"), true);
  assert.equal(d.recordSolution("sol-1", "peer-bad"), false);
  assert.ok(d.score("peer-bad") < 0);
});

test("B52: invalid share peer is blocked after threshold", () => {
  const d = new MiningDistributor({ fanout: 2, peerPoolSize: 8, blockDurationMs: 1000 });
  for (let i = 0; i < 10; i++) d.penalizePeer("bad-peer", "bad-target");
  assert.equal(d.isBlocked("bad-peer"), true);
});

test("B52: blocked peer unblocks after duration", async () => {
  const d = new MiningDistributor({ fanout: 2, peerPoolSize: 8, blockDurationMs: 10 });
  for (let i = 0; i < 10; i++) d.penalizePeer("bad-peer2", "bad-hash");
  assert.equal(d.isBlocked("bad-peer2"), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(d.isBlocked("bad-peer2"), false);
});

test("B52: independent distributors converge on same accepted set", () => {
  const mk = () => { const d = new MiningDistributor({ fanout: 2, peerPoolSize: 8 }); d.addPeer("x"); d.addPeer("y"); return d; };
  const a = mk(); const b = mk(); const c = mk();
  const msg = { type: "WORK_ANNOUNCE", jobId: "j2", messageId: "m2", hopCount: 0, height: 1, parentHash: "p".repeat(64) };
  a.announce(msg); b.announce(msg); c.announce(msg);
  assert.equal(a.jobs.has("j2"), true);
  assert.equal(b.jobs.has("j2"), true);
  assert.equal(c.jobs.has("j2"), true);
  // Each independent node records the solution locally; cross-node dedupe
  // requires a shared submission store (see RewardClaimStore / submissionStore).
  assert.equal(a.recordSolution("s2"), true);
  assert.equal(b.recordSolution("s2"), true);
  assert.equal(c.recordSolution("s2"), true);
});