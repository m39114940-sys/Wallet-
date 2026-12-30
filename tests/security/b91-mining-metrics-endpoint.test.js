import { test } from "node:test";
import assert from "node:assert/strict";
import { handleRpc } from "../../node/jsonrpc.js";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";
import { MiningP2PService } from "../../node/mining-p2p-service.js";
import { MiningJobRegistry } from "../../node/mining-job-contract.js";
import { auditShareWeight } from "../../node/reward-security.js";

test("B91: auditShareWeight rejects over-claimed weight", () => {
  const r = auditShareWeight({ job: { height: 1 }, claimedWeight: 5, nonceCount: 1 });
  assert.equal(r.ok, false);
  assert.equal(r.code, "MINING_SHARE_OVERCLAIMED_WEIGHT");
});

test("B91: auditShareWeight accepts valid weight", () => {
  const r = auditShareWeight({ job: { height: 1 }, claimedWeight: 1, nonceCount: 1 });
  assert.equal(r.ok, true);
});

test("B91: auditShareWeight unknown/stale job", () => {
  assert.equal(auditShareWeight({ job: null, claimedWeight: 1 }).code, "MINING_SHARE_UNKNOWN_JOB");
  assert.equal(auditShareWeight({ job: { height: 1, stale: true }, claimedWeight: 1 }).code, "MINING_SHARE_STALE_JOB");
});

test("B91: endpoint returns metrics after activity", async () => {
  const localKeys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(32, 2) };
  const localSecret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  const ht = new HybridPeerTransport({ localKeys, localSecret });
  const node = { hybridTransport: ht, closed: false, lifecycleState: "RUNNING" };
  const res = await handleRpc(node, { jsonrpc: "2.0", method: "snn_miningMetrics", params: [], id: 1 });
  assert.ok(res.result);
  assert.ok(res.result.hybrid);
  assert.ok(typeof res.result.hybrid.acceptedShares === "number");
  const serialized = JSON.stringify(res.result);
  assert.ok(!serialized.includes("x25519SecretKey"));
});

test("B91: endpoint read-only rejects params", async () => {
  const ht = new HybridPeerTransport({ localKeys: { x25519PublicKey: Buffer.alloc(32,1), mlkemPublicKey: Buffer.alloc(32,2) }, localSecret: { x25519SecretKey: Buffer.alloc(32,3), mlkemSecretKey: Buffer.alloc(16,4) } });
  const node = { hybridTransport: ht, closed: false, lifecycleState: "RUNNING" };
  const res = await handleRpc(node, { jsonrpc: "2.0", method: "snn_miningMetrics", params: [{ write: true }], id: 1 });
  assert.ok(res.error);
  assert.equal(res.error.data.reason, "READ_ONLY");
});

test("B91: endpoint unavailable when disabled", async () => {
  const node = { closed: false, lifecycleState: "RUNNING" };
  const res = await handleRpc(node, { jsonrpc: "2.0", method: "snn_miningMetrics", params: [], id: 1 });
  assert.ok(res.error);
  assert.equal(res.error.data.reason, "MINING_METRICS_DISABLED");
});

test("B91: endpoint rate limit", async () => {
  const ht = new HybridPeerTransport({ localKeys: { x25519PublicKey: Buffer.alloc(32,1), mlkemPublicKey: Buffer.alloc(32,2) }, localSecret: { x25519SecretKey: Buffer.alloc(32,3), mlkemSecretKey: Buffer.alloc(16,4) } });
  const node = { hybridTransport: ht, closed: false, lifecycleState: "RUNNING" };
  let last;
  for (let i = 0; i < 62; i++) {
    last = await handleRpc(node, { jsonrpc: "2.0", method: "snn_miningMetrics", params: [], id: i });
  }
  assert.ok(last.error);
  assert.equal(last.error.data.reason, "MINING_METRICS_RATE_LIMITED");
});

test("B91: p2p and hybrid expose auditShareWeight", () => {
  const registry = new MiningJobRegistry();
  const p2p = new MiningP2PService({ registry, chainId: "c".repeat(64).slice(0,64), genesisHash: "0".repeat(64), selfNodeId: "node-a" });
  const ht = new HybridPeerTransport({ localKeys: { x25519PublicKey: Buffer.alloc(32,1), mlkemPublicKey: Buffer.alloc(32,2) }, localSecret: { x25519SecretKey: Buffer.alloc(32,3), mlkemSecretKey: Buffer.alloc(16,4) } });
  assert.equal(typeof p2p.auditShareWeight, "function");
  assert.equal(typeof ht.auditShareWeight, "function");
});