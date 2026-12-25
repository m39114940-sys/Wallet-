import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MiningWorkerSupervisor,
  PhoneResourcePolicy,
  normalizeCheckpoint,
} from "../node/phone-resource-supervisor.js";
import { NodeDeviceResourceAdapter, AndroidDeviceResourceAdapter } from "../node/android-resource-adapter.js";

test("B27 item 1: worker supervisor is the only place a worker starts and stops", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 2, resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) } });
  const first = supervisor.startWorker("w1", () => {});
  assert.equal(first.status, "running");
  assert.equal(supervisor.status().activeWorkers, 1);
  assert.throws(() => supervisor.startWorker("w1", () => {}), (e) => e.code === "PHONE_RESOURCE_WORKER_DUPLICATE");
  supervisor.startWorker("w2", () => {});
  assert.throws(() => supervisor.startWorker("w3", () => {}), (e) => e.code === "PHONE_RESOURCE_MAX_WORKERS");
  assert.equal(supervisor.stopWorker("w1", "done"), true);
  assert.equal(supervisor.status().activeWorkers, 1);
  supervisor.stopAll("shutdown");
  assert.equal(supervisor.status().activeWorkers, 0);
});

test("B27 item 2: Node and Android resource adapters read the required fields", () => {
  const node = new NodeDeviceResourceAdapter();
  const resources = node.read();
  for (const key of ["availableMemoryBytes", "cpuLoad", "batteryLevel", "charging", "thermalState"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(resources, key), key);
  }

  const bridge = {
    getMemory: () => ({ availableBytes: 12345, totalBytes: 54321, cpuCount: 4 }),
    getCpuLoad: () => 0.25,
    getBattery: () => ({ level: 0.5, charging: true }),
    getThermal: () => ({ state: "warm" }),
  };
  const android = new AndroidDeviceResourceAdapter({ bridge });
  const ar = android.read();
  assert.equal(ar.availableMemoryBytes, 12345);
  assert.equal(ar.cpuLoad, 0.25);
  assert.equal(ar.batteryLevel, 0.5);
  assert.equal(ar.charging, true);
  assert.equal(ar.thermalState, "warm");

  assert.throws(() => new AndroidDeviceResourceAdapter({ bridge: {} }), (e) => e.code === "PHONE_RESOURCE_ADAPTER_INVALID");
});

test("B27 item 3: policy limits stop or reduce workers", () => {
  const hotAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
  const policy = new PhoneResourcePolicy({ minFreeMemoryBytes: 10, maxCpuShare: 0.5, minBatteryLevel: 0.2, thermalStopState: "hot" });
  assert.throws(() => policy.check(hotAdapter.read()), (e) => e.code === "PHONE_RESOURCE_STOP_THERMAL");

  const lowBattery = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 };
  assert.throws(() => policy.check(lowBattery), (e) => e.code === "PHONE_RESOURCE_STOP_BATTERY");

  const lowMemory = { availableMemoryBytes: 1, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 };
  assert.throws(() => policy.check(lowMemory), (e) => e.code === "PHONE_RESOURCE_STOP_MEMORY");

  const highCpu = { availableMemoryBytes: 1000, cpuLoad: 0.9, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 };
  assert.throws(() => policy.check(highCpu), (e) => e.code === "PHONE_RESOURCE_STOP_CPU");

  const weak = new PhoneResourcePolicy({ maxWorkers: 4, weakCpuCount: 2, reducedMaxWorkers: 1 });
  const evaluation = weak.evaluate({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 1 }, 0);
  assert.equal(evaluation.maxWorkers, 1);

  const supervisor = new MiningWorkerSupervisor({ resourceAdapter: { read: () => highCpu }, policy: new PhoneResourcePolicy({ maxCpuShare: 0.5 }) });
  assert.throws(() => supervisor.startWorker("x", () => {}), (e) => e.code === "PHONE_RESOURCE_STOP_CPU");
  const runningSupervisor = new MiningWorkerSupervisor({ resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) }, policy: new PhoneResourcePolicy({ maxWorkers: 2 }) });
  runningSupervisor.startWorker("a", () => {});
  const hotAdapter2 = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
  runningSupervisor.resourceAdapter = hotAdapter2;
  const result = runningSupervisor.enforce();
  assert.equal(result.ok, false);
  assert.equal(runningSupervisor.status().activeWorkers, 0);
});

test("B27 item 4: pause and resume keep job id, nonce range and last share", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1 });
  supervisor.startWorker("w1", () => {});
  const checkpoint = supervisor.pauseWorker("w1", {
    jobId: "a".repeat(64),
    nonceRange: { start: 0, count: 4, consumed: 2 },
    lastShare: { nonce: 1 },
  });
  assert.equal(checkpoint.jobId, "a".repeat(64));
  assert.equal(checkpoint.nonceRange.consumed, 2);
  assert.equal(checkpoint.nextNonce, 2);
  assert.equal(checkpoint.lastShare.nonce, 1);
  assert.equal(supervisor.status().activeWorkers, 0);

  const resumed = supervisor.resumeWorker("w1", () => {});
  assert.equal(resumed.checkpoint.jobId, "a".repeat(64));
  assert.equal(resumed.checkpoint.nonceRange.consumed, 2);
  assert.equal(resumed.handle.status, "running");
});

test("B27 item 4: normalizeCheckpoint rejects invalid progress", () => {
  assert.throws(() => normalizeCheckpoint(null), (e) => e.code === "PHONE_RESOURCE_CHECKPOINT_INVALID");
  assert.throws(() => normalizeCheckpoint({ nonceRange: { start: 0, count: 2, consumed: 3 } }), (e) => e.code === "PHONE_RESOURCE_CHECKPOINT_INVALID");
});

test("B27 item 3: a worker that starts breaking the policy is stopped by enforce", () => {
  const adapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const supervisor = new MiningWorkerSupervisor({ resourceAdapter: adapter, policy: new PhoneResourcePolicy({ maxCpuShare: 0.5, maxWorkers: 2 }) });
  supervisor.startWorker("w1", () => {});
  assert.equal(supervisor.status().activeWorkers, 1);
  adapter.read = () => ({ availableMemoryBytes: 1000, cpuLoad: 0.9, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 });
  const result = supervisor.enforce();
  assert.equal(result.ok, false);
  assert.equal(result.reason, "PHONE_RESOURCE_STOP_CPU");
  assert.equal(supervisor.status().activeWorkers, 0);
});

test("B27 item 4: checkpoint nextNonce prevents a gap or repeated share", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1, resourceAdapter: { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) } });
  supervisor.startWorker("w1", () => {});
  const checkpoint = supervisor.pauseWorker("w1", {
    jobId: "b".repeat(64),
    nonceRange: { start: 10, count: 5, consumed: 2 },
    lastShare: { nonce: 11 },
  });
  assert.equal(checkpoint.nextNonce, 12);
  assert.equal(checkpoint.nonceRange.consumed, 2);
  assert.equal(checkpoint.lastShare.nonce, 11);
  const resumed = supervisor.resumeWorker("w1", () => {});
  assert.equal(resumed.checkpoint.nextNonce, 12);
});
