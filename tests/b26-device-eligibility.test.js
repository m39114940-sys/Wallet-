import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningSupervisor, NodeDeviceResourceAdapter, DeviceEligibilityPolicy } from "../node/mining-supervisor.js";

test("B26 device: a device below the policy floor is refused with a code", () => {
  const adapter = { read: () => ({ totalMemoryBytes: 1, freeMemoryBytes: 1, cpuCount: 1 }) };
  const policy = new DeviceEligibilityPolicy({ minTotalMemoryBytes: 100, minFreeMemoryBytes: 10, minCpuCount: 2 });
  const transport = { issueJob() { return { jobId: "j" }; }, submitShare() { return { accepted: true }; }, registerMiner() { return { ok: true }; } };
  const supervisor = new MiningSupervisor({ transport, policy, deviceAdapter: adapter });
  assert.throws(() => supervisor.ensureEligible(), (e) => e.code === "MINING_DEVICE_BELOW_POLICY_FLOOR");
});

test("B26 device: node adapter reads memory and CPU", () => {
  const adapter = new NodeDeviceResourceAdapter();
  const r = adapter.read();
  assert.ok(Number.isSafeInteger(r.totalMemoryBytes) && r.totalMemoryBytes > 0);
  assert.ok(Number.isSafeInteger(r.cpuCount) && r.cpuCount >= 1);
});
