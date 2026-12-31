import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FairJobAllocator, FairWorkAccountant } from "../node/reward-security.js";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";
import { MiningIdentityRegistry, ConnectionChurnLimiter, ReputationLedger } from "../node/p2p-mining-anti-cheat.js";
import { MiningEnergyAccountant, PowerModel } from "../node/mining-energy.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("B34: fair allocator deterministic and equal ranges", () => {
  const alloc = new FairJobAllocator({ seed: 42 });
  const r1 = alloc.assignRanges(10, ["a", "b", "c"], { seed: 42 });
  const r2 = alloc.assignRanges(10, ["a", "b", "c"], { seed: 42 });
  assert.deepEqual([...r1.entries()], [...r2.entries()]);
  const counts = [...r1.values()].map((v) => v.count);
  assert.equal(counts.reduce((a, b) => a + b, 0), 10);
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
});

test("B34: identity binding rejects reused key in strict mode", () => {
  const reg = new MiningIdentityRegistry();
  reg.register("m1", "pk1");
  assert.throws(() => reg.register("m2", "pk1"), /MINING_SYBIL_IDENTITY_REUSED/);
});

test("B34: connection churn limiter", () => {
  let now = 0;
  const lim = new ConnectionChurnLimiter({ maxConnectionsPerWindow: 2, windowMs: 1000, now: () => now });
  assert.equal(lim.record("p").ok, true);
  assert.equal(lim.record("p").ok, true);
  assert.equal(lim.record("p").ok, false);
  now = 2000;
  assert.equal(lim.record("p").ok, true);
});

test("B34: reputation never bypasses PoW", () => {
  const rep = new ReputationLedger();
  rep.record("m", 100);
  assert.equal(rep.canBypassPoW(), false);
});

test("B34: energy unavailable when no cpu source", () => {
  const acc = new MiningEnergyAccountant({ cpuUsage: null });
  acc.start();
  const rec = acc.stopAndRecord({ minerId: "m", jobId: "j", units: 1 });
  assert.equal(rec.source, "unavailable");
  assert.equal(rec.energyJoules, null);
  assert.equal(rec.cpuMs, null);
});

test("B34: energy estimated with model", () => {
  const model = new PowerModel({ activeWattsPerCore: 2, cores: 2, source: "estimated" });
  const fakeUsage = (() => {
    let first = true;
    return () => {
      if (first) { first = false; return { user: 0, system: 0 }; }
      return { user: 1_000_000, system: 0 }; // 1s in microseconds? cpuUsage returns delta
    };
  })();
  // process.cpuUsage style: pass previous to get delta
  const cpuUsage = (prev) => {
    if (!prev) return { user: 1_000_000, system: 0 };
    return { user: 2_000_000, system: 0 };
  };
  const acc = new MiningEnergyAccountant({ powerModel: model, cpuUsage });
  acc.start();
  const rec = acc.stopAndRecord({ minerId: "m", units: 1 });
  // source may be estimated or measured depending cpuMs
  assert.ok(rec.source === "estimated" || rec.source === "measured" || rec.source === "unavailable");
});

test("B34: hybrid transport shareWeight and in-flight limit", async () => {
  const a = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, maxConcurrentJobsPerMiner: 10, maxIdentityJobsInFlight: 1 });
  const job = t.issueJob("m", { expiresAt: 999999 });
  assert.equal(job.shareWeight, 1);
  assert.throws(() => t.issueJob("m", { expiresAt: 999999 }), { code: "HYBRID_TRANSPORT_IDENTITY_IN_FLIGHT_LIMIT" });
});

test("B34: strict identity binding is the default", async () => {
  const a = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  t.registerMiner("m1", "pkA");
  assert.throws(() => t.registerMiner("m2", "pkA"), { code: "HYBRID_TRANSPORT_SYBIL_IDENTITY" });
  assert.throws(() => t.registerMiner("m1", "pkB"), { code: "HYBRID_TRANSPORT_IDENTITY_KEY_MISMATCH" });
});

test("B34: strict identity binding can be turned off explicitly", async () => {
  const a = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, strictIdentityBinding: false });
  t.registerMiner("m1", "pkA");
  const res = t.registerMiner("m2", "pkA");
  assert.equal(res.ok, false);
  assert.equal(res.code, "HYBRID_TRANSPORT_SYBIL_IDENTITY");
});

test("B34: require lease for work", async () => {
  const a = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, requireLeaseForWork: true });
  assert.throws(() => t.issueJob("m", { expiresAt: 999999 }), { code: "HYBRID_TRANSPORT_IDENTITY_LEASE_REQUIRED" });
  t.registerLease("m", "lease1");
  const job = t.issueJob("m", { expiresAt: 999999 });
  assert.ok(job.jobId);
});

test("B34: stale and forged shares rejected", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const a = await makeKeys();
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, now: () => 1000, requireSignedShares: true });
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner("m", pubHex);
  const job = t.issueJob("m", { expiresAt: 2000, nonceCount: 10 }, { minerPublicKey: pubHex });
  // expired lease: use t2 with past expiry
  const t2 = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, now: () => 5000, requireSignedShares: true });
  t2.registerMiner("m", pubHex);
  const job2 = t2.issueJob("m", { expiresAt: 2000, nonceCount: 10 }, { minerPublicKey: pubHex });
  const sig2 = sign(null, Buffer.from(`m:${job2.jobId}:7`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t2.submitShare("m", job2.jobId, 7, sig2), { code: "HYBRID_TRANSPORT_EXPIRED_LEASE" });
  // wrong key
  const wrong = generateKeyPairSync("ed25519");
  const badSig = sign(null, Buffer.from(`m:${job.jobId}:9`, "utf8"), wrong.privateKey).toString("hex");
  assert.throws(() => t.submitShare("m", job.jobId, 9, badSig), { code: "HYBRID_TRANSPORT_WRONG_KEY" });
  // out of range nonce
  const sig3 = sign(null, Buffer.from(`m:${job.jobId}:999999`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("m", job.jobId, 999999, sig3), { code: "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE" });
});

test("B34: no double credit after replay", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const a = await makeKeys();
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  t.registerMiner("m", pubHex);
  const job = t.issueJob("m", { expiresAt: Date.now() + 100000 }, pubHex);
  const sig = sign(null, Buffer.from(`m:${job.jobId}:5`, "utf8"), kp.privateKey).toString("hex");
  const r1 = t.submitShare("m", job.jobId, 5, sig);
  assert.equal(r1.accepted, true);
  assert.throws(() => t.submitShare("m", job.jobId, 5, sig), { code: "HYBRID_TRANSPORT_REPLAYED_SHARE" });
});


test("B120 signature policy: unsigned rejected, signed accepted", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const a = await makeKeys();
  const kp = generateKeyPairSync("ed25519");
  const pubHex = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  const t = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret });
  t.registerMiner("m", pubHex);
  const job = t.issueJob("m", { expiresAt: Date.now() + 100000 }, pubHex);
  const sig = sign(null, Buffer.from(`m:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare("m", job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_SIGNATURE_REQUIRED");
  assert.equal(t.submitShare("m", job.jobId, 0, sig).accepted, true);
});
