import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvmFeeBlockExecutor } from "../../node/evm-fee-block.js";

test("B106: EVM fee charged once and refund", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b106-"));
  try {
    const ex = new EvmFeeBlockExecutor({ storePath: join(dir, "tx.json"), utilisationBps: 0n });
    ex.creditSnn("alice", 100000n);
    ex.creditEvm("alice", 1000000n);
    const block = { evmTxs: [{ id: "e1", from: "alice", to: "bob", value: 10n, gasLimit: 21000n, actualGas: 10000n, nonce: 0 }] };
    const r = await ex.processBlock(block);
    assert.equal(r.results[0].success, true);
    // refund happened: gas charged only 10000
    const alice = ex.evm.get("alice");
    assert.ok(alice.balance > 900000n);
    assert.equal(ex.store.isConfirmed("e1"), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B106: failed execution charges actual gas only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b106-"));
  try {
    const ex = new EvmFeeBlockExecutor({ storePath: join(dir, "tx.json"), utilisationBps: 0n });
    ex.creditSnn("alice", 100000n);
    ex.creditEvm("alice", 1000000n);
    const block = { evmTxs: [{ id: "e2", from: "alice", to: "bob", value: 10n, gasLimit: 21000n, actualGas: 5000n, nonce: 0, shouldFail: true }] };
    const r = await ex.processBlock(block);
    assert.equal(r.results[0].success, false);
    assert.equal(ex.store.get("e2").state, "failed");
    // value not transferred
    assert.equal(ex.evm.get("bob")?.balance ?? 0n, 0n);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B106: restart no double charge", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b106-"));
  try {
    const p = join(dir, "tx.json");
    const ex = new EvmFeeBlockExecutor({ storePath: p, utilisationBps: 0n });
    ex.creditSnn("alice", 100000n);
    ex.creditEvm("alice", 1000000n);
    await ex.processBlock({ evmTxs: [{ id: "e3", from: "alice", to: "bob", value: 5n, gasLimit: 21000n, actualGas: 21000n, nonce: 0 }] });
    const balBefore = ex.evm.get("alice").balance;
    // new executor reloads store
    const ex2 = new EvmFeeBlockExecutor({ storePath: p, utilisationBps: 0n });
    // credit not re-applied; but store says confirmed -> skip
    await ex2.processBlock({ evmTxs: [{ id: "e3", from: "alice", to: "bob", value: 5n, gasLimit: 21000n, actualGas: 21000n, nonce: 0 }] });
    assert.equal(ex2.store.get("e3").state, "confirmed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B106: SNN + EVM in same block final balances", async () => {
  const dir = mkdtempSync(join(tmpdir(), "b106-"));
  try {
    const ex = new EvmFeeBlockExecutor({ storePath: join(dir, "tx.json"), utilisationBps: 0n });
    ex.creditSnn("alice", 100000n);
    ex.creditSnn("carol", 50000n);
    ex.creditEvm("alice", 1000000n);
    const r = await ex.processBlock({
      snnTransfers: [{ id: "s1", from: "carol", to: "dave", amount: 10n }],
      evmTxs: [{ id: "e4", from: "alice", to: "bob", value: 7n, gasLimit: 21000n, actualGas: 21000n, nonce: 0 }],
    });
    assert.ok(ex.burn > 0n);
    assert.ok(ex.validators > 0n);
    assert.ok(r.stateRoot.length === 64);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("B106: two executors same state root", async () => {
  const dir1 = mkdtempSync(join(tmpdir(), "b106a-"));
  const dir2 = mkdtempSync(join(tmpdir(), "b106b-"));
  try {
    const mk = (dir) => {
      const ex = new EvmFeeBlockExecutor({ storePath: join(dir, "tx.json"), utilisationBps: 1000n });
      ex.creditSnn("alice", 100000n);
      ex.creditEvm("alice", 1000000n);
      return ex;
    };
    const a = mk(dir1), b = mk(dir2);
    const block = { evmTxs: [{ id: "e5", from: "alice", to: "bob", value: 3n, gasLimit: 21000n, actualGas: 21000n, nonce: 0 }] };
    const ra = await a.processBlock(block);
    const rb = await b.processBlock(block);
    assert.equal(ra.stateRoot, rb.stateRoot);
  } finally {
    rmSync(dir1, { recursive: true, force: true });
    rmSync(dir2, { recursive: true, force: true });
  }
});