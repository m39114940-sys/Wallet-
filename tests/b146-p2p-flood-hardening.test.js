import { test } from "node:test";
import assert from "node:assert/strict";
import { P2PInboundQueue, P2PInflightLimiter } from "../node/p2p-abuse-limits.js";
import { createSecurityPipeline } from "../node/security-pipeline.js";
import { MiningShareService } from "../node/p2p/mining-share-protocol.js";
import { offenseCodeForViolation } from "../node/peer-reputation.js";

test("B146 inbound queue overflows per peer and caps buffered bytes", () => {
  const q = new P2PInboundQueue({ maxPendingPerPeer: 2, maxPendingGlobal: 10, maxBufferedBytesPerPeer: 100 });
  assert.equal(q.enqueue("peerA", 10).ok, true);
  assert.equal(q.enqueue("peerA", 10).ok, true);
  const r = q.enqueue("peerA", 10);
  assert.equal(r.ok, false);
  assert.equal(r.code, "P2P_QUEUE_OVERFLOW");
  const q2 = new P2PInboundQueue({ maxPendingPerPeer: 10, maxPendingGlobal: 10, maxBufferedBytesPerPeer: 15 });
  assert.equal(q2.enqueue("peerB", 10).ok, true);
  const r2 = q2.enqueue("peerB", 10);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, "P2P_QUEUE_OVERFLOW");
});

test("B146 inbound queue global cap fails closed", () => {
  const q = new P2PInboundQueue({ maxPendingPerPeer: 10, maxPendingGlobal: 2, maxBufferedBytesPerPeer: 1000 });
  assert.equal(q.enqueue("a", 1).ok, true);
  assert.equal(q.enqueue("b", 1).ok, true);
  const r = q.enqueue("c", 1);
  assert.equal(r.ok, false);
  assert.equal(r.code, "P2P_QUEUE_OVERFLOW");
});

test("B146 inbound queue release frees slot", () => {
  const q = new P2PInboundQueue({ maxPendingPerPeer: 1, maxPendingGlobal: 10, maxBufferedBytesPerPeer: 1000 });
  const a = q.enqueue("p", 1);
  assert.equal(a.ok, true);
  assert.equal(q.enqueue("p", 1).ok, false);
  a.release();
  assert.equal(q.enqueue("p", 1).ok, true);
});

test("B146 inflight limiter rejects per peer and releases", () => {
  const l = new P2PInflightLimiter({ maxPerPeer: 1, maxGlobal: 10 });
  const a = l.acquire("peerX");
  assert.equal(a.ok, true);
  const b = l.acquire("peerX");
  assert.equal(b.ok, false);
  assert.equal(b.code, "P2P_PEER_INFLIGHT_LIMIT");
  a.release();
  const c = l.acquire("peerX");
  assert.equal(c.ok, true);
  c.release();
});

test("B146 inflight limiter global cap", () => {
  const l = new P2PInflightLimiter({ maxPerPeer: 10, maxGlobal: 1 });
  assert.equal(l.acquire("a").ok, true);
  const r = l.acquire("b");
  assert.equal(r.ok, false);
  assert.equal(r.code, "P2P_PEER_INFLIGHT_LIMIT");
});

test("B146 security pipeline inflight bound", async () => {
  const sp = createSecurityPipeline({ maxInflight: 1, maxInflightPerPeer: 1 });
  let resolveFirst = null;
  const firstPromise = sp.run({ peerId: "p" }, async () => {
    await new Promise((res) => { resolveFirst = res; });
    return "first";
  });
  // yield to let first handler start
  await new Promise((res) => setTimeout(res, 0));
  const second = await sp.run({ peerId: "p" }, async () => "second").catch((e) => e);
  assert.ok(second instanceof Error);
  assert.equal(second.code, "P2P_PEER_INFLIGHT_LIMIT");
  if (typeof resolveFirst === "function") resolveFirst();
  assert.equal(await firstPromise, "first");
});

test("B146 mining share service stores bounds", () => {
  const svc = new MiningShareService({ trustedPeers: ["peer1"], maxPendingSharesPerPeer: 3, maxInflightSharesPerPeer: 2 });
  assert.equal(svc.maxPendingSharesPerPeer, 3);
  assert.equal(svc.maxInflightSharesPerPeer, 2);
});

test("B146 offense mapping for new codes", () => {
  assert.equal(offenseCodeForViolation("P2P_QUEUE_OVERFLOW"), "RATE_LIMIT_EXCEEDED");
  assert.equal(offenseCodeForViolation("P2P_PEER_INFLIGHT_LIMIT"), "RATE_LIMIT_EXCEEDED");
});
