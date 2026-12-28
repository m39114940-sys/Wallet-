import { test } from "node:test";
import assert from "node:assert/strict";
import { createBrowserResourceAdapter } from "../mining/browser-core.js";
import { MiningWorkerSupervisor, PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";
import { MiningSupervisor } from "../node/mining-supervisor.js";

function makeNavigator(battery) {
  const bat = { level: battery.level, charging: battery.charging, addEventListener() {} };
  const nav = { getBattery: async () => bat, hardwareConcurrency: 4, deviceMemory: 4, _bat: bat };
  const doc = { visibilityState: "visible" };
  return { nav, doc, bat };
}

test("B57 browser adapter + supervisor integration", async () => {
  const { nav, doc, bat } = makeNavigator({ level: 0.9, charging: true });
  const adapter = createBrowserResourceAdapter({ navigator: nav, document: doc, pressureState: "normal" });
  await adapter.init();
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2, thermalStopState: "hot", maxWorkers: 2 });
  const supervisor = new MiningWorkerSupervisor({ resourceAdapter: adapter, policy, mode: "production" });
  const transport = { issueJob() { return {}; }, submitShare() { return { accepted: true }; } };
  const miningSupervisor = new MiningSupervisor({ transport, phoneResourceSupervisor: supervisor, mode: "production" });

  supervisor.startWorker("w1", () => {});
  assert.equal(supervisor.workers.size, 1);

  // Low battery and not charging stops mining and removes workers.
  bat.level = 0.15;
  bat.charging = false;
  adapter.updateBattery(bat);
  const low = supervisor.enforce();
  assert.equal(low.ok, false);
  assert.equal(low.reason, "PHONE_RESOURCE_STOP_BATTERY");
  assert.equal(supervisor.workers.size, 0);
  assert.throws(() => miningSupervisor.submitShare("w1", "job", 1, "sig"), /PHONE_RESOURCE_STOP_BATTERY|MINING_PHONE_RESOURCE_UNAVAILABLE/);

  // Charging resumes mining with hysteresis.
  bat.charging = true;
  adapter.updateBattery(bat);
  const resumed = supervisor.enforce();
  assert.equal(resumed.ok, true);
  supervisor.startWorker("w2", () => {});
  assert.equal(supervisor.workers.size, 1);

  // Critical thermal stops mining.
  adapter.updatePressure("critical");
  const hot = supervisor.enforce();
  assert.equal(hot.ok, false);
  assert.equal(hot.reason, "PHONE_RESOURCE_STOP_THERMAL");
  assert.equal(supervisor.workers.size, 0);

  // Return to nominal resumes with hysteresis.
  adapter.updatePressure("normal");
  const cool = supervisor.enforce();
  assert.equal(cool.ok, true);

  // Hidden tab throttles mining.
  doc.visibilityState = "hidden";
  const adapter2 = createBrowserResourceAdapter({ navigator: nav, document: doc, pressureState: "normal" });
  await adapter2.init();
  const supervisor2 = new MiningWorkerSupervisor({ resourceAdapter: adapter2, policy: new PhoneResourcePolicy({ minBatteryLevel: 0.2, maxWorkers: 2 }), mode: "production" });
  supervisor2.startWorker("w3", () => {});
  const hidden = supervisor2.enforce();
  assert.equal(hidden.ok, true);
  assert.equal(hidden.decision, "throttle");
});
