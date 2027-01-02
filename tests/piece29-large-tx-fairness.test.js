// Piece 29 Phase 6.3: mixed-size transactions cannot monopolise block
// priority or starve small transactions; ordering and admission are bounded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { orderMempoolTxs, splitBaseFee } from "../econ/fee-policy.js";
import { txId } from "../chain/core.js";
import {
  SNN,
  cleanupDir,
  commitNext,
  makeEconomicsSetup,
  stopAndRelease,
} from "./piece29-helpers.js";
import { signedTransfer } from "./helpers.js";

async function submitTx(node, sender, to, amount, nonce) {
  const tx = await signedTransfer(sender, to, amount, nonce);
  return { tx, id: (await node.submitTx(tx)).txId };
}

test("P29 full mixed-size mempool: deterministic bounded order, huge tx shares block, all small txs progress", async () => {
  const s = await makeEconomicsSetup({
    chainId: "snn-p29-full-mempool",
    blockLimits: { maxTxs: 4, maxBytes: 1_000_000 },
    maxMempoolEntries: 12,
  });
  try {
    const txs = [];
    // One huge transfer (5,000,000 SNN) arrives first, followed by small transfers.
    txs.push(await submitTx(s.node, s.alice, s.bob.address, "5000000", 0));
    for (let nonce = 1; nonce <= 3; nonce++) {
      txs.push(await submitTx(s.node, s.alice, s.bob.address, "0.000001", nonce));
    }
    for (let nonce = 0; nonce <= 3; nonce++) {
      txs.push(await submitTx(s.node, s.carol, s.bob.address, "1", nonce));
    }
    for (let nonce = 0; nonce <= 3; nonce++) {
      txs.push(await submitTx(s.node, s.dave, s.bob.address, "0.000001", nonce));
    }
    assert.equal(s.node.mempool.size, 12);

    // Admission is bounded: the 13th entry is refused without mutating the pool.
    const overflow = await signedTransfer(s.dave, s.bob.address, "0.000001", 4);
    await assert.rejects(s.node.submitTx(overflow), { code: "MEMPOOL_FULL" });
    assert.equal(s.node.mempool.size, 12);
    assert.equal(s.node.mempool.has(txId(overflow)), false);

    const entries = [...s.node.mempool.entries()];
    const expectedOrder = orderMempoolTxs(entries, { txOf: ([, tx]) => tx, idOf: ([id]) => id }).map(([id]) => id);
    assert.deepEqual(
      orderMempoolTxs([...entries].reverse(), { txOf: ([, tx]) => tx, idOf: ([id]) => id }).map(([id]) => id),
      expectedOrder,
      "order must not depend on arrival/iteration order",
    );
    const hugeId = txs[0].id;
    const hugeIndex = expectedOrder.indexOf(hugeId);
    assert.ok(hugeIndex >= 0);

    const blocks = [];
    let hugeBlock = null;
    while (s.node.mempool.size > 0) {
      const { block } = await commitNext(s);
      blocks.push(block);
      assert.ok(block.txs.length <= 4, "block must honor maxTxs");
      assert.equal(block.txs.length, 4, "all full blocks should use available slots deterministically");
      if (block.txs.some((tx) => txId(tx) === hugeId)) hugeBlock = block;
    }
    assert.equal(blocks.length, 3);
    assert.ok(hugeBlock, "the huge transaction must be committed");
    assert.equal(hugeBlock.txs.filter((tx) => txId(tx) === hugeId).length, 1);
    assert.ok(hugeBlock.txs.length > 1, "the huge transaction must not take every slot");
    assert.ok(hugeBlock.txs.some((tx) => txId(tx) !== hugeId), "small transactions must share the huge transaction's block");
    assert.deepEqual(
      blocks.flatMap((block) => block.txs.map(txId)),
      expectedOrder,
      "block inclusion follows the first maxTxs entries of the deterministic order",
    );

    // Every transaction settles exactly once; the huge amount pays the same
    // send fee as the small transfers in its block, and only 5% per fee is burned.
    const supplyBeforeBurn = 100_000_000n * SNN;
    let totalBurn = 0n;
    for (const { id } of txs) {
      const record = s.node.settlementFor(id);
      assert.equal(record.outcome, "Committed");
      totalBurn += splitBaseFee(BigInt(record.charged)).burn;
      assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);
    }
    const hugeRecord = s.node.settlementFor(hugeId);
    const smallInHugeBlock = hugeBlock.txs.map(txId).filter((id) => id !== hugeId);
    for (const id of smallInHugeBlock) assert.equal(s.node.settlementFor(id).charged, hugeRecord.charged);
    assert.equal(s.node.state.ledger.balanceOf(s.fee.address), 0n);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBeforeBurn - totalBurn);
    assert.equal(s.node.mempool.size, 0);

    // A bounded store frees space after commit: the previously refused 13th small tx can now enter and commit.
    const late = await s.node.submitTx(overflow);
    assert.equal(late.status, "accepted");
    const { block: lastBlock } = await commitNext(s);
    assert.ok(lastBlock.txs.length <= 4);
    assert.equal(lastBlock.txs.length, 1);
    assert.equal(txId(lastBlock.txs[0]), txId(overflow));
    const lateRecord = s.node.settlementFor(txId(overflow));
    totalBurn += splitBaseFee(BigInt(lateRecord.charged)).burn;
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBeforeBurn - totalBurn);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 phone-size node: small mempool and block limits refuse overflow but keep making progress", async () => {
  const s = await makeEconomicsSetup({
    chainId: "snn-p29-phone",
    blockLimits: { maxTxs: 2, maxBytes: 1_000_000 },
    maxMempoolEntries: 4,
    maxMempoolBytes: 4_096,
  });
  try {
    const accepted = [];
    for (let nonce = 0; nonce < 3; nonce++) {
      accepted.push(await submitTx(s.node, s.alice, s.bob.address, "0.000001", nonce));
    }
    accepted.push(await submitTx(s.node, s.carol, s.bob.address, "0.000001", 0));
    assert.equal(s.node.mempool.size, 4);
    assert.ok(s.node.mempoolBytes <= 4_096);

    const fifth = await signedTransfer(s.carol, s.bob.address, "0.000001", 1);
    await assert.rejects(s.node.submitTx(fifth), { code: "MEMPOOL_FULL" });
    assert.equal(s.node.mempool.size, 4);

    const committedIds = [];
    const first = await commitNext(s);
    assert.equal(first.block.txs.length, 2);
    committedIds.push(...first.block.txs.map(txId));
    assert.equal(s.node.mempool.size, 2);

    // Space is available again; the phone-sized node admits and commits the next small transfer.
    const late = await submitTx(s.node, s.carol, s.bob.address, "0.000001", 1);
    assert.equal(s.node.mempool.size, 3);
    assert.ok(s.node.mempoolBytes <= 4_096);
    const second = await commitNext(s);
    assert.ok(second.block.txs.length <= 2);
    committedIds.push(...second.block.txs.map(txId));
    while (s.node.mempool.size > 0) {
      const { block } = await commitNext(s);
      assert.ok(block.txs.length <= 2);
      committedIds.push(...block.txs.map(txId));
    }
    assert.equal(committedIds.length, 5);
    let totalBurn = 0n;
    for (const id of new Set(committedIds)) {
      const record = s.node.settlementFor(id);
      assert.equal(record.outcome, "Committed");
      totalBurn += splitBaseFee(BigInt(record.charged)).burn;
      assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);
    }
    assert.ok(committedIds.includes(late.id));
    assert.equal(s.node.state.ledger.totalBalance([]), 100_000_000n * SNN - totalBurn);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 byte-budget refusal keeps mempool state coherent and block count bounded", async () => {
  const tiny = await makeEconomicsSetup({
    chainId: "snn-p29-byte-full",
    maxMempoolBytes: 1,
    blockLimits: { maxTxs: 2, maxBytes: 1_000_000 },
  });
  try {
    const tx = await signedTransfer(tiny.alice, tiny.bob.address, "1", 0);
    await assert.rejects(tiny.node.submitTx(tx), { code: "MEMPOOL_BYTES_FULL" });
    assert.equal(tiny.node.mempool.size, 0);
    assert.equal(tiny.node.mempoolBytes, 0);
    assert.equal(tiny.node.mempoolState, null);
  } finally {
    stopAndRelease(tiny.node);
    cleanupDir(tiny.dir);
  }
});
