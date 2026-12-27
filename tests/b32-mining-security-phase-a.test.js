import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewardLedger, RewardAuditTrail } from "../node/reward-security.js";
import { MiningWorkerSupervisor, PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";

test("B32 P0: a failed durable save does not record the credit", () => {
  const dir = mkdtempSync(join(tmpdir(), "b32-save-"));
  try {
    const badPath = join(dir, "not-a-file");
    mkdirSync(badPath); // path exists as a directory -> write must fail
    const ledger = new RewardLedger({ path: badPath });
    const key = ledger.keyFor({ minerId: "miner-a", nonceStart: 0, nonceCount: 1 });
    assert.throws(() => ledger.credit(key, { minerId: "miner-a", jobId: "j", nonceStart: 0, nonceCount: 1, units: 1 }), (e) => e && /fail|ENOTDIR|EISDIR|EPERM/i.test(String(e.code || e.message)));
    assert.equal(ledger.count(), 0);
    assert.equal(ledger.has(key), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B32 P0: credit survives restart and a resubmit is refused (no double payout)", () => {
  const dir = mkdtempSync(join(tmpdir(), "b32-restart-"));
  try {
    const ledgerPath = join(dir, "reward-ledger.json");
    const ledger1 = new RewardLedger({ path: ledgerPath });
    const key = ledger1.keyFor({ minerId: "miner-r", nonceStart: 0, nonceCount: 1 });
    const entry = ledger1.credit(key, { minerId: "miner-r", jobId: "j", nonceStart: 0, nonceCount: 1, units: 1 });
    assert.equal(entry.key, key);

    const ledger2 = new RewardLedger({ path: ledgerPath });
    assert.equal(ledger2.count(), 1);
    assert.equal(ledger2.has(key), true);
    assert.throws(() => ledger2.credit(key, { minerId: "miner-r", jobId: "j", nonceStart: 0, nonceCount: 1, units: 1 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
    assert.equal(ledger2.count(), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B32 P0: audit trail append is durable and survives restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "b32-audit-"));
  try {
    const auditPath = join(dir, "reward-audit.json");
    const a1 = new RewardAuditTrail({ path: auditPath });
    a1.append({ jobId: "j1", minerKeyFingerprint: "fp1", nonceRange: { start: 0, count: 1 }, unitsProven: 1, creditGiven: 1 });
    const a2 = new RewardAuditTrail({ path: auditPath });
    assert.equal(a2.read().length, 1);
    assert.equal(a2.verify().ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B32 P1: job re-issue with the same nonce range is refused", () => {
  const ledger = new RewardLedger({ path: null });
  const key1 = ledger.keyFor({ minerId: "miner-x", jobId: "job-1", nonceStart: 0, nonceCount: 2 });
  ledger.credit(key1, { minerId: "miner-x", jobId: "job-1", nonceStart: 0, nonceCount: 2, units: 2 });
  // keyFor ignores jobId, so a re-issued job with the same range yields the same key.
  const key2 = ledger.keyFor({ minerId: "miner-x", jobId: "job-2", nonceStart: 0, nonceCount: 2 });
  assert.equal(key1, key2);
  assert.throws(() => ledger.credit(key2, { minerId: "miner-x", jobId: "job-2", nonceStart: 0, nonceCount: 2, units: 2 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
});

test("B32 P1: overlapping work ranges are refused, disjoint ranges are accepted", () => {
  const ledger = new RewardLedger({ path: null });
  const k0 = ledger.keyFor({ minerId: "miner-y", nonceStart: 0, nonceCount: 2 });
  ledger.credit(k0, { minerId: "miner-y", jobId: "j", nonceStart: 0, nonceCount: 2, units: 2 });
  // overlapping range (starts inside the first) is work reuse
  const kOverlap = ledger.keyFor({ minerId: "miner-y", nonceStart: 1, nonceCount: 2 });
  assert.throws(() => ledger.credit(kOverlap, { minerId: "miner-y", jobId: "j", nonceStart: 1, nonceCount: 2, units: 2 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
  // disjoint range is legitimate new work
  const kDisjoint = ledger.keyFor({ minerId: "miner-y", nonceStart: 2, nonceCount: 2 });
  ledger.credit(kDisjoint, { minerId: "miner-y", jobId: "j", nonceStart: 2, nonceCount: 2, units: 2 });
  assert.equal(ledger.count(), 2);
  // B47.4: a different miner may not reuse the same work even with a changed identity
  const kOther = ledger.keyFor({ minerId: "miner-z", nonceStart: 0, nonceCount: 2 });
  assert.throws(() => ledger.credit(kOther, { minerId: "miner-z", jobId: "j", nonceStart: 0, nonceCount: 2, units: 2 }), (e) => e.code === "REWARD_SECURITY_DUPLICATE_CREDIT");
  assert.equal(ledger.count(), 2);
});

test("B32 P2: production mining never starts without a trusted resource adapter", () => {
  const supervisor = new MiningWorkerSupervisor({ mode: "production" });
  assert.equal(supervisor.productionMode, true);
  assert.equal(supervisor.resourceAdapter, null);
  const decision = supervisor.canStart("w1");
  assert.equal(decision.ok, false);
  assert.throws(() => supervisor.startWorker("w1", () => {}), (e) => e && /adapter/i.test(String(e.code || e.message)));
  assert.equal(supervisor.status().activeWorkers, 0);
});

test("B32 P2: test mode keeps the default adapter for unit tests", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1 });
  assert.equal(supervisor.testMode, true);
  const handle = supervisor.startWorker("w1", () => {});
  assert.equal(handle.status, "running");
  supervisor.stopAll("done");
});

test("B32 P2: production mining stops on high temperature or low battery", () => {
  const hotAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
  const hotSupervisor = new MiningWorkerSupervisor({ mode: "production", resourceAdapter: hotAdapter, policy: new PhoneResourcePolicy({ thermalStopState: "hot" }) });
  assert.throws(() => hotSupervisor.startWorker("w", () => {}), (e) => e.code === "PHONE_RESOURCE_STOP_THERMAL");

  const lowBatteryAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.05, charging: false, thermalState: "normal", cpuCount: 4 }) };
  const lowSupervisor = new MiningWorkerSupervisor({ mode: "production", resourceAdapter: lowBatteryAdapter, policy: new PhoneResourcePolicy({ minBatteryLevel: 0.2 }) });
  assert.throws(() => lowSupervisor.startWorker("w", () => {}), (e) => e.code === "PHONE_RESOURCE_STOP_BATTERY");
});

test("B32 P2: default device values are not evidence (adapter read is required)", () => {
  const supervisor = new MiningWorkerSupervisor({ mode: "production", resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) } });
  const handle = supervisor.startWorker("w", () => {});
  assert.equal(handle.status, "running");
  // removing the adapter makes the device untrusted again
  supervisor.resourceAdapter = null;
  assert.equal(supervisor.canStart("w2").ok, false);
});