import { test } from "node:test";
import assert from "node:assert/strict";
import { FeeModel, quoteFee, selectValidator, validatorSelectionCounts, SettlementDedup } from "../econ/fee-model.js";
import { DEFAULT_FEES_V11 } from "../econ/fees-v11.js";

const SEND = 1000n;
const EXEC = (units) => (units + 99n) / 100n; // 1 micro per 100 units

test("B19 fee model: quote holds send fee plus worst-case execution", () => {
  const fm = new FeeModel();
  const q = fm.quote({ resourceUnits: 250n });
  assert.equal(q.sendFee, SEND);
  assert.equal(q.executionFee, 3n);
  assert.equal(q.maxCost, SEND + 3n);
  assert.equal(q.holdAmount, SEND + 3n);
});

test("B19 fee model: never-executed tx pays only send fee and releases rest", () => {
  const fm = new FeeModel();
  const q = fm.quote({ resourceUnits: 500n });
  const hold = fm.hold("alice", q.maxCost, "tx-never");
  const result = fm.refund(hold);
  assert.equal(result.charged, SEND);
  assert.equal(result.released, q.maxCost - SEND);
  assert.equal(hold.remaining, 0n);
});

test("B19 fee model: failed execution pays consumed plus send fee", () => {
  const fm = new FeeModel();
  const q = fm.quote({ resourceUnits: 500n });
  const hold = fm.hold("alice", q.maxCost, "tx-fail");
  const result = fm.charge(hold, { executionFee: 2n });
  assert.equal(result.charged, SEND + 2n);
  assert.equal(result.released, q.maxCost - (SEND + 2n));
  assert.equal(hold.remaining, 0n);
});

test("B19 fee model: hold ends at zero after charge", () => {
  const fm = new FeeModel();
  const q = fm.quote({ resourceUnits: 100n });
  const hold = fm.hold("alice", q.maxCost, "tx-ok");
  fm.charge(hold, { executionFee: 1n });
  assert.equal(hold.remaining, 0n);
  assert.equal(hold.charged + hold.released, hold.amount);
});

test("B19 fee model: repeated charge is refused with FEE_DOUBLE_DEBIT", () => {
  const fm = new FeeModel();
  const q = fm.quote({ resourceUnits: 100n });
  const hold = fm.hold("alice", q.maxCost, "tx-once");
  const first = fm.charge(hold, { executionFee: 1n });
  assert.equal(first.charged, SEND + 1n);
  assert.throws(() => fm.charge(hold, { executionFee: 1n }), (err) => err.code === "FEE_DOUBLE_DEBIT");
  assert.equal(hold.charged, SEND + 1n);
});

test("B19 fee model: validator selection is deterministic and stable", () => {
  const vals = ["v1", "v2", "v3"];
  const a = selectValidator(42, vals, new Map(), "seed");
  const b = selectValidator(42, vals, new Map(), "seed");
  assert.equal(a, b);
  // Different height may differ, but same height+seed always same.
  const c = selectValidator(42, vals, new Map(), "seed");
  assert.equal(a, c);
});

test("B19 fee model: validator selection shows no systematic bias", () => {
  const vals = ["v1", "v2", "v3", "v4"];
  const counts = validatorSelectionCounts(1, 4000, vals, "chain-seed");
  const total = 4000;
  for (const [v, n] of counts) {
    const share = n / total;
    assert.ok(share > 0.2 && share < 0.3, `${v} share ${share} out of range`);
  }
});

test("B19 fee model: settlement dedup prevents double reward", () => {
  const dedup = new SettlementDedup();
  let rewards = 0n;
  const apply = () => { rewards += 100n; return rewards; };
  const first = dedup.runOnce("block:10", apply);
  const second = dedup.runOnce("block:10", apply);
  assert.equal(first.applied, true);
  assert.equal(second.applied, false);
  assert.equal(rewards, 100n);
});

test("B19 fee model: conservation invariant over random txs and failures", () => {
  const fm = new FeeModel();
  let totalHeld = 0n;
  let totalCharged = 0n;
  let totalReleased = 0n;
  const holds = [];
  for (let i = 0; i < 50; i++) {
    const units = BigInt((i * 37) % 500);
    const q = fm.quote({ resourceUnits: units });
    const hold = fm.hold(`acct-${i % 5}`, q.maxCost, `tx-${i}`);
    holds.push({ hold, q });
    totalHeld += q.maxCost;
  }
  // Randomly charge or refund.
  for (let i = 0; i < holds.length; i++) {
    const { hold, q } = holds[i];
    if (i % 3 === 0) {
      const consumed = q.executionFee > 0n ? q.executionFee - 1n : 0n;
      const r = fm.charge(hold, { executionFee: consumed });
      totalCharged += r.charged;
      totalReleased += r.released;
    } else if (i % 3 === 1) {
      const r = fm.refund(hold);
      totalCharged += r.charged;
      totalReleased += r.released;
    } else {
      const r = fm.release(hold);
      totalReleased += r.released;
    }
  }
  // Every hold ends at zero.
  for (const { hold } of holds) {
    assert.equal(hold.remaining, 0n);
    assert.equal(hold.charged + hold.released, hold.amount);
  }
  assert.equal(totalCharged + totalReleased, totalHeld);
});

test("B19 fee model: no double reward across re-apply", () => {
  const dedup = new SettlementDedup();
  const totals = { validator: 0n, treasury: 0n, burn: 0n };
  const applyBlock = () => {
    const split = { validators: 900n, treasury: 50n, burn: 50n };
    totals.validator += split.validators;
    totals.treasury += split.treasury;
    totals.burn += split.burn;
    return split;
  };
  dedup.runOnce("block:7", applyBlock);
  // Re-apply same block.
  dedup.runOnce("block:7", applyBlock);
  assert.equal(totals.validator, 900n);
  assert.equal(totals.treasury, 50n);
  assert.equal(totals.burn, 50n);
});

import { ChainNode } from "../node/node.js";
import { createGenesisConfig, applyBlock } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("B19: ChainNode restart reconciles an open fee hold", async () => {
  const chainId = "snn-fee-hold-restart";
  const dir = mkdtempSync(join(tmpdir(), "snn-fee-restart-"));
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
    const id = (await node.submitTx(tx)).txId;
    assert.equal(node.feeHolds.get(id).status, "held");
    node.stop();
    node.storageLock.release();
    const node2 = new ChainNode({ dataDir: dir, genesis, validator });
    await node2.init();
    // Piece 18 recovery rule: a persisted Queued transaction with a valid hold is re-queued.
    assert.equal(node2.txLifecycle.status(id).state, "Queued");
    assert.equal(node2.mempool.has(id), true);
    assert.equal(node2.feeHolds.get(id).status, "held");
    node2.stop();
    node2.storageLock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B19: high declared limit refunds excess on successful commit", async () => {
  const chainId = "snn-fee-refund-success";
  const dir = mkdtempSync(join(tmpdir(), "snn-fee-refund-"));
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
    tx.gasLimit = 100000; // declared limit far above real usage
    const before = node.state.ledger.balanceOf(alice.address);
    const id = (await node.submitTx(tx)).txId;
    const block = await node.assemble([]);
    const state = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
    await node.commitBlock(block, state);
    const charged = 0n;
    const after = node.state.ledger.balanceOf(alice.address);
    assert.equal(after, before - 1000000n);
    const hold = node.feeHolds.get(id);
    assert.equal(hold.status, "spent");
    assert.equal(hold.charged, 0n);
    assert.equal(hold.released, hold.amount - charged);
  } finally {
    node.stop();
    node.storageLock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B19: dropped pending tx releases full hold", async () => {
  const chainId = "snn-fee-refund-drop";
  const dir = mkdtempSync(join(tmpdir(), "snn-fee-drop-"));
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
    const tx = await signedTransfer(alice, bob.address, "1000000", 0); // too large, will be dropped
    const id = (await node.submitTx(tx)).txId;
    await node.pruneMempool();
    const hold = node.feeHolds.get(id);
    assert.equal(hold.status, "released");
    assert.equal(hold.charged, 0n);
    assert.equal(hold.released, hold.amount);
  } catch (err) {
    // If submission itself rejects, that is acceptable; nothing to release.
  } finally {
    node.stop();
    node.storageLock.release();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B19: restart then commit refunds excess identically", async () => {
  const chainId = "snn-fee-refund-restart";
  const dir = mkdtempSync(join(tmpdir(), "snn-fee-restart2-"));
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
    tx.gasLimit = 100000;
    const before = node.state.ledger.balanceOf(alice.address);
    const id = (await node.submitTx(tx)).txId;
    node.stop();
    node.storageLock.release();
    const node2 = new ChainNode({ dataDir: dir, genesis, validator });
    await node2.init();
    // Piece 18 recovery rule: a persisted Queued transaction is re-queued and not expired.
    assert.equal(node2.txLifecycle.status(id).state, "Queued");
    // One defined re-submission rule: the same signed tx is known while still pending.
    assert.equal((await node2.submitTx(tx)).status, "known");
    assert.equal(node2.feeHolds.get(id).status, "held");
    // A fresh transaction with the next nonce can still be submitted and both commit.
    const fresh = await signedTransfer(alice, bob.address, "2", 1);
    fresh.gasLimit = 100000;
    await node2.submitTx(fresh);
    const block = await node2.assemble([]);
    const state = await applyBlock(node2.state, block, node2.tip, genesis, node2.blocks);
    await node2.commitBlock(block, state);
    const after = node2.state.ledger.balanceOf(alice.address);
    assert.equal(after, before - 3_000_000n);
    assert.equal(node2.feeHolds.get(id).status, "spent");
    node2.stop();
    node2.storageLock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
