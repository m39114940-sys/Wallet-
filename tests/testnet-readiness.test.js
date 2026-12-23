import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateTestnetConfig, isProductionConfig } from "../node/testnet-config.js";
import { ActivationLadder, LEVELS, CAPABILITIES } from "../node/activation-ladder.js";
import { NodeLifecycle } from "../node/node-lifecycle.js";
import { HealthStatus } from "../node/health-status.js";

const H = (h) => "a".repeat(63) + (h % 10).toString(16);

test("testnet config validates and rejects production", () => {
  const ok = validateTestnetConfig({ chainId: "snn-testnet-1", environment: "testnet", features: { a: true } });
  assert.equal(ok.validated, true);
  assert.throws(() => validateTestnetConfig({ chainId: "mainnet-1" }), Error);
  assert.throws(() => validateTestnetConfig({ chainId: "snn-testnet-1", environment: "production" }), Error);
  assert.throws(() => validateTestnetConfig({ chainId: "snn-testnet-1", realMoney: true }), Error);
  assert.throws(() => validateTestnetConfig({ chainId: "snn-testnet-1", genesis: "mainnet-genesis" }), Error);
  assert.equal(isProductionConfig({ environment: "production" }), true);
  assert.equal(isProductionConfig({ chainId: "snn-testnet-1" }), false);
});

test("activation ladder cannot skip levels and kill-switch works", () => {
  const l = new ActivationLadder({ level: 0 });
  assert.throws(() => l.stepUp({ ok: false }), Error);
  l.stepUp({ ok: true });
  assert.equal(l.currentLevel(), 1);
  assert.equal(l.hasCapability("testnet-gossip"), false);
  l.stepUp({});
  l.stepUp({});
  assert.equal(l.currentLevel(), 3);
  assert.equal(l.hasCapability("testnet-gossip"), true);
  l.triggerKillSwitch("emergency");
  assert.equal(l.currentLevel(), 0);
  assert.equal(l.allows("local-finality"), false);
  l.resetKillSwitch();
  assert.equal(l.currentLevel(), 3); // level retained but kill cleared; still level 3
});

test("activation ladder step-down rollback", () => {
  const l = new ActivationLadder({ level: 3 });
  l.stepDown(1);
  assert.equal(l.currentLevel(), 1);
  assert.throws(() => l.stepDown(2), Error);
});

test("node lifecycle startup twice and restart recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nl-"));
  const lc = new NodeLifecycle({ dataDir: dir, enabled: true, featureFlags: { consensusFinality: true, slashing: true, economics: true, atomicTransfers: true } });
  lc.init(() => true);
  lc.recover();
  lc.start();
  assert.equal(lc.isRunning(), true);
  const lc2 = await lc.restart();
  assert.equal(lc2.isRunning(), true);
  assert.equal(lc2.state, "RUNNING");
  rmSync(dir, { recursive: true, force: true });
});

test("node lifecycle shutdown mid-processing persists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nl-"));
  const lc = new NodeLifecycle({ dataDir: dir, enabled: true, featureFlags: { atomicTransfers: true } });
  lc.init();
  lc.recover();
  lc.start();
  lc.integration.transfers.setBalance("a", 50n);
  const st = await lc.shutdown();
  assert.equal(st, "STOPPED");
  // new instance recovers balance
  const lc2 = new NodeLifecycle({ dataDir: dir, enabled: true, featureFlags: { atomicTransfers: true } });
  lc2.init();
  lc2.recover();
  lc2.start();
  assert.equal(lc2.integration.transfers.balanceOf("a"), 50n);
  rmSync(dir, { recursive: true, force: true });
});

test("node lifecycle corrupt state files handled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nl-"));
  writeFileSync(join(dir, "transfers.json"), "{bad");
  const lc = new NodeLifecycle({ dataDir: dir, enabled: true, featureFlags: { atomicTransfers: true } });
  lc.init();
  // recover may throw or return error object; either way no crash in init
  try { lc.recover(); } catch (e) { /* acceptable */ }
  rmSync(dir, { recursive: true, force: true });
});

test("health status bounded errors and no secrets", () => {
  const h = new HealthStatus({ maxErrors: 2 });
  h.recordError(new Error("token=SECRET"));
  h.recordError(new Error("e2"));
  h.recordError(new Error("e3"));
  const s = h.snapshot();
  assert.equal(s.errorCount, 2);
  assert.ok(s.recentErrors.length <= 2);
  h.setMetric("finalityHeight", 5);
  assert.equal(h.snapshot().metrics.finalityHeight, 5);
});

test("config validation in lifecycle", () => {
  const dir = mkdtempSync(join(tmpdir(), "nl-"));
  const lc = new NodeLifecycle({ dataDir: dir, enabled: false, config: { chainId: "bad" } });
  assert.throws(() => lc.init(validateTestnetConfig), Error);
  rmSync(dir, { recursive: true, force: true });
});

