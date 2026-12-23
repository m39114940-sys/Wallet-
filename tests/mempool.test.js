import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock, createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";

test("SNN mempool validates sequential pending nonces without cloning the confirmed ledger per transaction", async () => {
  const chainId = "snn-mempool-incremental";
  const dir = mkdtempSync(join(tmpdir(), "snn-mempool-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });

  try {
    await node.init();
    const tx0 = await signedTransfer(alice, bob.address, "1", 0);
    const tx1 = await signedTransfer(alice, bob.address, "2", 1);
    const tx2 = await signedTransfer(alice, bob.address, "3", 2);

    assert.equal((await node.submitTx(tx0)).status, "accepted");
    assert.equal((await node.submitTx(tx1)).status, "accepted");
    assert.equal(node.mempool.size, 2);
    assert.equal(node.mempoolBytes, [...node.mempool.values()].reduce((sum, tx) => sum + Buffer.byteLength(JSON.stringify(tx), "utf8"), 0));
    assert.equal(node.status().mempoolBytes, node.mempoolBytes);
    assert.equal(node.status().mempoolBytesLimit, 8 * 1024 * 1024);
    assert.equal(node.mempoolState.ledger.balanceOf(alice.address), 97_000_000n);
    assert.equal(node.mempoolState.ledger.balanceOf(bob.address), 103_000_000n);

    const invalid = await signedTransfer(alice, bob.address, "1", 9);
    await assert.rejects(node.submitTx(invalid), { code: "NONCE_MISMATCH" });
    assert.equal(node.mempoolState.ledger.balanceOf(alice.address), 97_000_000n);
    assert.equal(node.mempool.size, 2);

    assert.equal((await node.submitTx(tx2)).status, "accepted");
    assert.equal(node.mempoolState.ledger.nextNonce(alice.address), 3);

    // A commit/sync invokes this rebuild path; the pending cache must remain equivalent afterwards.
    await node.pruneMempool();
    assert.equal(node.mempoolState.ledger.nextNonce(alice.address), 3);
    assert.equal(node.mempoolState.ledger.balanceOf(alice.address), 94_000_000n);
    assert.equal(node.mempoolBytes, [...node.mempool.values()].reduce((sum, tx) => sum + Buffer.byteLength(JSON.stringify(tx), "utf8"), 0));
  } finally {
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serialized concurrent SNN submissions cannot accept the same sender nonce twice", async () => {
  const chainId = "snn-mempool-concurrent";
  const dir = mkdtempSync(join(tmpdir(), "snn-mempool-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const carol = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address, carol.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });

  try {
    await node.init();
    const first = await signedTransfer(alice, bob.address, "1", 0);
    const conflicting = await signedTransfer(alice, carol.address, "2", 0);
    const results = await Promise.allSettled([
      node.run(() => node.submitTx(first)),
      node.run(() => node.submitTx(conflicting)),
    ]);

    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected");
    assert.equal(rejected.reason.code, "NONCE_MISMATCH");
    assert.equal(node.mempool.size, 1);
    assert.equal(node.mempoolState.ledger.nextNonce(alice.address), 1);
    assert.equal(node.mempoolState.ledger.balanceOf(alice.address), 99_000_000n);
  } finally {
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("block producer honors the configured SNN transaction-count limit", async () => {
  const chainId = "snn-mempool-block-limit";
  const dir = mkdtempSync(join(tmpdir(), "snn-mempool-limit-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
    blockLimits: { maxTxs: 1, maxBytes: 1_000_000 },
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  try {
    await node.init();
    const first = await signedTransfer(alice, bob.address, "1", 0);
    const second = await signedTransfer(alice, bob.address, "2", 1);
    await node.submitTx(first);
    await node.submitTx(second);
    const block = await node.assemble([]);
    assert.equal(block.txs.length, 1);
    assert.equal(block.txs[0].nonce, 0);
  } finally {
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("SNN mempool rejects payloads above its byte budget without mutating pending state", async () => {
  const chainId = "snn-mempool-byte-budget";
  const dir = mkdtempSync(join(tmpdir(), "snn-mempool-bytes-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator, maxMempoolBytes: 1 });

  try {
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    await assert.rejects(node.submitTx(tx), { code: "MEMPOOL_BYTES_FULL" });
    assert.equal(node.mempool.size, 0);
    assert.equal(node.mempoolBytes, 0);
    assert.equal(node.mempoolState, null);
  } finally {
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mempool byte-budget configuration rejects unsafe values", async () => {
  const chainId = "snn-mempool-byte-budget-options";
  const dir = mkdtempSync(join(tmpdir(), "snn-mempool-byte-options-"));
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  try {
    assert.throws(() => new ChainNode({ dataDir: dir, genesis, validator, maxMempoolBytes: 0 }), /maxMempoolBytes/);
    assert.throws(() => new ChainNode({ dataDir: dir, genesis, validator, maxMempoolBytes: Number.MAX_SAFE_INTEGER + 1 }), /maxMempoolBytes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("SNN mempool byte accounting is released after the accepted transaction commits", async () => {
  const chainId = "snn-mempool-byte-commit";
  const dir = mkdtempSync(join(tmpdir(), "snn-mempool-byte-commit-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  try {
    await node.init();
    await node.submitTx(await signedTransfer(alice, bob.address, "1", 0));
    assert.ok(node.mempoolBytes > 0);
    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);
    assert.equal(node.mempool.size, 0);
    assert.equal(node.mempoolBytes, 0);
  } finally {
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});


test("transaction status distinguishes local pending, committed, and unknown without claiming premature finality", async () => {
  const chainId = "snn-transaction-status-lifecycle";
  const dir = mkdtempSync(join(tmpdir(), "snn-tx-status-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  try {
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const id = (await import("../chain/core.js")).txId(tx);
    const unknownId = "f".repeat(64);

    assert.deepEqual(node.transactionStatus(unknownId), {
      txId: unknownId, status: "NOT_FOUND", scope: "local-node", finality: false,
    });

    assert.equal((await node.submitTx(tx)).status, "accepted");
    assert.deepEqual(node.transactionStatus(id), {
      txId: id, status: "PENDING_LOCAL", scope: "local-node", durable: false, finality: false,
    });

    const block = await node.assemble([]);
    const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, next);

    const committed = node.transactionStatus(id);
    assert.equal(committed.status, "COMMITTED");
    assert.equal(committed.scope, "local-chain");
    assert.equal(committed.txId, id);
    assert.equal(committed.height, block.height);
    assert.equal(committed.blockHash, block.hash);
    assert.equal(node.transactionStatus(unknownId).status, "NOT_FOUND");
  } finally {
    node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
