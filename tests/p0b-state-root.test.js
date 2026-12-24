// P0-B: a node refuses a stored or incoming state root that does not match the replayed state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock, createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { makeAccount } from "./helpers.js";

async function makeChain(chainId) {
  const alice = await makeAccount();
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "0000" + "f".repeat(60),
    stateRootV1: true,
  });
  return genesis;
}

test("commitBlock refuses a block whose state root does not match the resulting state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-state-root-"));
  try {
    const genesis = await makeChain("snn-p0b-state-root-commit");
    const node = new ChainNode({ dataDir: dir, genesis });
    await node.init();
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    const forged = { ...block, stateRoot: "00".repeat(32) };
    await assert.rejects(() => node.commitBlock(forged, next), (err) => err.code === "BAD_STATE_ROOT");
    assert.equal(node.blocks.length, 1, "a rejected block never enters the chain");
    await node.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup refuses a stored chain whose last state root no longer replays", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p0b-state-root-start-"));
  try {
    const genesis = await makeChain("snn-p0b-state-root-start");
    const first = new ChainNode({ dataDir: dir, genesis });
    await first.init();
    const block = await first.assemble([]);
    const next = await applyBlock(first.state, block, first.tip, genesis, first.blocks);
    await first.commitBlock(block, next);
    await first.close();

    const path = join(dir, "chain.json");
    const stored = JSON.parse(readFileSync(path, "utf8"));
    stored.blocks[stored.blocks.length - 1].stateRoot = "11".repeat(32);
    writeFileSync(path, JSON.stringify(stored), "utf8");
    rmSync(join(dir, "chain.json.bak"), { force: true });

    // The state root is covered by the block certificate, so a changed root is refused
    // during replay (BAD_STATE_ROOT) or by the certificate check, whichever runs first.
    const second = new ChainNode({ dataDir: dir, genesis });
    await assert.rejects(() => second.init());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
