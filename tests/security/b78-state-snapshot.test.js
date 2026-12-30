import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../../node/node.js";
import { createGenesisConfig } from "../../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../../node/tools.js";
import { makeAccount } from "../helpers.js";
import { exportStateSnapshot, importStateSnapshot, verifyStateSnapshot } from "../../node/state-snapshot.js";

async function makeGenesis(chainId) {
  const alice = await makeAccount();
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  return createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
    stateRootV1: true,
  });
}

test("B78 snapshot export/import preserves stateRoot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b78-src-"));
  const out = mkdtempSync(join(tmpdir(), "b78-snap-"));
  const dest = mkdtempSync(join(tmpdir(), "b78-dst-"));
  try {
    const genesis = await makeGenesis("b78-roundtrip");
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const block = await node.assemble([]);
    const { applyBlock } = await import("../../chain/core.js");
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
    const beforeRoot = (await import("../../chain/core.js")).stateRootOf(node.state, genesis);
    await node.close();

    await exportStateSnapshot({ node, outputDir: out, segmentSize: 1 });

    const result = await importStateSnapshot({ sourceDir: out, dataDir: dest, config: genesis, overwrite: true });
    assert.equal(result.height, 1);

    const node2 = new ChainNode({ dataDir: dest, genesis });
    await node2.init();
    const afterRoot = (await import("../../chain/core.js")).stateRootOf(node2.state, genesis);
    assert.equal(afterRoot, beforeRoot);
    await node2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
    rmSync(dest, { recursive: true, force: true });
  }
});

test("B78 snapshot rejects tampered manifest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b78-src2-"));
  const out = mkdtempSync(join(tmpdir(), "b78-snap2-"));
  try {
    const genesis = await makeGenesis("b78-tamper");
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    await node.close();
    await exportStateSnapshot({ node, outputDir: out, segmentSize: 1 });

    const manifestPath = join(out, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.height = 999;
    writeFileSync(manifestPath, JSON.stringify(manifest));

    await assert.rejects(() => importStateSnapshot({ sourceDir: out, dataDir: mkdtempSync(join(tmpdir(), "b78-dst2-")), config: genesis, overwrite: true }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("B78 snapshot rejects missing segment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b78-src3-"));
  const out = mkdtempSync(join(tmpdir(), "b78-snap3-"));
  try {
    const genesis = await makeGenesis("b78-missing");
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    await node.close();
    await exportStateSnapshot({ node, outputDir: out, segmentSize: 1 });

    rmSync(join(out, "segments", "segment-0000.json"));

    await assert.rejects(() => importStateSnapshot({ sourceDir: out, config: genesis }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("B78 snapshot failed import leaves old state valid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b78-old-"));
  const out = mkdtempSync(join(tmpdir(), "b78-snap4-"));
  try {
    const genesis = await makeGenesis("b78-failimport");
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    await node.close();

    // create a bad snapshot by tampering after export
    const node2 = new ChainNode({ dataDir: mkdtempSync(join(tmpdir(), "b78-src4-")), genesis });
    await node2.init();
    await node2.close();
    await exportStateSnapshot({ node: node2, outputDir: out, segmentSize: 1 });
    const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
    manifest.transactionCount = 999;
    writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest));

    await assert.rejects(() => importStateSnapshot({ sourceDir: out, dataDir: dir, config: genesis, overwrite: true }));
    // old chain still loads
    const node3 = new ChainNode({ dataDir: dir, genesis });
    await node3.init();
    await node3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test("B78 snapshot rejects different genesis", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b78-src5-"));
  const out = mkdtempSync(join(tmpdir(), "b78-snap5-"));
  try {
    const genesis = await makeGenesis("b78-gen1");
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    await node.close();
    await exportStateSnapshot({ node, outputDir: out, segmentSize: 1 });

    const genesis2 = await makeGenesis("b78-gen2");
    await assert.rejects(() => importStateSnapshot({ sourceDir: out, config: genesis2 }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
});