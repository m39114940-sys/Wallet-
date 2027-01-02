// Piece 29 Phase 6.1: a transaction is never charged twice across admission,
// execution, settlement, restart and replay. Every case asserts exact ledger deltas.
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { applyBlock, txId } from "../chain/core.js";
import { FeeModel, quoteFee } from "../econ/fee-model.js";
import { orderMempoolTxs } from "../econ/fee-policy.js";
import { addressFromPublicKey, fromHex } from "../js/signing.js";
import {
  SNN,
  balanceDeltas,
  cleanupDir,
  commitNext,
  makeEconomicsSetup,
  reopenNode,
  snapshotBalances,
  stopAndRelease,
} from "./piece29-helpers.js";
import { signedTransfer } from "./helpers.js";

test("P29 fee model: one hold settles once; failed execution charges real cost only; full refund on network failure", () => {
  const model = new FeeModel();
  const q = quoteFee({ resourceUnits: 100_000n }); // 1000 send + 1000 execution
  const hold = model.hold({ txId: "exec-fail", account: "alice", amount: q.holdAmount, quote: q });
  const failed = model.settle(hold, "ExecutionFailed", { actualExecutionFee: 3n });
  assert.equal(failed.charged, 1003n);
  assert.equal(failed.refunded, 997n);
  assert.equal(failed.charged + failed.refunded, hold.amount);
  assert.throws(() => model.settle(hold, "Committed"), { code: "FEE_DOUBLE_DEBIT" });
  assert.equal(hold.charged, 1003n);

  const net = model.hold({ txId: "net-fail", account: "alice", amount: q.holdAmount, quote: q });
  const refunded = model.settle(net, "NetworkFailure");
  assert.equal(refunded.charged, 0n);
  assert.equal(refunded.refunded, q.holdAmount);
  assert.equal(net.remaining, 0n);
  assert.throws(() => model.settle(net, "Expired"), { code: "FEE_DOUBLE_DEBIT" });

  const over = model.hold({ txId: "over", account: "alice", amount: q.holdAmount, quote: q });
  assert.throws(() => model.settle(over, "ExecutionFailed", { actualExecutionFee: 1001n }), { code: "FEE_MODEL_OVERCHARGE" });
  assert.equal(over.charged, 0n);
});

test("P29 committed transfer charges once across admission, commit and restart with exact ledger deltas", async () => {
  const s = await makeEconomicsSetup({ chainId: "snn-p29-commit" });
  try {
    const amount = 2_500_000n; // 2.5 SNN
    const tx = await signedTransfer(s.alice, s.bob.address, "2.5", 0);
    tx.gasLimit = 100_000; // execution hold 1,000
    const { txId: id } = await s.node.submitTx(tx);
    const hold = s.node.feeHolds.get(id);
    assert.equal(hold.amount, 2_000n);
    assert.equal(hold.sendFee, 1_000n);
    assert.equal(hold.executionFee, 1_000n);

    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    const { block } = await commitNext(s);
    const after = snapshotBalances(s.node, tracked);
    const delta = balanceDeltas(before, after);

    assert.equal(delta[s.alice.address], -(amount + 1_000n));
    assert.equal(delta[s.bob.address], amount);
    assert.equal(delta[s.fee.address], 0n); // every fee unit is distributed in the same block
    assert.equal(delta[s.treasury.address], 950n); // genesis parent has no validator certificate
    assert.equal(delta[s.pool.address], 0n); // zero mining reward in this test
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 50n); // exact 5% burn

    const record = s.node.settlementFor(id);
    assert.equal(record.outcome, "Committed");
    assert.equal(record.held, "2000");
    assert.equal(record.admissionFee, "1000");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "1000");
    assert.equal(record.height, 1);
    assert.equal(record.blockHash, block.hash);
    assert.equal(hold.settled, true);
    assert.equal(hold.charged, 1_000n);
    assert.equal(hold.refunded, 1_000n);
    assert.equal(hold.charged + hold.released, hold.amount);
    assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);

    // A duplicate block cannot be applied again, so it cannot debit the fee again.
    await assert.rejects(
      applyBlock(s.node.state, block, s.node.tip, s.genesis, s.node.blocks),
      (err) => ["BAD_HEIGHT", "BAD_PARENT"].includes(err.code),
    );

    // Restart: settlement and fee-op survive; no second settle or admission.
    s.node = await reopenNode(s);
    const restartedTracked = snapshotBalances(s.node, tracked);
    assert.deepEqual(restartedTracked, after);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 50n);
    assert.deepEqual(s.node.settlementFor(id), record);
    assert.throws(() => s.node.settleFeeHold(id, "Committed"), { code: "FEE_DOUBLE_DEBIT" });
    assert.throws(() => s.node.settleFeeHold(id, "Expired"), { code: "FEE_DOUBLE_DEBIT" });
    await assert.rejects(s.node.submitTx(tx), (err) => ["TX_TRANSITION_TERMINAL", "NONCE_ALREADY_USED"].includes(err.code));
    assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 50n);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 crash after committed charge but before settlement log write repairs once", async () => {
  const s = await makeEconomicsSetup({ chainId: "snn-p29-crash-log" });
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100_000;
    const { txId: id } = await s.node.submitTx(tx);
    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    await commitNext(s);
    const afterCommit = snapshotBalances(s.node, tracked);
    const delta = balanceDeltas(before, afterCommit);
    assert.equal(delta[s.alice.address], -(SNN + 1_000n));
    assert.equal(delta[s.bob.address], SNN);
    assert.equal(delta[s.treasury.address], 950n);

    // Simulate a crash after block/fee-hold persistence but before the settlement log append.
    stopAndRelease(s.node);
    rmSync(join(s.dir, "tx-settlements.json"), { force: true });
    rmSync(join(s.dir, "tx-settlements.json.highwater.json"), { force: true });
    s.node = await reopenNode(s);

    const record = s.node.settlementFor(id);
    assert.ok(record);
    assert.equal(record.outcome, "Committed");
    assert.equal(record.held, "2000");
    assert.equal(record.admissionFee, "1000");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "1000");
    assert.equal(record.outcome, "Committed");
    assert.deepEqual(snapshotBalances(s.node, tracked), afterCommit);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 50n);
    assert.throws(() => s.node.settleFeeHold(id, "Committed"), { code: "FEE_DOUBLE_DEBIT" });
    assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);

    // A second restart must not append another settlement or charge.
    s.node = await reopenNode(s);
    assert.deepEqual(snapshotBalances(s.node, tracked), afterCommit);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 50n);
    assert.throws(() => s.node.settleFeeHold(id, "NetworkFailure"), { code: "FEE_DOUBLE_DEBIT" });
    assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 non-committed outcomes settle once with exact hold accounting and do not move committed ledger funds", async () => {
  const s = await makeEconomicsSetup({ chainId: "snn-p29-noncommitted" });
  try {
    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address];
    const supplyBefore = s.node.state.ledger.totalBalance([]);

    const cancelTx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    cancelTx.gasLimit = 100_000;
    const cancelId = (await s.node.submitTx(cancelTx)).txId;
    let before = snapshotBalances(s.node, tracked);
    const cancelled = await s.node.cancelTx(cancelId, { reasonCode: "P29_CANCEL" });
    assert.deepEqual(balanceDeltas(before, snapshotBalances(s.node, tracked)), Object.fromEntries(tracked.map((a) => [a, 0n])));
    assert.equal(cancelled.charged, "1000");
    assert.equal(cancelled.refunded, "1000");
    assert.equal(cancelled.admissionReason, "ADMISSION_FEE_CANCELLED");
    assert.equal(cancelled.executionReason, "EXECUTION_COST_ZERO_NOT_EXECUTED");
    assert.throws(() => s.node.settleFeeHold(cancelId, "Expired"), { code: "FEE_DOUBLE_DEBIT" });

    const failedTx = await signedTransfer(s.alice, s.bob.address, "2", 0);
    failedTx.gasLimit = 100_000;
    const failedId = (await s.node.submitTx(failedTx)).txId;
    before = snapshotBalances(s.node, tracked);
    const failed = await s.node.failTxExecution(failedId, { actualExecutionFee: 3n, reasonCode: "P29_OUT_OF_GAS" });
    assert.deepEqual(balanceDeltas(before, snapshotBalances(s.node, tracked)), Object.fromEntries(tracked.map((a) => [a, 0n])));
    assert.equal(failed.outcome, "ExecutionFailed");
    assert.equal(failed.admissionFee, "1000");
    assert.equal(failed.executionFee, "3");
    assert.equal(failed.charged, "1003");
    assert.equal(failed.refunded, "997");
    const failedHold = s.node.feeHolds.get(failedId);
    assert.equal(failedHold.charged + failedHold.released, failedHold.amount);
    assert.equal(failedHold.released, 997n);
    await assert.rejects(s.node.failTxExecution(failedId, { actualExecutionFee: 3n }), { code: "TX_TRANSITION_TERMINAL" });
    assert.throws(() => s.node.settleFeeHold(failedId, "Committed"), { code: "FEE_DOUBLE_DEBIT" });

    const netTx = await signedTransfer(s.alice, s.bob.address, "3", 0);
    netTx.gasLimit = 100_000;
    const netId = (await s.node.submitTx(netTx)).txId;
    before = snapshotBalances(s.node, tracked);
    const network = await s.node.failTxNetwork(netId, { reasonCode: "P29_PEER_TIMEOUT" });
    assert.deepEqual(balanceDeltas(before, snapshotBalances(s.node, tracked)), Object.fromEntries(tracked.map((a) => [a, 0n])));
    assert.equal(network.outcome, "NetworkFailure");
    assert.equal(network.charged, "0");
    assert.equal(network.refunded, "2000");
    assert.equal(s.node.feeHolds.get(netId).status, "refunded");
    assert.equal(s.node.feeHolds.get(netId).released, 2_000n);
    assert.throws(() => s.node.settleFeeHold(netId, "Expired"), { code: "FEE_DOUBLE_DEBIT" });
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 expired pending transaction recovers once after mempool loss with zero ledger delta", async () => {
  const s = await makeEconomicsSetup({ chainId: "snn-p29-expire" });
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100_000;
    const { txId: id } = await s.node.submitTx(tx);
    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);

    stopAndRelease(s.node);
    rmSync(join(s.dir, "mempool.json"), { force: true });
    rmSync(join(s.dir, "mempool.json.highwater.json"), { force: true });
    s.node = await reopenNode(s);

    const record = s.node.settlementFor(id);
    assert.equal(record.outcome, "Expired");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "1000");
    assert.equal(record.admissionReason, "ADMISSION_FEE_EXPIRED");
    assert.equal(s.node.txLifecycle.status(id).state, "Expired");
    assert.equal(s.node.mempool.has(id), false);
    assert.deepEqual(snapshotBalances(s.node, tracked), before);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
    assert.throws(() => s.node.settleFeeHold(id, "Committed"), { code: "FEE_DOUBLE_DEBIT" });
    await assert.rejects(s.node.submitTx(tx), { code: "TX_TRANSITION_TERMINAL" });

    s.node = await reopenNode(s);
    assert.equal(s.node.settlementFor(id).outcome, "Expired");
    assert.deepEqual(snapshotBalances(s.node, tracked), before);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 dynamic send fee from a full parent is covered by the admission hold and matches the ledger", async () => {
  const s = await makeEconomicsSetup({ chainId: "snn-p29-dynamic-hold", blockCapacity: "1" });
  try {
    // Block 1 fills the parent to 10000 bps, so block 2 charges the maximum send fee.
    const first = await signedTransfer(s.alice, s.bob.address, "1", 0);
    await s.node.submitTx(first);
    await commitNext(s);
    assert.equal(s.node.nextFee(), 10_000n);

    const second = await signedTransfer(s.alice, s.bob.address, "1", 1);
    second.gasLimit = 100_000;
    const { txId: id } = await s.node.submitTx(second);
    const hold = s.node.feeHolds.get(id);
    assert.equal(hold.sendFee, 10_000n);
    assert.equal(hold.executionFee, 1_000n);
    assert.equal(hold.amount, 11_000n);

    const validatorAddress = await addressFromPublicKey(fromHex(s.keys[0].publicKey));
    const tracked = [s.alice.address, s.bob.address, s.treasury.address, validatorAddress, s.fee.address, s.pool.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    await commitNext(s);
    const delta = balanceDeltas(before, snapshotBalances(s.node, tracked));

    assert.equal(delta[s.alice.address], -(SNN + 10_000n)); // ledger debited the real block fee
    assert.equal(delta[s.bob.address], SNN);
    assert.equal(delta[s.fee.address], 0n);
    assert.equal(delta[validatorAddress], 9_000n); // parent block 1 certificate paid validators 90%
    assert.equal(delta[s.treasury.address], 500n); // 5%
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 500n); // 5% burn
    const record = s.node.settlementFor(id);
    assert.equal(record.held, "11000");
    assert.equal(record.admissionFee, "10000");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "10000");
    assert.equal(record.refunded, "1000");
    const ops = s.node.feeModel.getOps().filter((op) => op.txHash === id);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].total, "10000");
    assert.equal(ops[0].refund, "1000");
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 pending tx that waits across a higher-fee parent records the actual ledger debit", async () => {
  const s = await makeEconomicsSetup({
    chainId: "snn-p29-waiting-fee",
    blockCapacity: "1",
    blockLimits: { maxTxs: 1, maxBytes: 1_000_000 },
  });
  try {
    const txA = await signedTransfer(s.alice, s.bob.address, "1", 0);
    const txB = await signedTransfer(s.carol, s.bob.address, "2", 0);
    const idA = (await s.node.submitTx(txA)).txId;
    const idB = (await s.node.submitTx(txB)).txId;
    const entries = [
      { sender: s.alice, amount: SNN, tx: txA },
      { sender: s.carol, amount: 2n * SNN, tx: txB },
    ];
    const expected = orderMempoolTxs(entries, { txOf: (entry) => entry.tx, idOf: (entry) => txId(entry.tx) });
    const first = expected[0];
    const waiting = expected[1];
    assert.equal(s.node.feeHolds.get(txId(waiting.tx)).amount, 1_000n);

    const { block: block1 } = await commitNext(s);
    assert.equal(block1.txs.length, 1);
    assert.equal(txId(block1.txs[0]), txId(first.tx));
    assert.equal(s.node.nextFee(), 10_000n); // block 1 fills the parent capacity

    const validatorAddress = await addressFromPublicKey(fromHex(s.keys[0].publicKey));
    const tracked = [s.alice.address, s.carol.address, s.bob.address, s.treasury.address, validatorAddress, s.fee.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    const { block: block2 } = await commitNext(s);
    assert.equal(block2.txs.length, 1);
    assert.equal(txId(block2.txs[0]), txId(waiting.tx));
    const delta = balanceDeltas(before, snapshotBalances(s.node, tracked));

    const waitingId = txId(waiting.tx);
    assert.equal(delta[waiting.sender.address], -(waiting.amount + 10_000n));
    assert.equal(delta[s.bob.address], waiting.amount);
    assert.equal(delta[s.fee.address], 0n);
    assert.equal(delta[validatorAddress], 9_000n);
    assert.equal(delta[s.treasury.address], 500n);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 500n);
    const record = s.node.settlementFor(waitingId);
    assert.equal(record.outcome, "Committed");
    assert.equal(record.held, "10000"); // hold expanded to the real block fee debited by the ledger
    assert.equal(record.charged, "10000");
    assert.equal(record.refunded, "0");
    const ops = s.node.feeModel.getOps().filter((op) => op.txHash === waitingId);
    assert.equal(ops.length, 1);
    assert.equal(ops[0].total, "10000");
    assert.equal(ops[0].refund, "0");
    assert.equal(idA.length, 64);
    assert.equal(idB.length, 64);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});
