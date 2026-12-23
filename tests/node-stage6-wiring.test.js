import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

async function makeGenesis(chainId = "snn-stage6-wiring") {
  const keys = [];
  for (let i = 0; i < 2; i++) keys.push(await generateValidatorKey());
  return createGenesisConfig({
    chainId,
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
  });
}

test("ChainNode exposes Stage 6 lifecycle, health and activation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s6w-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({ dataDir: dir, genesis: g });
    assert.equal(typeof node.lifecycle, "object");
    assert.equal(typeof node.health, "object");
    assert.equal(typeof node.activation, "object");
    assert.equal(node.activationLevelValue(), 0);
    await node.init();
    assert.equal(node.lifecycleState(), "RECOVERED");
    assert.equal(node.healthSnapshot().ok, true);
    node.start();
    assert.equal(node.lifecycle.isRunning(), true);
    assert.equal(node.lifecycleState(), "RUNNING");
    await node.close();
    assert.equal(node.lifecycleState(), "STOPPED");
    assert.equal(node.healthSnapshot().errorCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode graceful shutdown and reopen recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s6w-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    node.start();
    const tipHash = node.tip.hash;
    await node.close();
    assert.equal(node.closed, true);
    const reopened = new ChainNode({ dataDir: dir, genesis: g });
    await reopened.init();
    assert.equal(reopened.tip.hash, tipHash);
    reopened.start();
    assert.equal(reopened.lifecycle.isRunning(), true);
    await reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode testnet config wiring validates and sets activation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s6w-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({
      dataDir: dir,
      genesis: g,
      testnetConfig: { chainId: "snn-testnet-1", environment: "testnet", activationLevel: 2 },
    });
    await node.init();
    assert.equal(node.activationLevelValue(), 2);
    assert.equal(node.hasCapability("local-finality"), true);
    assert.equal(node.hasCapability("testnet-gossip"), false);
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode bad testnet config fails closed on init", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s6w-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({
      dataDir: dir,
      genesis: g,
      testnetConfig: { chainId: "mainnet-1" },
    });
    await assert.rejects(() => node.init(), Error);
    assert.equal(node.initialized, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChainNode close is idempotent-ish and records no health errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s6w-"));
  try {
    const g = await makeGenesis();
    const node = new ChainNode({ dataDir: dir, genesis: g });
    await node.init();
    node.start();
    await node.close();
    const snap = node.healthSnapshot();
    assert.equal(snap.ok, true);
    assert.equal(snap.errorCount, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
