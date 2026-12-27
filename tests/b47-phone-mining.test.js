import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MiningWorkerSupervisor,
  PhoneResourcePolicy,
  normalizeCheckpoint,
} from "../node/phone-resource-supervisor.js";
import { NodeDeviceResourceAdapter } from "../node/android-resource-adapter.js";

test("B47 phone: pause and resume keep checkpoint", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1 });
  supervisor.startWorker("w1", () => {});
  const checkpoint = supervisor.pauseWorker("w1", {
    jobId: "0".repeat(64),
    nonceRange: { start: 0, count: 10, consumed: 4 },
  });
  assert.equal(checkpoint.nonceRange.consumed, 4);
  const resumed = supervisor.resumeWorker("w1");
  assert.equal(resumed.checkpoint.nonceRange.consumed, 4);
});

test("B47 phone: node adapter reads required fields", () => {
  const adapter = new NodeDeviceResourceAdapter();
  const resources = adapter.read();
  for (const key of ["availableMemoryBytes", "cpuLoad", "batteryLevel", "charging", "thermalState"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(resources, key), key);
  }
});

test("B47 phone: policy stops on high temperature", () => {
  const policy = new PhoneResourcePolicy({ thermalStopState: "hot" });
  assert.throws(() => policy.check({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }), (e) => e.code === "PHONE_RESOURCE_STOP_THERMAL");
});

test("B47 phone: policy stops on low battery", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2 });
  assert.throws(() => policy.check({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 }), (e) => e.code === "PHONE_RESOURCE_STOP_BATTERY");
});

test("B47 phone: supervisor enforces worker limit", () => {
  const supervisor = new MiningWorkerSupervisor({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) }, policy: new PhoneResourcePolicy({ maxWorkers: 1 }) });
  supervisor.startWorker("a", () => {});
  assert.throws(() => supervisor.startWorker("b", () => {}), (e) => e.code === "PHONE_RESOURCE_MAX_WORKERS");
});

test("B47 phone: normalizeCheckpoint rejects bad range", () => {
  assert.throws(() => normalizeCheckpoint({ nonceRange: { start: 0, count: 1, consumed: 5 } }), (e) => e.code === "PHONE_RESOURCE_CHECKPOINT_INVALID");
});
