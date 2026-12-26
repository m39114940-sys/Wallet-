import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, cpus } from "node:os";
import { join } from "node:path";
import {
  AndroidResourceAdapter,
  NodeDeviceResourceAdapter,
} from "../node/android-resource-adapter.js";
import {
  MiningWorkerSupervisor,
  PhoneResourcePolicy,
  normalizeCheckpoint,
} from "../node/phone-resource-supervisor.js";

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), "b33-"));
}

test("B33: adapter degrades gracefully when sources are missing", () => {
  const root = tmpRoot();
  try {
    const adapter = new AndroidResourceAdapter({ root, now: () => 123 });
    const r = adapter.read();
    assert.equal(r.memoryStatus, "unavailable");
    assert.equal(r.batteryStatus, "unavailable");
    assert.equal(r.thermalStatus, "unavailable");
    assert.equal(r.cpuStatus, "unavailable");
    assert.equal(r.availableMemoryBytes, null);
    assert.equal(r.batteryLevel, null);
    assert.equal(r.thermalState, "unavailable");
    assert.equal(r.cpuLoad, null);
    assert.equal(r.timestamp, 123);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B33: adapter reads real Android signals from files", () => {
  const root = tmpRoot();
  try {
    mkdirSync(join(root, "proc"), { recursive: true });
    mkdirSync(join(root, "sys", "class", "thermal", "thermal_zone0"), { recursive: true });
    mkdirSync(join(root, "sys", "class", "power_supply", "battery"), { recursive: true });
    writeFileSync(join(root, "proc", "meminfo"), "MemTotal:       1000000 kB\nMemAvailable:    250000 kB\n");
    writeFileSync(join(root, "proc", "loadavg"), "0.40 0.30 0.20 1/100 12345\n");
    writeFileSync(join(root, "sys", "class", "thermal", "thermal_zone0", "type"), "cpu-thermal\n");
    writeFileSync(join(root, "sys", "class", "thermal", "thermal_zone0", "temp"), "65000\n");
    writeFileSync(join(root, "sys", "class", "power_supply", "battery", "capacity"), "75\n");
    writeFileSync(join(root, "sys", "class", "power_supply", "battery", "status"), "Charging\n");

    const adapter = new AndroidResourceAdapter({ root, now: () => 5 });
    const r = adapter.read();
    assert.equal(r.memoryStatus, "available");
    assert.equal(r.availableMemoryBytes, 250000 * 1024);
    assert.equal(r.totalMemoryBytes, 1000000 * 1024);
    assert.equal(r.cpuStatus, "available");
    assert.equal(r.cpuCount, osCpuCount());
    assert.ok(Math.abs(r.cpuLoad - 0.4 / osCpuCount()) < 1e-9);
    assert.equal(r.batteryStatus, "available");
    assert.equal(r.batteryLevel, 0.75);
    assert.equal(r.charging, true);
    assert.equal(r.thermalStatus, "available");
    assert.equal(r.thermalState, "warm");
    assert.equal(r.maxCelsius, 65);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function osCpuCount() {
  return Math.max(1, cpus().length);
}

test("B33: unreadable files yield unavailable, not throw", () => {
  const root = tmpRoot();
  try {
    const adapter = new AndroidResourceAdapter({
      readFile: () => { throw new Error("EACCES"); },
      root,
      now: () => 1,
    });
    const r = adapter.read();
    assert.equal(r.memoryStatus, "unavailable");
    assert.equal(r.batteryStatus, "unavailable");
    assert.equal(r.thermalStatus, "unavailable");
    assert.equal(r.cpuStatus, "unavailable");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("B33: fake sources for battery drop, charging flip, thermal spike, memory pressure", () => {
  let battery = 0.9;
  let charging = false;
  let temp = 40;
  let mem = 1000;
  const sources = {
    getBattery: () => ({ level: battery, charging }),
    getThermal: () => ({ state: temp >= 80 ? "critical" : (temp >= 70 ? "hot" : (temp >= 60 ? "warm" : "normal")), maxCelsius: temp }),
    getMemory: () => ({ availableBytes: mem, totalBytes: 4000, cpuCount: 4 }),
    getCpuLoad: () => 0.1,
  };
  const adapter = new AndroidResourceAdapter({ sources, now: () => 2 });
  let r = adapter.read();
  assert.equal(r.batteryLevel, 0.9);
  assert.equal(r.charging, false);
  assert.equal(r.thermalState, "normal");

  battery = 0.05; charging = false; temp = 85; mem = 1;
  r = adapter.read();
  assert.equal(r.batteryLevel, 0.05);
  assert.equal(r.thermalState, "critical");
  assert.equal(r.availableMemoryBytes, 1);

  // charging flip
  charging = true;
  r = adapter.read();
  assert.equal(r.charging, true);
});

test("B33: hysteresis avoids flapping", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2, thermalStopState: "hot", maxWorkers: 2 });
  const hot = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.15, charging: false, thermalState: "hot", cpuCount: 4 };
  const r1 = policy.evaluate(hot, 0);
  assert.equal(r1.decision, "pause");
  assert.equal(r1.ok, false);

  // Slightly better but not enough to resume
  const warm = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.22, charging: false, thermalState: "warm", cpuCount: 4 };
  const r2 = policy.evaluate(warm, 0, "paused");
  assert.equal(r2.decision, "pause");

  // Fully recovered
  const ok = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.35, charging: true, thermalState: "normal", cpuCount: 4 };
  const r3 = policy.evaluate(ok, 0, "paused");
  assert.equal(r3.decision, "resume");
  assert.equal(r3.ok, true);
});

test("B33: throttle and pause and resume transitions", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2, thermalStopState: "hot", maxWorkers: 4, reducedMaxWorkers: 1, weakCpuCount: 2 });
  const warm = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.25, charging: false, thermalState: "warm", cpuCount: 4 };
  const r1 = policy.evaluate(warm, 0);
  assert.equal(r1.decision, "throttle");
  assert.ok(r1.maxWorkers <= 2);

  const normal = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 };
  const r2 = policy.evaluate(normal, 0);
  assert.equal(r2.decision, "continue");
  assert.equal(r2.maxWorkers, 4);
});

test("B33: supervisor integration with adapter and policy", () => {
  const adapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const supervisor = new MiningWorkerSupervisor({ mode: "production", resourceAdapter: adapter, policy: new PhoneResourcePolicy({ maxWorkers: 2 }) });
  const h = supervisor.startWorker("w1", () => {});
  assert.equal(h.status, "running");
  assert.equal(supervisor.canStart("w2").ok, true);

  // swap to hot adapter
  supervisor.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
  const decision = supervisor.enforce();
  assert.equal(decision.ok, false);
  assert.equal(supervisor.status().activeWorkers, 0);
});

test("B33: production defaults do not unlock mining", () => {
  const supervisor = new MiningWorkerSupervisor({ mode: "production" });
  assert.equal(supervisor.productionMode, true);
  assert.equal(supervisor.resourceAdapter, null);
  const d = supervisor.canStart("w");
  assert.equal(d.ok, false);
});

test("B33: non-Android host returns unavailable for all signals", () => {
  const adapter = new AndroidResourceAdapter({ root: "/nonexistent/path", now: () => 7 });
  const r = adapter.read();
  assert.equal(r.memoryStatus, "unavailable");
  assert.equal(r.batteryStatus, "unavailable");
  assert.equal(r.thermalStatus, "unavailable");
  assert.equal(r.cpuStatus, "unavailable");
  // process-level may still be available via process.resourceUsage
  assert.ok(r.processStatus === "available" || r.processStatus === "unavailable");
});

test("B33: safe restart and resume keeps checkpoint", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1 });
  supervisor.startWorker("w1", () => {});
  const cp = supervisor.pauseWorker("w1", { jobId: "a".repeat(64), nonceRange: { start: 0, count: 2, consumed: 1 } });
  assert.equal(cp.nonceRange.consumed, 1);
  const { checkpoint } = supervisor.resumeWorker("w1", () => {});
  assert.equal(checkpoint.nonceRange.consumed, 1);
  assert.equal(checkpoint.nextNonce, 1);
});
