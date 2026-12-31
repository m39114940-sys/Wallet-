import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PhoneMiningSupervisor } from "../node/phone-mining-supervisor.js";

const JOB = "a".repeat(64);

test("B118 phone: stop persists and restart loads stopped state", () => {
  const dir = mkdtempSync(join(tmpdir(), "b118phone-"));
  const file = join(dir, "state.json");
  const s1 = new PhoneMiningSupervisor({ filePath: file, backoffMs: 0 });
  s1.start({ jobId: JOB, height: 5, startNonce: 0 });
  s1.recordShare("sh-1");
  const st = s1.stop("user-stop");
  assert.equal(st.state, "stopped");
  const s2 = new PhoneMiningSupervisor({ filePath: file, backoffMs: 0 });
  assert.equal(s2.state, "stopped");
  assert.equal(s2.currentNonce, 1);
});

test("B118 phone: restart resumes from durable store", () => {
  const dir = mkdtempSync(join(tmpdir(), "b118phone-"));
  const file = join(dir, "state.json");
  const low = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 }) };
  const high = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const s1 = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: low, backoffMs: 0 });
  s1.start({ jobId: JOB, height: 5, startNonce: 3 });
  s1.recordShare("sh-a");
  s1.tick();
  assert.equal(s1.state, "paused");
  const s2 = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: high, backoffMs: 0 });
  const r = s2.resume(true);
  assert.equal(r.resumed, true);
  assert.equal(r.checkpoint.currentNonce, 4);
  assert.ok(s2.status().limits);
  assert.equal(s2.status().limits.minBatteryLevel, 0.2);
});

test("B118 phone: status records battery/heat/cpu limits", () => {
  const dir = mkdtempSync(join(tmpdir(), "b118phone-"));
  const file = join(dir, "state.json");
  const s = new PhoneMiningSupervisor({ filePath: file, backoffMs: 0, maxCpuShare: 0.5, thermalStopState: "warm", minBatteryLevel: 0.3, maxWorkers: 2 });
  const st = s.status();
  assert.equal(st.limits.maxCpuShare, 0.5);
  assert.equal(st.limits.thermalStopState, "warm");
  assert.equal(st.limits.minBatteryLevel, 0.3);
  assert.equal(st.limits.maxWorkers, 2);
});
