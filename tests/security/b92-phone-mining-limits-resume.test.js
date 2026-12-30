import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PhoneMiningController, PhoneResourcePolicy, normalizeCheckpoint } from "../../node/phone-mining.js";

test("B92: high temperature stops with reason", () => {
  const c = new PhoneMiningController({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) }, policy: new PhoneResourcePolicy({ thermalStopState: "hot" }) });
  assert.throws(() => c.checkLimits(), (e) => e.code === "PHONE_RESOURCE_STOP_THERMAL");
  const ev = c.enforceLimits();
  assert.equal(ev.ok, false);
  assert.equal(ev.reason, "PHONE_RESOURCE_STOP_THERMAL");
});

test("B92: low battery stops", () => {
  const c = new PhoneMiningController({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 }) }, policy: new PhoneResourcePolicy({ minBatteryLevel: 0.2 }) });
  assert.throws(() => c.checkLimits(), (e) => e.code === "PHONE_RESOURCE_STOP_BATTERY");
});

test("B92: no network stops", () => {
  const c = new PhoneMiningController({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, networkAvailable: false }) }, policy: new PhoneResourcePolicy() });
  assert.throws(() => c.checkLimits(), (e) => e.code === "PHONE_RESOURCE_STOP_NETWORK");
});

test("B92: charging resumes", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2 });
  const c = new PhoneMiningController({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.15, charging: true, thermalState: "normal", cpuCount: 4 }) }, policy });
  // First evaluate pauses (low battery, not charging? charging exempts by default)
  let ev = c.enforceLimits();
  // charging exempts battery, so should be ok
  assert.equal(ev.ok, true);
});

test("B92: resume after restart keeps job", () => {
  const dir = mkdtempSync(join(tmpdir(), "b92-"));
  const file = join(dir, "state.json");
  const c1 = new PhoneMiningController({ filePath: file });
  c1.saveState({ jobId: "a".repeat(64), nonceRange: { start: 0, count: 10, consumed: 4 } });
  const c2 = new PhoneMiningController({ filePath: file });
  const r = c2.resume();
  assert.equal(r.resumed, true);
  assert.equal(r.checkpoint.jobId, "a".repeat(64));
  assert.equal(r.checkpoint.nonceRange.consumed, 4);
  assert.equal(r.checkpoint.nextNonce, 4);
});

test("B92: corrupt file starts fresh without crash", () => {
  const dir = mkdtempSync(join(tmpdir(), "b92-"));
  const file = join(dir, "state.json");
  writeFileSync(file, "{not json");
  const c = new PhoneMiningController({ filePath: file });
  assert.equal(c.currentCheckpoint(), null);
  const r = c.resume();
  assert.equal(r.resumed, false);
});

test("B92: normal operation works", () => {
  const c = new PhoneMiningController({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) }, policy: new PhoneResourcePolicy({ maxWorkers: 2 }) });
  const ev = c.enforceLimits();
  assert.equal(ev.ok, true);
  c.resourceSupervisor.startWorker("w1", () => {});
  assert.equal(c.resourceSupervisor.status().activeWorkers, 1);
});

test("B92: no duplicate share after resume (nextNonce preserved)", () => {
  const dir = mkdtempSync(join(tmpdir(), "b92-"));
  const file = join(dir, "state.json");
  const c1 = new PhoneMiningController({ filePath: file });
  c1.saveState({ jobId: "b".repeat(64), nonceRange: { start: 0, count: 10, consumed: 7 } });
  const c2 = new PhoneMiningController({ filePath: file });
  const cp = c2.currentCheckpoint();
  assert.equal(cp.nextNonce, 7);
});