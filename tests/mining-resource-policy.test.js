import test from "node:test";
import assert from "node:assert/strict";
import { evaluateMiningEligibility } from "../node/mining-resource-policy.js";

const phone = (overrides = {}) => ({
  deviceClass: "phone", platform: "android", totalMemoryMB: 4096,
  availableMemoryMB: 1600, cpuCores: 8, optIn: true,
  thermalState: "normal", foreground: true,
  battery: { level: 0.8, charging: false }, ...overrides,
});
const desktop = (overrides = {}) => ({
  deviceClass: "desktop", platform: "linux", totalMemoryMB: 16384,
  availableMemoryMB: 8192, cpuCores: 8, optIn: true,
  thermalState: "normal", foreground: true, ...overrides,
});

test("2 GB phone remains observer even when user opts in", () => {
  const result = evaluateMiningEligibility(phone({ totalMemoryMB: 2048, availableMemoryMB: 1500 }));
  assert.equal(result.allowed, false);
  assert.equal(result.reason, "PHONE_MEMORY_BELOW_MINIMUM");
});

test("phone requires explicit opt-in", () => {
  assert.equal(evaluateMiningEligibility(phone({ optIn: false })).reason, "USER_OPT_IN_REQUIRED");
});

test("phone mining is blocked while backgrounded", () => {
  assert.equal(evaluateMiningEligibility(phone({ foreground: false })).reason, "PHONE_MUST_REMAIN_FOREGROUND");
});

test("phone mining is blocked on low battery unless charging", () => {
  assert.equal(evaluateMiningEligibility(phone({ battery: { level: 0.2, charging: false } })).reason, "BATTERY_BELOW_MINIMUM");
  assert.equal(evaluateMiningEligibility(phone({ battery: { level: 0.2, charging: true } })).allowed, true);
});

test("phone mining is blocked when thermal state is unknown or hot", () => {
  assert.equal(evaluateMiningEligibility(phone({ thermalState: "unknown" })).reason, "THERMAL_STATE_UNKNOWN");
  assert.equal(evaluateMiningEligibility(phone({ thermalState: "hot" })).reason, "THERMAL_LIMIT");
});

test("phone worker receives a strict low duty cap", () => {
  const result = evaluateMiningEligibility(phone());
  assert.equal(result.allowed, true);
  assert.equal(result.mode, "low-duty-worker");
  assert.equal(result.maxCpuDutyPercent, 10);
  assert.equal(result.mayBecomeValidator, false);
  assert.equal(result.mayBecomeWitness, false);
});

test("desktop worker has separate resource thresholds and cap", () => {
  const result = evaluateMiningEligibility(desktop());
  assert.equal(result.allowed, true);
  assert.equal(result.mode, "desktop-worker");
  assert.equal(result.maxCpuDutyPercent, 35);
});

test("server worker remains a worker, never a validator or Witness", () => {
  const result = evaluateMiningEligibility(desktop({ deviceClass: "server" }));
  assert.equal(result.mode, "server-worker");
  assert.equal(result.maxCpuDutyPercent, 50);
  assert.equal(result.mayBecomeValidator, false);
  assert.equal(result.mayBecomeWitness, false);
});

test("low available memory and low CPU block desktop mining", () => {
  assert.equal(evaluateMiningEligibility(desktop({ availableMemoryMB: 512 })).reason, "AVAILABLE_MEMORY_LOW");
  assert.equal(evaluateMiningEligibility(desktop({ cpuCores: 2 })).reason, "CPU_CAPABILITY_LOW");
});

test("rejects malformed profiles and accessor-backed properties", () => {
  assert.throws(() => evaluateMiningEligibility({ ...phone(), unexpected: true }), /MINING_PROFILE_INVALID/);
  const hostile = phone();
  Object.defineProperty(hostile, "optIn", { enumerable: true, get() { throw new Error("must not execute"); } });
  assert.throws(() => evaluateMiningEligibility(hostile), /MINING_PROFILE_INVALID/);
});

test("result explicitly states telemetry is not authority", () => {
  const result = evaluateMiningEligibility(phone());
  assert.equal(result.telemetryIsAuthority, false);
});
