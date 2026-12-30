import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../../node/node.js";
import { applyBlock, createGenesisConfig, txId } from "../../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../../node/tools.js";
import { makeAccount, signedTransfer } from "../helpers.js";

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

test("B75 replay: guard is a single shared instance on the node", async () => {
  const chainId = "snn-b75-shared";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);
  const dir = mkdtempSync(join(tmpdir(), "snn-b75-shared-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    assert.ok(node.txReplayGuard, "node must expose a shared TxReplayGuard");
    const id = "a".repeat(64);
    node.txReplayGuard.mark(genesis.chainId, id);
    assert.equal(node.txReplayGuard.has(genesis.chainId, id), true);
    node.stop();
    await node.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B75 replay: HTTP path submitTx marks the guard", async () => {
  const chainId = "snn-b75-rpc";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);
  const dir = mkdtempSync(join(tmpdir(), "snn-b75-rpc-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const id = txId(tx);
    assert.equal((await node.submitTx(tx)).status, "accepted");
    assert.equal(node.txReplayGuard.has(genesis.chainId, id), true);
    node.stop();
    await node.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B75 replay: in-flight tx is rejected on cross-path replay", async () => {
  const chainId = "snn-b75-cross";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);
  const dir = mkdtempSync(join(tmpdir(), "snn-b75-cross-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const id = txId(tx);
    assert.equal((await node.submitTx(tx)).status, "accepted");
    // simulate in-flight removal from mempool without commit
    node.mempool.delete(id);
    await assert.rejects(() => node.submitTx(tx), (e) => e.code === "TX_REPLAY");
    await assert.rejects(() => node.handleHybridMessage({ path: "/tx", tx }, "peer", null), (e) => e.code === "TX_REPLAY");
    node.stop();
    await node.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B75 replay: interleaved mixed-path replay of committed txs is rejected", async () => {
  const chainId = "snn-b75-mixed";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);
  const dir = mkdtempSync(join(tmpdir(), "snn-b75-mixed-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const tx1 = await signedTransfer(alice, bob.address, "1", 0);
    const tx2 = await signedTransfer(alice, bob.address, "1", 1);
    const id1 = txId(tx1);
    const id2 = txId(tx2);
    assert.equal((await node.submitTx(tx1)).status, "accepted");
    await node.handleHybridMessage({ path: "/tx", tx: tx2 }, "peer", null);
    node.mempool.delete(id1);
    node.mempool.delete(id2);
    await assert.rejects(() => node.handleHybridMessage({ path: "/tx", tx: tx1 }, "peer", null), (e) => e.code === "TX_REPLAY");
    await assert.rejects(() => node.submitTx(tx2), (e) => e.code === "TX_REPLAY");
    node.stop();
    await node.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B75 replay: pending duplicate stays idempotent (known) across paths", async () => {
  const chainId = "snn-b75-pending";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const { genesis, validator } = await makeGenesis(chainId, [alice.address, bob.address]);
  const dir = mkdtempSync(join(tmpdir(), "snn-b75-pending-"));
  try {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    assert.equal((await node.submitTx(tx)).status, "accepted");
    // same tx via P2P while still pending -> known (idempotent, not a throw)
    const r = await node.handleHybridMessage({ path: "/tx", tx }, "peer", null);
    assert.equal(r.status, "known");
    node.stop();
    await node.close().catch(() => {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
