import { test } from "node:test";
import assert from "node:assert/strict";
import { PhoneMiningSupervisor } from "../node/phone-mining-supervisor.js";

function adapter(reading) {
  return { read: () => reading };
}

const JOB = { jobId: "a".repeat(64), height: 1 };

test("B114: phone supervisor thresholds configurable from settings", () => {
  const reading = { availableMemoryBytes: 50, freeMemoryBytes: 50, cpuLoad: 0.9, batteryLevel: 0.1, charging: false, thermalState: "hot", cpuCount: 4 };
  const sup = new PhoneMiningSupervisor({
    resourceAdapter: adapter(reading),
    mode: "test",
    maxCpuShare: 0.5,
    minFreeMemoryBytes: 100,
    thermalStopState: "warm",
    minBatteryLevel: 0.2,
  });
  sup.start(JOB);
  const r = sup.tick();
  assert.equal(r.action, "paused");
});

test("B114: phone supervisor high CPU pauses", () => {
  const reading = { availableMemoryBytes: 1000, freeMemoryBytes: 1000, cpuLoad: 0.95, batteryLevel: 0.9, charging: true, thermalState: "normal", cpuCount: 4 };
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter(reading), mode: "test", maxCpuShare: 0.5 });
  sup.start(JOB);
  assert.equal(sup.tick().action, "paused");
});

test("B114: phone supervisor low memory pauses", () => {
  const reading = { availableMemoryBytes: 10, freeMemoryBytes: 10, cpuLoad: 0.1, batteryLevel: 0.9, charging: true, thermalState: "normal", cpuCount: 4 };
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter(reading), mode: "test", minFreeMemoryBytes: 100 });
  sup.start(JOB);
  assert.equal(sup.tick().action, "paused");
});

test("B114: phone supervisor thermal pauses", () => {
  const reading = { availableMemoryBytes: 1000, freeMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.9, charging: true, thermalState: "hot", cpuCount: 4 };
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter(reading), mode: "test", thermalStopState: "warm" });
  sup.start(JOB);
  assert.equal(sup.tick().action, "paused");
});

test("B114: phone supervisor low battery pauses", () => {
  const reading = { availableMemoryBytes: 1000, freeMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 };
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter(reading), mode: "test", minBatteryLevel: 0.2 });
  sup.start(JOB);
  assert.equal(sup.tick().action, "paused");
});

test("B114: default phone supervisor does not stop mining on CI/desktop", () => {
  const sup = new PhoneMiningSupervisor({ mode: "test" });
  sup.start(JOB);
  assert.equal(sup.tick().action, "running");
});
