import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PhoneMiningSupervisor } from "../node/phone-mining-supervisor.js";
import { MiningWorkerSupervisor } from "../node/phone-resource-supervisor.js";

const JOB = "a".repeat(64);

function goodAdapter() {
  return { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, screenState: "on" }) };
}

test("B144: worker supervisor starts within the limit and refuses to exceed it", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1, resourceAdapter: goodAdapter() });
  const first = supervisor.startWorker("w1", () => {});
  assert.equal(first.state, "running");
  assert.equal(supervisor.workerState("w1"), "running");
  assert.throws(() => supervisor.startWorker("w2", () => {}), (e) => e.code === "PHONE_RESOURCE_MAX_WORKERS");
});

test("B144: a dead worker is restarted once", () => {
  const supervisor = new MiningWorkerSupervisor({ maxWorkers: 1, resourceAdapter: goodAdapter(), autoRestart: true, maxRestarts: 1 });
  supervisor.startWorker("w1", () => {});
  supervisor.markWorkerDead("w1", "worker died");
  assert.equal(supervisor.workerState("w1"), "running");
  const restarted = supervisor.workerStates.get("w1");
  assert.equal(restarted.restartCount, 1);
  supervisor.markWorkerDead("w1", "worker died again");
  assert.equal(supervisor.workerState("w1"), "failed");
});

test("B144: high thermal pauses and resumes when it clears", () => {
  const dir = mkdtempSync(join(tmpdir(), "b144-thermal-"));
  const file = join(dir, "state.json");
  let reading = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4, screenState: "on" };
  const adapter = { read: () => reading };
  const sup = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: adapter, backoffMs: 0, mode: "test" });
  sup.start({ jobId: JOB, height: 5, startNonce: 0 });
  assert.equal(sup.tick().action, "paused");
  reading = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, screenState: "on" };
  sup.tick();
  assert.equal(sup.state, "running");
});

test("B144: low battery pauses when not charging and does not pause when charging", () => {
  const notCharging = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4, screenState: "on" };
  const charging = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: true, thermalState: "normal", cpuCount: 4, screenState: "on" };
  const sup1 = new PhoneMiningSupervisor({ resourceAdapter: { read: () => notCharging }, backoffMs: 0, mode: "test", minBatteryLevel: 0.2 });
  sup1.start({ jobId: JOB, height: 5, startNonce: 0 });
  assert.equal(sup1.tick().action, "paused");
  const sup2 = new PhoneMiningSupervisor({ resourceAdapter: { read: () => charging }, backoffMs: 0, mode: "test", minBatteryLevel: 0.2 });
  sup2.start({ jobId: JOB, height: 5, startNonce: 0 });
  assert.equal(sup2.tick().action, "running");
});

test("B144: CPU ceiling pauses and resumes", () => {
  const dir = mkdtempSync(join(tmpdir(), "b144-cpu-"));
  const file = join(dir, "state.json");
  let reading = { availableMemoryBytes: 1000, cpuLoad: 0.9, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, screenState: "on" };
  const adapter = { read: () => reading };
  const sup = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: adapter, backoffMs: 0, mode: "test", maxCpuShare: 0.5 });
  sup.start({ jobId: JOB, height: 5, startNonce: 0 });
  assert.equal(sup.tick().action, "paused");
  reading = { availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, screenState: "on" };
  sup.tick();
  assert.equal(sup.state, "running");
});

test("B144: a failed adapter keeps mining off and does not crash", () => {
  const adapter = { read: () => { throw new Error("adapter failed"); } };
  const sup = new PhoneMiningSupervisor({ resourceAdapter: adapter, backoffMs: 0, mode: "test" });
  sup.start({ jobId: JOB, height: 5, startNonce: 0 });
  assert.doesNotThrow(() => sup.tick());
  assert.notEqual(sup.state, "running");
});

test("B144: resume after restart keeps the same job and rejects a stale job", () => {
  const dir = mkdtempSync(join(tmpdir(), "b144-resume-"));
  const file = join(dir, "state.json");
  const low = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4, screenState: "on" }) };
  const high = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, screenState: "on" }) };
  const s1 = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: low, backoffMs: 0, mode: "test" });
  s1.start({ jobId: JOB, height: 5, startNonce: 3 });
  s1.recordShare("sh-a");
  s1.tick();
  assert.equal(s1.state, "paused");
  const s2 = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: high, backoffMs: 0, mode: "test" });
  const r = s2.resume(true);
  assert.equal(r.resumed, true);
  assert.equal(r.checkpoint.currentNonce, 4);
  assert.equal(s2.jobId, JOB);
  const stale = s2.invalidateIfStale(6, "b".repeat(64));
  assert.equal(stale.invalidated, true);
  assert.equal(s2.isShareSent("sh-a"), false);
});
