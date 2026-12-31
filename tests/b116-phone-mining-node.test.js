import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";

async function makeGenesis() {
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId: "b116-phone-node",
    timestamp: Date.now(),
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  return { genesis, validator };
}

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b116-phone-node-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("B116 phone node: supervisor is wired and reports status", async () => {
  const { genesis, validator } = await makeGenesis();
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      assert.ok(node.phoneMiningSupervisor, "supervisor missing");
      const st = node.status();
      assert.equal(st.phoneMiningSupervisor, true);
      assert.ok(st.phoneMining, "phone mining status missing");
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});

test("B116 phone node: hot resource pauses and resume keeps checkpoint", async () => {
  const { genesis, validator } = await makeGenesis();
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const sup = node.phoneMiningSupervisor;
      const job = "a".repeat(64);
      sup.stop();
      sup.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
      sup.start({ jobId: job, height: 1, startNonce: 0 });
      sup.recordShare("share-1");
      // swap adapter to hot
      sup.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "hot", cpuCount: 4 }) };
      const t = sup.tick();
      assert.equal(t.action, "paused");
      assert.equal(sup.state, "paused");
      // resume
      sup.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
      const r = sup.resume(true);
      assert.equal(r.resumed, true);
      // no duplicate share after resume
      assert.equal(sup.recordShare("share-1"), false);
      assert.equal(sup.currentNonce, 1);
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});

test("B116 phone node: low battery stops and resume after restart preserves nonce", async () => {
  const { genesis, validator } = await makeGenesis();
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const sup = node.phoneMiningSupervisor;
      const job = "b".repeat(64);
      sup.stop();
      sup.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
      sup.start({ jobId: job, height: 2, startNonce: 3 });
      sup.recordShare("sh-a");
      const low = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 0.1, charging: false, thermalState: "normal", cpuCount: 4 }) };
      sup.resourceAdapter = low;
      sup.tick();
      assert.equal(sup.state, "paused");
      // persist + restart
      sup.save();
      node.stop();
      await node.close().catch(() => {});
    } catch (e) {
      try { node.stop(); } catch {}
      await node.close().catch(() => {});
      throw e;
    }
    // reopen node
    const node2 = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node2.init();
      const sup2 = node2.phoneMiningSupervisor;
      const high = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
      sup2.resourceAdapter = high;
      const r = sup2.resume(true);
      assert.equal(r.resumed, true);
      assert.equal(r.checkpoint.currentNonce, 4);
    } finally {
      node2.stop();
      await node2.close().catch(() => {});
    }
  });
});

test("B116 phone node: CPU limit rejects over threshold", async () => {
  const { genesis, validator } = await makeGenesis();
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const sup = node.phoneMiningSupervisor;
      sup.stop();
      sup.resourceAdapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.9, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
      const { PhoneResourcePolicy } = await import("../node/phone-resource-supervisor.js");
      sup.policy = new PhoneResourcePolicy({ maxCpuShare: 0.5 });
      sup.start({ jobId: "c".repeat(64), height: 1, startNonce: 0 });
      const t = sup.tick();
      assert.equal(t.action, "paused");
      assert.equal(sup.pauseReason, "PHONE_RESOURCE_STOP_CPU");
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});
