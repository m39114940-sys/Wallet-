import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomicTransferLedger, EconomicRewardsError } from "../../node/economic-rewards.js";
import { PhoneMiningSupervisor } from "../../node/phone-mining-supervisor.js";
import { PhoneResourcePolicy } from "../../node/phone-resource-supervisor.js";

test("B113: idempotent replay same params returns replayed", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  const r1 = l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k" });
  const r2 = l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k" });
  assert.equal(r2.replayed, true);
  assert.equal(l.balanceOf("a"), 70n);
  assert.equal(l.balanceOf("b"), 30n);
});

test("B113: idempotency key reuse with different params rejected, no transfer", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k" });
  const balA = l.balanceOf("a");
  const balB = l.balanceOf("b");
  assert.throws(() => l.transfer({ from: "a", to: "c", amount: 10n, idempotencyKey: "k" }), (e) => e.code === "TRANSFER_IDEMPOTENCY_MISMATCH");
  assert.equal(l.balanceOf("a"), balA);
  assert.equal(l.balanceOf("b"), balB);
  assert.equal(l.balanceOf("c"), 0n);
});

test("B113: batchTransfer failure rolls back memory and file", () => {
  const dir = mkdtempSync(join(tmpdir(), "b113-"));
  const p = join(dir, "transfers.json");
  const l = new AtomicTransferLedger({ filePath: p });
  l.setBalance("a", 100n);
  l.setBalance("b", 50n);
  assert.throws(() => l.batchTransfer([
    { from: "a", to: "c", amount: 40n, idempotencyKey: "b1" },
    { from: "b", to: "c", amount: 100n, idempotencyKey: "b2" },
  ]), EconomicRewardsError);
  // memory rolled back
  assert.equal(l.balanceOf("a"), 100n);
  assert.equal(l.balanceOf("b"), 50n);
  assert.equal(l.balanceOf("c"), 0n);
  // file rolled back: reload and verify no partial
  const l2 = new AtomicTransferLedger({ filePath: p });
  assert.equal(l2.balanceOf("a"), 100n);
  assert.equal(l2.balanceOf("b"), 50n);
  assert.equal(l2.balanceOf("c"), 0n);
  assert.equal(l2.transfers.size, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("B113: phone supervisor reads real adapter and pauses/resumes", () => {
  let highCpu = true;
  const adapter = { read: () => highCpu
    ? { availableMemoryBytes: 100, freeMemoryBytes: 100, cpuLoad: 0.95, batteryLevel: 0.9, charging: true, thermalState: "normal", cpuCount: 4 }
    : { availableMemoryBytes: 1000, freeMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.9, charging: true, thermalState: "normal", cpuCount: 4 } };
  const policy = new PhoneResourcePolicy({ maxCpuShare: 0.5, minFreeMemoryBytes: 200, minBatteryLevel: 0.2 });
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter, policy, now: () => 1000, backoffMs: 10, maxBackoffMs: 10, autoResume: true });
  sup.start({ jobId: "a".repeat(64), height: 1 });
  assert.equal(sup.state, "running");
  const paused = sup.tick();
  assert.equal(paused.action, "paused");
  assert.equal(sup.state, "paused");
  highCpu = false;
  // backoff: force resume
  const resumed = sup.resume(true);
  assert.equal(resumed.resumed, true);
  const running = sup.tick();
  assert.equal(running.action, "running");
  assert.equal(sup.state, "running");
});

test("B113: phone supervisor stops on low memory", () => {
  const adapter = { read: () => ({ availableMemoryBytes: 10, freeMemoryBytes: 10, cpuLoad: 0.1, batteryLevel: 0.9, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const policy = new PhoneResourcePolicy({ minFreeMemoryBytes: 100 });
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter, policy, now: () => 1000 });
  sup.start({ jobId: "b".repeat(64), height: 1 });
  const r = sup.tick();
  assert.equal(r.action, "paused");
  assert.match(r.reason, /MEMORY|PHONE_RESOURCE/);
});
