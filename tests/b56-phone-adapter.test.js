import { test } from "node:test";
import assert from "node:assert/strict";
import { BrowserPhoneResourceAdapter } from "../mining/phone-resource-adapter.js";
import { PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";

function makeNavigator(battery, { hidden = false, pressure = null } = {}) {
  const batteryObj = {
    level: battery.level,
    charging: battery.charging,
    addEventListener() {},
  };
  const nav = {
    getBattery: async () => batteryObj,
    hardwareConcurrency: 4,
    deviceMemory: 4,
    _batteryObj: batteryObj,
  };
  const doc = { visibilityState: hidden ? "hidden" : "visible" };
  const adapter = new BrowserPhoneResourceAdapter({ navigator: nav, document: doc, pressureState: pressure });
  return { adapter, nav, doc, batteryObj };
}

test("B56 phone adapter: low battery not charging stops mining", async () => {
  const { adapter } = makeNavigator({ level: 0.1, charging: false });
  await adapter.init();
  const reading = adapter.read();
  assert.equal(reading.batteryLevel, 0.1);
  assert.equal(reading.charging, false);
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2 });
  const evaluation = policy.evaluate(reading, 0);
  assert.equal(evaluation.ok, false);
  assert.equal(evaluation.reason, "PHONE_RESOURCE_STOP_BATTERY");
});

test("B56 phone adapter: charging resumes mining", async () => {
  const { adapter, nav } = makeNavigator({ level: 0.1, charging: false });
  await adapter.init();
  nav._batteryObj.charging = true;
  nav._batteryObj.level = 0.1;
  adapter.updateBattery(nav._batteryObj);
  const reading = adapter.read();
  assert.equal(reading.charging, true);
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2 });
  const evaluation = policy.evaluate(reading, 0);
  assert.equal(evaluation.ok, true);
});

test("B56 phone adapter: critical pressure stops mining", async () => {
  const { adapter } = makeNavigator({ level: 0.9, charging: false }, { pressure: "critical" });
  await adapter.init();
  const reading = adapter.read();
  assert.equal(reading.thermalState, "critical");
  const policy = new PhoneResourcePolicy({ thermalStopState: "hot" });
  const evaluation = policy.evaluate(reading, 0);
  assert.equal(evaluation.ok, false);
  assert.equal(evaluation.reason, "PHONE_RESOURCE_STOP_THERMAL");
});

test("B56 phone adapter: invalid battery readings throw explicitly", async () => {
  for (const level of [NaN, 1.5, -0.2]) {
    const nav = {
      getBattery: async () => ({ level, charging: false }),
      hardwareConcurrency: 4,
      deviceMemory: 4,
    };
    const doc = { visibilityState: "visible" };
    const adapter = new BrowserPhoneResourceAdapter({ navigator: nav, document: doc });
    await adapter.init();
    assert.throws(() => adapter.read(), (err) => err.code === "PHONE_RESOURCE_ADAPTER_INVALID");
  }
});

test("B56 phone adapter: hidden visibility throttles mining", async () => {
  const { adapter } = makeNavigator({ level: 0.9, charging: true }, { hidden: true });
  await adapter.init();
  const reading = adapter.read();
  assert.equal(reading.visibilityState, "hidden");
  assert.equal(reading.thermalState, "warm");
  const policy = new PhoneResourcePolicy({ minBatteryLevel: 0.2 });
  const evaluation = policy.evaluate(reading, 0);
  assert.equal(evaluation.decision, "throttle");
});

test("B56 phone adapter: missing APIs are unavailable without exception", async () => {
  const nav = {};
  const doc = {};
  const adapter = new BrowserPhoneResourceAdapter({ navigator: nav, document: doc });
  await adapter.init();
  const reading = adapter.read();
  assert.equal(reading.batteryLevel, null);
  assert.equal(reading.batteryStatus, "unavailable");
  assert.equal(reading.cpuLoad, null);
  assert.doesNotThrow(() => reading);
});
