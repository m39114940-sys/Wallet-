import { test } from "node:test";
import assert from "node:assert/strict";
import { PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";

test("android harness: low battery pauses mining", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2, thermalStopState: "hot", maxWorkers: 2, reducedMaxWorkers: 1 });
  const decision = policy.evaluate({ availableMemoryBytes: 1024 * 1024 * 100, cpuCount: 4, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuLoad: 0.1 }, 0, null);
  assert.equal(decision.decision, "pause");
});

test("android harness: hot thermal pauses mining", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2, thermalStopState: "hot", maxWorkers: 2, reducedMaxWorkers: 1 });
  const decision = policy.evaluate({ availableMemoryBytes: 1024 * 1024 * 100, cpuCount: 4, batteryLevel: 0.8, charging: false, thermalState: "hot", cpuLoad: 0.1 }, 0, null);
  assert.equal(decision.decision, "pause");
});

test("android harness: healthy device allows mining", () => {
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2, thermalStopState: "hot", maxWorkers: 2, reducedMaxWorkers: 1 });
  const decision = policy.evaluate({ availableMemoryBytes: 1024 * 1024 * 100, cpuCount: 4, batteryLevel: 0.8, charging: false, thermalState: "normal", cpuLoad: 0.1 }, 0, null);
  assert.notEqual(decision.decision, "pause");
});
