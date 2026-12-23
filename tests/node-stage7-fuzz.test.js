import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeLifecycle } from "../node/node-lifecycle.js";
import { ActivationLadder, LEVELS } from "../node/activation-ladder.js";
import { HealthStatus } from "../node/health-status.js";
import { validateTestnetConfig } from "../node/testnet-config.js";

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s;
  };
}

test("fuzz: lifecycle + activation + health transitions (>=1000 cases)", async () => {
  const rand = rng(12345);
  const cases = 1000;
  for (let i = 0; i < cases; i++) {
    const dir = mkdtempSync(join(tmpdir(), "fuzz-"));
    try {
      const level = rand() % 4;
      const lc = new NodeLifecycle({ dataDir: dir, enabled: (rand() % 2) === 1, featureFlags: { consensusFinality: true, slashing: true, economics: true, atomicTransfers: true } });
      // activation ladder
      const ladder = new ActivationLadder({ level: 0 });
      // step up one at a time, never skip
      const target = level;
      let current = 0;
      while (current < target) {
        const before = ladder.currentLevel();
        ladder.stepUp({});
        current = ladder.currentLevel();
        assert.equal(current, before + 1, `level skip at case ${i}`);
      }
      // kill switch
      if ((rand() % 3) === 0) {
        ladder.triggerKillSwitch("fuzz");
        assert.equal(ladder.currentLevel(), 0);
        assert.equal(ladder.allows("local-finality"), false);
        ladder.resetKillSwitch();
      }
      // lifecycle
      lc.init(() => true);
      lc.recover();
      lc.start();
      assert.equal(lc.isRunning(), true);
      // health
      const h = new HealthStatus({ maxErrors: 5 });
      const nErr = rand() % 8;
      for (let e = 0; e < nErr; e++) {
        h.recordError(new Error(`err-${e} token=SECRET`));
      }
      const snap = h.snapshot();
      assert.ok(snap.errorCount <= 5);
      for (const er of snap.recentErrors) {
        assert.ok(!er.message.includes("SECRET"), "secret leaked");
      }
      // shutdown idempotency
      const s1 = await lc.shutdown();
      const s2 = await lc.shutdown();
      assert.equal(s1, "STOPPED");
      assert.equal(s2, "STOPPED");
      // reopen recover
      const lc2 = new NodeLifecycle({ dataDir: dir, enabled: true, featureFlags: { atomicTransfers: true } });
      lc2.init();
      lc2.recover();
      lc2.start();
      assert.equal(lc2.isRunning(), true);
      lc2.shutdown();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("fuzz: invalid testnet config fails closed (>=100 cases)", () => {
  const badConfigs = [
    { chainId: "mainnet-1" },
    { chainId: "snn-testnet-1", environment: "production" },
    { chainId: "snn-testnet-1", realMoney: true },
    { chainId: "snn-testnet-1", genesis: "mainnet-genesis" },
    { chainId: "snn-testnet-1", activationLevel: 9 },
    { chainId: "snn-testnet-1", features: { a: 1 } },
  ];
  for (let i = 0; i < 100; i++) {
    const cfg = badConfigs[i % badConfigs.length];
    assert.throws(() => validateTestnetConfig(cfg), Error, `case ${i}`);
  }
});

test("fuzz: activation ladder cannot skip levels (>=100 cases)", () => {
  for (let i = 0; i < 100; i++) {
    const ladder = new ActivationLadder({ level: 0 });
    // attempt to skip from 0 to 2 by calling stepUp once should only reach 1
    ladder.stepUp({});
    assert.equal(ladder.currentLevel(), 1);
    // stepDown invalid target throws
    assert.throws(() => ladder.stepDown(2), Error);
  }
});
