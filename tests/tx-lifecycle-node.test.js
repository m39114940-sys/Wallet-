// Integration tests: the live node reports a transaction's lifecycle
// (Received -> Validated -> Queued -> Selected -> Executing -> Committed) and recovers its chain storage.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock, buildBlock, createGenesisConfig, txId } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";

async function makeGenesis(chainId, allocations) {
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations,
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  return { genesis, validator };
}

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-tx-lifecycle-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("a submitted transfer goes Queued -> Committed on the live node", async () => {
  const chainId = "snn-tx-lifecycle";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);

  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const tx = await signedTransfer(alice, bob.address, "1", 0);
      const id = txId(tx);
      assert.equal(node.transactionStatus(id).state, "UNKNOWN");

      assert.equal((await node.submitTx(tx)).status, "accepted");
      const pending = node.transactionStatus(id);
      assert.equal(pending.status, "PENDING_LOCAL");
      assert.equal(pending.state, "Queued");

      const block = await node.assemble([]);
      const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
      await node.commitBlock(block, next);

      const committed = node.transactionStatus(id);
      assert.equal(committed.status, "COMMITTED");
      assert.equal(committed.state, "Committed");
      assert.equal(committed.height, 1);
      assert.equal(committed.blockHash, block.hash);
      assert.equal(node.mempool.size, 0);
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});

test("a transaction pruned from the mempool is reported Expired, not pending forever", async () => {
  const chainId = "snn-tx-dropped";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);

  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const first = await signedTransfer(alice, bob.address, "1", 0);
      assert.equal((await node.submitTx(first)).status, "accepted");
      // A block that arrives from a peer spends the same nonce, so the pending entry cannot apply.
      const competing = await signedTransfer(alice, bob.address, "2", 0);
      const block = buildBlock({
        height: node.tip.height + 1,
        timestamp: node.tip.timestamp + 1,
        prevHash: node.tip.hash,
        txs: [competing],
        evidence: [],
      });
      const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
      await node.adoptSyncedChain([...node.blocks, block], next, node.tip);
      const droppedId = txId(first);
      assert.equal(node.mempool.has(droppedId), false);
      assert.equal(node.transactionStatus(droppedId).status, "NOT_FOUND");
      assert.equal(node.transactionStatus(droppedId).state, "Expired");
      assert.equal(node.txLifecycle.status(droppedId).state, "Expired");
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});

test("a node with a torn chain.json restarts from its verified backup", async () => {
  const chainId = "snn-tx-recovery";
  const alice = await makeAccount(chainId);
  const { genesis } = await makeGenesis(chainId, [alice.address]);

  await withDir(async (dir) => {
    const first = new ChainNode({ dataDir: dir, genesis });
    await first.init();
    await first.close();
    copyFileSync(join(dir, "chain.json"), join(dir, "chain.json.bak"));
    writeFileSync(join(dir, "chain.json"), "{ half written", "utf8");

    const second = new ChainNode({ dataDir: dir, genesis });
    await second.init();
    assert.equal(second.blocks.length, 1);
    assert.equal(readFileSync(join(dir, "chain.json"), "utf8"), readFileSync(join(dir, "chain.json.bak"), "utf8"));
    await second.close();
  });
});

test("a node with a corrupt chain.json and no backup refuses to start", async () => {
  const chainId = "snn-tx-recovery-fail";
  const alice = await makeAccount(chainId);
  const { genesis } = await makeGenesis(chainId, [alice.address]);

  await withDir(async (dir) => {
    const first = new ChainNode({ dataDir: dir, genesis });
    await first.init();
    await first.close();
    writeFileSync(join(dir, "chain.json"), "{ half written", "utf8");

    const second = new ChainNode({ dataDir: dir, genesis });
    await assert.rejects(second.init(), (err) => err && err.code === "CHAIN_STORAGE_CORRUPT");
  });
});
