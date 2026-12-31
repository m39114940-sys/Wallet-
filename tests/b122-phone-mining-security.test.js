// B122: phone mining security hardening.
// Covers fail-closed device resource claims, self-reported hash-rate/unit caps,
// peer key binding for shares, nonce replay/caps and bounded anti-cheat state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { PhoneResourcePolicy, MiningWorkerSupervisor } from "../node/phone-resource-supervisor.js";
import { PhoneMiningSupervisor } from "../node/phone-mining-supervisor.js";
import { MiningAntiCheat } from "../node/p2p-mining-anti-cheat.js";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

const JOB = { jobId: "a".repeat(64), height: 1 };
const GOOD = Object.freeze({
  availableMemoryBytes: 1000,
  cpuLoad: 0.1,
  batteryLevel: 0.9,
  charging: false,
  thermalState: "normal",
  cpuCount: 4,
});

function readPolicy(overrides = {}) {
  return { read: () => ({ ...GOOD, ...overrides }) };
}

test("B122: missing device claims fail closed (thermal, CPU, threads, battery)", () => {
  const policy = new PhoneResourcePolicy({ maxCpuShare: 0.5, thermalStopState: "warm" });
  for (const field of ["thermalState", "cpuLoad", "cpuCount", "batteryLevel", "availableMemoryBytes"]) {
    const reading = { ...GOOD };
    delete reading[field];
    const ev = policy.evaluate(reading, 0);
    assert.equal(ev.ok, false, `${field} missing must pause`);
    assert.equal(ev.decision, "pause");
    assert.equal(ev.reason, "PHONE_RESOURCE_SIGNAL_UNAVAILABLE");
  }
  const supervisor = new MiningWorkerSupervisor({ resourceAdapter: { read: () => ({ ...GOOD, thermalState: undefined }) } });
  assert.throws(() => supervisor.startWorker("w1", () => {}), (e) => e.code === "PHONE_RESOURCE_SIGNAL_UNAVAILABLE");
});

test("B122: declared unavailable CPU load is throttled, never treated as idle", () => {
  const policy = new PhoneResourcePolicy({ maxWorkers: 4, cpuLoad: 0 });
  const ev = policy.evaluate({ ...GOOD, cpuLoad: null, cpuStatus: "unavailable" }, 0);
  assert.equal(ev.ok, true);
  assert.equal(ev.decision, "throttle");
  assert.equal(ev.maxWorkers, 1);
});

test("B122: self-reported thermal/CPU claims are bounded by policy", () => {
  const policy = new PhoneResourcePolicy({ maxCpuShare: 0.5, thermalStopState: "warm" });
  assert.equal(policy.evaluate({ ...GOOD, thermalState: "hot" }, 0).reason, "PHONE_RESOURCE_STOP_THERMAL");
  assert.equal(policy.evaluate({ ...GOOD, thermalState: "warm" }, 0).reason, "PHONE_RESOURCE_STOP_THERMAL");
  assert.equal(policy.evaluate({ ...GOOD, cpuLoad: 0.9 }, 0).reason, "PHONE_RESOURCE_STOP_CPU");
  assert.throws(() => policy.evaluate({ ...GOOD, cpuLoad: 1.5 }, 0), (e) => e.code === "PHONE_RESOURCE_RESOURCE_INVALID");
});

test("B122: production supervisor requires a trusted adapter and does not trust a charging claim", () => {
  assert.throws(() => new PhoneMiningSupervisor({ mode: "production" }).start(JOB), (e) => e.code === "PHONE_RESOURCE_ADAPTER_REQUIRED");
  const prod = new PhoneMiningSupervisor({
    mode: "production",
    resourceAdapter: readPolicy({ batteryLevel: 0.05, charging: true }),
  });
  prod.start(JOB);
  const res = prod.tick();
  assert.equal(res.action, "paused");
  assert.equal(res.reason, "PHONE_RESOURCE_STOP_BATTERY");
  // Test mode default remains backward compatible for CI/desktop tests.
  const testSup = new PhoneMiningSupervisor({ mode: "test" });
  testSup.start(JOB);
  assert.equal(testSup.tick().action, "running");
});

function makeTransport({ now = 1000 } = {}) {
  const keys = { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) };
  const secret = { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) };
  return new HybridPeerTransport({ localKeys: keys, localSecret: secret, now: () => now, requireSignedShares: true });
}

function keypair() {
  const kp = generateKeyPairSync("ed25519");
  return { kp, pub: kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex") };
}

test("B122: share signed by a key other than the registered peer key is rejected", () => {
  const t = makeTransport();
  const victim = keypair();
  const attacker = keypair();
  t.registerMiner("miner1", victim.pub);
  const job = t.issueJob("miner1", { expiresAt: 2000, nonceCount: 4 }, victim.pub);
  const msg = `miner1:${job.jobId}:1`;
  const forged = sign(null, Buffer.from(msg, "utf8"), attacker.kp.privateKey).toString("hex");
  assert.throws(
    () => t.submitShare("miner1", job.jobId, 1, { signature: forged, publicKey: attacker.pub }),
    (e) => e.code === "HYBRID_TRANSPORT_WRONG_KEY",
  );
  const real = sign(null, Buffer.from(msg, "utf8"), victim.kp.privateKey).toString("hex");
  assert.equal(t.submitShare("miner1", job.jobId, 1, real).accepted, true);
});

test("B122: claimed units above the proven nonce are rejected", () => {
  const t = makeTransport();
  const miner = keypair();
  t.registerMiner("miner1", miner.pub);
  const job = t.issueJob("miner1", { expiresAt: 2000, nonceCount: 4, unitsLimit: 4 }, miner.pub);
  const sig = sign(null, Buffer.from(`miner1:${job.jobId}:0`, "utf8"), miner.kp.privateKey).toString("hex");
  assert.throws(
    () => t.submitShare("miner1", job.jobId, 0, sig, { units: 3 }),
    (e) => e.code === "HYBRID_TRANSPORT_EXCESS_UNITS",
  );
});

test("B122: anti-cheat caps nonces per peer, rejects replays and bounds memory", () => {
  const ac = new MiningAntiCheat({ maxNoncesPerPeerPerJob: 2, maxTrackedEntries: 2, maxPeers: 2 });
  assert.equal(ac.checkNonce("peer-a", JOB.jobId, 1), true);
  assert.throws(() => ac.checkNonce("peer-a", JOB.jobId, 1), (e) => e.code === "MINING_AC_NONCE_REPLAY");
  assert.equal(ac.checkNonce("peer-a", JOB.jobId, 2), true);
  assert.throws(() => ac.checkNonce("peer-a", JOB.jobId, 3), (e) => e.code === "MINING_AC_NONCE_LIMIT");
  assert.throws(() => ac.checkUnitClaim("peer-a", JOB.jobId, 5, 1), (e) => e.code === "MINING_AC_UNIT_CLAIM_EXCEEDED");
  assert.equal(ac.checkUnitClaim("peer-a", JOB.jobId, 1, 1).units, 1);
  assert.throws(() => ac.checkShareKey("aa".repeat(32), "bb".repeat(32)), (e) => e.code === "MINING_AC_WRONG_KEY");
  assert.equal(ac.checkShareKey("aa".repeat(32), "AA".repeat(32)), true);
  ac.checkReplay("m1".repeat(32));
  ac.checkReplay("m2".repeat(32));
  assert.throws(() => ac.checkReplay("m3".repeat(32)), (e) => e.code === "MINING_AC_CAPACITY_EXCEEDED");
  ac.checkAnnouncementQuota("p1");
  ac.checkAnnouncementQuota("p2");
  assert.throws(() => ac.checkAnnouncementQuota("p3"), (e) => e.code === "MINING_AC_PEER_LIMIT");
});
