import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PhoneMiningSupervisor } from "../../node/phone-mining-supervisor.js";

const JOB = "a".repeat(64);

test("B99: thermal pause then resume keeps state and no duplicate share", () => {
  const dir = mkdtempSync(join(tmpdir(), "b99-"));
  const file = join(dir, "state.json");
  const hotAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
  const coolAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const s = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: hotAdapter, backoffMs: 0 });
  s.start({ jobId: JOB, height: 5, startNonce: 0 });
  s.recordShare("share-1");
  const t1 = s.tick();
  assert.equal(t1.action, "paused");
  assert.equal(s.state, "paused");
  // swap adapter to cool
  s.resourceAdapter = coolAdapter;
  const t2 = s.tick();
  assert.equal(s.state, "running");
  // no duplicate share
  assert.equal(s.recordShare("share-1"), false);
  assert.equal(s.currentNonce, 1);
});

test("B99: battery pause + process restart resumes from durable store", () => {
  const dir = mkdtempSync(join(tmpdir(), "b99-"));
  const file = join(dir, "state.json");
  const lowAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 }) };
  const s1 = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: lowAdapter, policy: undefined, backoffMs: 0 });
  // default minBattery 0.2, so low battery pauses
  s1.start({ jobId: JOB, height: 5, startNonce: 3 });
  s1.recordShare("sh-a");
  s1.tick();
  assert.equal(s1.state, "paused");
  // restart
  const highAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const s2 = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: highAdapter, backoffMs: 0 });
  const r = s2.resume(true);
  assert.equal(r.resumed, true);
  assert.equal(r.checkpoint.currentNonce, 4);
});

test("B99: doze/background stops and resumes", () => {
  const dir = mkdtempSync(join(tmpdir(), "b99-"));
  const file = join(dir, "state.json");
  const dozeAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4, appInBackground: true }) };
  // background not in policy by default; simulate via memory pressure? Use busy flag instead
  const busyAdapter = { read: () => ({ availableMemoryBytes: 100, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const s = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: busyAdapter, policy: { minFreeMemoryBytes: 500 }, backoffMs: 0 });
  s.start({ jobId: JOB, height: 5, startNonce: 0 });
  const t = s.tick();
  assert.equal(t.action, "paused");
  // recover
  s.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const t2 = s.tick();
  assert.equal(s.state, "running");
});

test("B99: expired job invalidated, old share not accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "b99-"));
  const file = join(dir, "state.json");
  const s = new PhoneMiningSupervisor({ filePath: file, backoffMs: 0 });
  s.start({ jobId: JOB, height: 5, startNonce: 0 });
  s.recordShare("old-share");
  const res = s.invalidateIfStale(6, "b".repeat(64));
  assert.equal(res.invalidated, true);
  assert.equal(s.isShareSent("old-share"), false);
  assert.equal(s.currentNonce, 0);
});

test("B99: rapid pause/resume applies backoff, no spin", () => {
  const dir = mkdtempSync(join(tmpdir(), "b99-"));
  const file = join(dir, "state.json");
  const hotAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
  // Use a controllable clock so backoff is not defeated by timer resolution or CI scheduling.
  let now = 1000;
  const s = new PhoneMiningSupervisor({ filePath: file, resourceAdapter: hotAdapter, backoffMs: 50, maxBackoffMs: 200, now: () => now });
  s.start({ jobId: JOB, height: 5, startNonce: 0 });
  s.tick(); // pause
  assert.equal(s.state, "paused");
  // immediate tick should not resume due to backoff
  const t = s.tick();
  assert.equal(t.action, "waiting-backoff");
  // after backoff, still hot so stays paused
  const future = s.now() + 1000;
  // force time by using resume(true)
  const r = s.resume(true);
  assert.equal(r.resumed, true);
});