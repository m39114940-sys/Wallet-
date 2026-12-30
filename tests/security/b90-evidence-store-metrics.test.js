import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RewardLedger, MiningMetrics } from "../../node/reward-security.js";
import { MiningEvidenceStore } from "../../node/mining-evidence-store.js";
import { HybridPeerTransport } from "../../node/hybrid-mining-transport.js";
import { MiningP2PService } from "../../node/mining-p2p-service.js";
import { MiningJobRegistry } from "../../node/mining-job-contract.js";

function sha256Hex(v) { return crypto.createHash("sha256").update(String(v), "utf8").digest("hex"); }

test("B90: one evidence store shared across RewardLedgers", () => {
  const store = new MiningEvidenceStore({ maxEntries: 10, evictionPolicy: "none" });
  const l1 = new RewardLedger({ evidenceStore: store });
  const l2 = new RewardLedger({ evidenceStore: store });
  const solutionHash = sha256Hex("sol");
  const minerKey = sha256Hex("mk");
  const k1 = l1.keyFor({ minerId: "m1", nonceStart: 1, nonceCount: 1 });
  const k2 = l2.keyFor({ minerId: "m2", nonceStart: 1, nonceCount: 1 });
  const r1 = l1.creditOnce(k1, { minerId: "m1", jobId: "job", nonceStart: 1, nonceCount: 1, units: 1, credit: 1, solutionHash, minerKey });
  assert.equal(r1.credited, true);
  const r2 = l2.creditOnce(k2, { minerId: "m2", jobId: "job", nonceStart: 1, nonceCount: 1, units: 1, credit: 1, solutionHash, minerKey });
  assert.equal(r2.credited, false);
  assert.equal(store.size(), 1);
});

test("B90: evidence store full fails closed with policy none", () => {
  const store = new MiningEvidenceStore({ maxEntries: 1, evictionPolicy: "none" });
  store.add("k1", {});
  assert.throws(() => store.add("k2", {}), (e) => e.code === "MINING_EVIDENCE_STORE_FULL");
});

test("B90: oldest-first eviction when configured", () => {
  const store = new MiningEvidenceStore({ maxEntries: 1, evictionPolicy: "oldest-first" });
  store.add("k1", {});
  const res = store.add("k2", {});
  assert.equal(res.added, true);
  assert.equal(res.evicted, "k1");
  assert.equal(store.has("k1"), false);
  assert.equal(store.has("k2"), true);
});

test("B90: invalid config fails closed", () => {
  assert.throws(() => new MiningEvidenceStore({ maxEntries: 0 }), (e) => e.code === "MINING_EVIDENCE_STORE_CONFIG_INVALID");
  assert.throws(() => new MiningEvidenceStore({ evictionPolicy: "bogus" }), (e) => e.code === "MINING_EVIDENCE_STORE_CONFIG_INVALID");
});

test("B90: metrics snapshot tracks accepted/rejected/duplicates", () => {
  const m = new MiningMetrics();
  m.recordAccepted();
  m.recordAccepted();
  m.recordRejected("X");
  m.recordDuplicate();
  m.setPeerIdentities("peer1", 3);
  m.setPeerWeight("peer1", 3);
  const s = m.snapshot();
  assert.equal(s.acceptedShares, 2);
  assert.equal(s.rejectedShares, 1);
  assert.equal(s.duplicates, 1);
  assert.equal(s.topPeerWeight, 3);
});

test("B90: hybrid transport exposes metrics", () => {
  const localKeys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(32, 2) };
  const localSecret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  const t = new HybridPeerTransport({ localKeys, localSecret });
  const m = t.miningMetrics();
  assert.ok(typeof m.acceptedShares === "number");
  assert.ok(typeof m.rejectedShares === "number");
});

test("B90: p2p service exposes metrics", () => {
  // MiningP2PService requires a job registry; metrics() is still callable after construction fails? 
  // Use a minimal stub registry object.
  const registry = new MiningJobRegistry();
  const s = new MiningP2PService({ registry, chainId: "c".repeat(64).slice(0,64), genesisHash: "0".repeat(64), selfNodeId: "node-a" });
  const m = s.metrics();
  assert.ok(typeof m.acceptedShares === "number");
});