import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { applyBlock, createGenesisConfig, ChainError, blockHashOf } from "../chain/core.js";
import { signText } from "../chain/crypto.js";
import { voteMessage } from "../chain/core.js";

async function makeNode(dir) {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const genesis = createGenesisConfig({
    chainId: "snn-p0b-state-root",
    timestamp: Date.now() - 60_000,
    allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
    stateRootV1: true,
  });
  const node = new ChainNode({ dataDir: dir, genesis });
  await node.init();
  return { node, genesis, keys };
}


async function certify(block, keys, chainId) {
  const signatures = [];
  for (const key of keys.slice(0, 3)) {
    signatures.push({
      validator: key.publicKey,
      signature: await signText(key.privateKeyDer, voteMessage(chainId, "precommit", block.height, 0, block.hash)),
    });
  }
  return { ...block, certificate: { round: 0, signatures } };
}

test("a correct state root is accepted when committing a block", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-sr-"));
  try {
    const { node, genesis, keys } = await makeNode(dir);
    const raw = await node.assemble([]);
    const block = await certify(raw, keys, genesis.chainId);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
    assert.equal(typeof node.blocks[node.blocks.length - 1].stateRoot, "string");
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wrong state root is rejected with BAD_STATE_ROOT", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-sr-"));
  try {
    const { node, genesis, keys } = await makeNode(dir);
    const raw = await node.assemble([]);
    const block = await certify(raw, keys, genesis.chainId);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    const bad = { ...block, stateRoot: "0x" + "e".repeat(64) };
    await assert.rejects(() => node.commitBlock(bad, next), (err) => err.code === "BAD_STATE_ROOT");
    await node.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restarting returns the same committed state root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-sr-"));
  try {
    const { node, genesis, keys } = await makeNode(dir);
    const raw = await node.assemble([]);
    const block = await certify(raw, keys, genesis.chainId);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
    const root = node.blocks[node.blocks.length - 1].stateRoot;
    await node.close();
    const reopened = new ChainNode({ dataDir: dir, genesis });
    await reopened.init();
    assert.equal(reopened.blocks[reopened.blocks.length - 1].stateRoot, root);
    await reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tampered stored state root is rejected on startup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-sr-"));
  try {
    const { node, genesis, keys } = await makeNode(dir);
    const raw = await node.assemble([]);
    const block = await certify(raw, keys, genesis.chainId);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
    await node.close();
    const chainPath = join(dir, "chain.json");
    const stored = JSON.parse(readFileSync(chainPath, "utf8"));
    const last = stored.blocks[stored.blocks.length - 1];
    last.stateRoot = "0x" + "e".repeat(64);
    const newHash = blockHashOf(last);
    last.hash = newHash;
    const sigs = [];
    for (const key of keys.slice(0, 3)) {
      sigs.push({
        validator: key.publicKey,
        signature: await signText(key.privateKeyDer, voteMessage(genesis.chainId, "precommit", last.height, 0, newHash)),
      });
    }
    last.certificate = { round: 0, signatures: sigs };
    writeFileSync(chainPath, JSON.stringify(stored));
    const reopened = new ChainNode({ dataDir: dir, genesis });
    await assert.rejects(() => reopened.init(), (err) => err.code === "BAD_STATE_ROOT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
