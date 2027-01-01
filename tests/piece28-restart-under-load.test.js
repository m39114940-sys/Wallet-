// PIECE 28: node restart under sustained load.
// Deterministic: fixed seeds for accounts and validator, fixed chain config,
// injected pause points in block production, and no wall-clock waits for
// correctness. A restart is forced while assemble() is paused by an external
// mining provider after selecting mempool transactions, while other signed
// transactions are accepted concurrently through node.run().
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { applyBlock, createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE } from "../node/tools.js";
import { addressFromPublicKey, importSigningKey } from "../js/signing.js";
import { signedTransfer } from "./helpers.js";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const EASY = "0000" + "f".repeat(60);
const CHAIN_ID = "snn-piece28-restart-under-load";
const GENESIS_TIME = 1_700_000_000_000;
const MICRO_SNN = 1_000_000n;

function deterministicKey(seed) {
  const seedBytes = Buffer.alloc(32);
  seedBytes[31] = seed;
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, seedBytes]);
  const privateKey = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { der, publicKey };
}

async function deterministicAccount(seed) {
  const { der, publicKey } = deterministicKey(seed);
  const address = await addressFromPublicKey(new Uint8Array(publicKey));
  const signingKey = await importSigningKey(new Uint8Array(der));
  return { seed, privateKeyDer: der, publicKey: new Uint8Array(publicKey), address, chainId: CHAIN_ID, signingKey };
}

function deterministicValidator(seed) {
  const { der, publicKey } = deterministicKey(seed);
  return { privateKeyDer: der.toString("hex"), publicKey: publicKey.toString("hex") };
}

function pausedProvider() {
  let resolveStarted;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  const provider = (_job, { signal } = {}) => new Promise((_resolve, reject) => {
    resolveStarted();
    if (!signal) return;
    if (signal.aborted) {
      reject(new Error("forced restart after provider pause"));
      return;
    }
    signal.addEventListener("abort", () => reject(new Error("forced restart after provider pause")), { once: true });
  });
  return { provider, started };
}

async function forceRestartAtPause(node, production, providerPoint) {
  await providerPoint.started;
  node.stop();
  await assert.rejects(production);
  await node.close();
}

function stopAndRelease(node) {
  try { node.stop(); } catch { /* test cleanup */ }
  try { if (node.storageLock.token !== null) node.storageLock.release(); } catch { /* test cleanup */ }
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

function assertAccountingConsistency(node, { pendingIds = [], committedIds = [] }) {
  node.syncReceiptIndex();
  const pendingSet = new Set(pendingIds);
  const committedSet = new Set(committedIds);
  assert.deepEqual([...node.mempool.keys()].sort(), [...pendingSet].sort(), "durable mempool ids must match expected pending ids");
  assert.equal(node.mempoolStore.entries.length, pendingSet.size, "durable mempool snapshot must match the live mempool");

  for (const id of pendingSet) {
    assert.equal(node.mempool.has(id), true, `pending tx ${id} is not in the durable mempool`);
    const status = node.txLifecycle.status(id);
    assert.ok(status.state === "Queued" || status.state === "Selected", `pending tx ${id} has lifecycle ${status.state}`);
    assert.equal(node.settlementFor(id), null, `pending tx ${id} must not have a settlement record`);
    const hold = node.feeHolds.get(id);
    assert.ok(hold, `pending tx ${id} has no fee hold`);
    assert.equal(hold.status, "held");
    assert.equal(hold.settled, false);
    assert.equal(hold.charged, 0n);
    assert.equal(hold.released, 0n);
    assert.equal(hold.refunded, 0n);
    assert.ok(hold.amount > 0n, `held fee hold ${id} must reserve a positive amount`);
  }

  for (const id of committedSet) {
    const status = node.txLifecycle.status(id);
    assert.equal(status.state, "Committed", `committed tx ${id} lifecycle`);
    const record = node.settlementFor(id);
    assert.ok(record, `committed tx ${id} has no settlement record`);
    assert.equal(record.outcome, "Committed");
    assert.equal(status.height, record.height);
    assert.equal(status.blockHash, record.blockHash);
    assert.equal(node.snnTransactions.get(id)?.height, record.height);
    assert.equal(node.snnTransactions.get(id)?.blockHash, record.blockHash);
    assert.equal(node.mempool.has(id), false);
    const hold = node.feeHolds.get(id);
    assert.ok(hold, `committed tx ${id} has no fee hold`);
    assert.equal(hold.settled, true);
    assert.notEqual(hold.status, "held");
    assert.equal(hold.charged + hold.released, hold.amount);
    assert.equal(hold.refunded, hold.released);
    assert.equal(BigInt(record.held), hold.amount);
    assert.equal(BigInt(record.charged), hold.charged);
    assert.equal(BigInt(record.refunded), hold.released);
  }

  for (const [id, hold] of node.feeHolds) {
    if (hold.status === "held") {
      assert.equal(hold.settled, false);
      assert.equal(hold.charged, 0n);
      assert.equal(hold.released, 0n);
      assert.equal(hold.refunded, 0n);
      assert.equal(pendingSet.has(id), true, `stuck held fee hold ${id} is not a durable pending tx`);
      assert.equal(node.settlementFor(id), null);
      const state = node.txLifecycle.status(id).state;
      assert.ok(state === "Queued" || state === "Selected", `stuck hold ${id} lifecycle ${state}`);
    } else {
      assert.equal(hold.charged + hold.released, hold.amount, `fee hold ${id} does not balance`);
      assert.equal(hold.refunded, hold.released, `fee hold ${id} refund/release mismatch`);
      assert.equal(hold.settled, true, `settled hold ${id} must have settled=true`);
      const record = node.settlementFor(id);
      assert.ok(record, `settled hold ${id} has no settlement record`);
      assert.equal(record.outcome, hold.outcome);
      assert.equal(BigInt(record.charged), hold.charged);
      assert.equal(BigInt(record.refunded), hold.released);
      if (record.outcome === "Committed") {
        assert.equal(committedSet.has(id), true, `committed settlement ${id} is not in the expected committed set`);
        assert.equal(node.txLifecycle.status(id).state, "Committed");
      } else {
        assert.equal(pendingSet.has(id), false, `non-committed settlement ${id} is still pending`);
      }
    }
  }

  for (const record of node.txSettlementLog.entries) {
    if (record.outcome === "Committed") {
      assert.equal(node.snnTransactions.has(record.txId), true, `settlement ${record.txId} claims commit but chain lacks it`);
      assert.equal(record.height, node.snnTransactions.get(record.txId).height);
      assert.equal(record.blockHash, node.snnTransactions.get(record.txId).blockHash);
    } else {
      assert.equal(pendingSet.has(record.txId), false, `pending tx ${record.txId} has a terminal settlement`);
    }
  }
}

test("P28: forced restart mid block production with concurrent tx acceptance keeps blocks, balances, mempool, lifecycle and settlements consistent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p28-restart-load-"));
  const alice = await deterministicAccount(1);
  const bob = await deterministicAccount(2);
  const carol = await deterministicAccount(3);
  const dave = await deterministicAccount(4);
  const eve = await deterministicAccount(5);
  const fee = await deterministicAccount(6);
  const treasury = await deterministicAccount(7);
  const pool = await deterministicAccount(8);
  const validator = deterministicValidator(99);

  const economics = {
    feeModel: "v1.1",
    sendFeeMicro: "1000",
    maxSendFeeMicro: "1000",
    executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: "1000000000000",
    blockCapacity: "10",
    blocksPerPeriod: "4",
    feeAddress: fee.address,
    treasuryAddress: treasury.address,
    poolAddress: pool.address,
    genesisAllocations: [
      [alice, "30000000000000"],
      [carol, "20000000000000"],
      [dave, "20000000000000"],
      [eve, "10000000000000"],
      [pool, "1000000000000"],
      [treasury, "19000000000000"],
    ].map(([account, units]) => ({
      address: account.address,
      units,
      vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" },
    })),
  };
  const genesis = createGenesisConfig({
    chainId: CHAIN_ID,
    timestamp: GENESIS_TIME,
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    economics,
  });

  let node = null;
  let node2 = null;
  let node3 = null;
  let node4 = null;
  try {
    node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const initial = new Map([alice, bob, carol, dave, eve].map((account) => [account.address, node.state.ledger.balanceOf(account.address)]));

    const signed = async (sender, amount, nonce) => {
      const tx = await signedTransfer(sender, bob.address, amount, nonce);
      tx.gasLimit = 100_000;
      return tx;
    };
    const tx1 = await signed(alice, "1", 0);
    const id1 = (await node.run(() => node.submitTx(tx1))).txId;

    // Commit block 1 normally. Later restarts must never lose it.
    const block1 = await node.assemble([]);
    const state1 = await applyBlock(node.state, block1, node.tip, genesis, node.blocks);
    await node.commitBlock(block1, state1);
    assert.equal(node.tip.height, 1);
    assert.equal(node.txLifecycle.status(id1).state, "Committed");
    const record1 = node.settlementFor(id1);
    assert.equal(record1.outcome, "Committed");
    assert.equal(record1.height, 1);
    assert.equal(record1.blockHash, block1.hash);
    assert.ok(BigInt(record1.charged) > 0n, "economics send fee must be charged");

    // Accept tx2, then start block production and pause it after tx2 is selected.
    const tx2 = await signed(carol, "2", 0);
    const id2 = (await node.run(() => node.submitTx(tx2))).txId;
    const pause1 = pausedProvider();
    node.externalMiningProvider = pause1.provider;
    const production1 = node.assemble([]);
    await pause1.started;
    assert.equal(node.txLifecycle.status(id2).state, "Selected");

    // While production is paused, accept two more concurrent transactions.
    const tx3 = await signed(dave, "1", 0);
    const tx4 = await signed(eve, "4", 0);
    const [result3, result4] = await Promise.all([
      node.run(() => node.submitTx(tx3)),
      node.run(() => node.submitTx(tx4)),
    ]);
    const id3 = result3.txId;
    const id4 = result4.txId;
    assert.equal(node.txLifecycle.status(id3).state, "Queued");
    assert.equal(node.txLifecycle.status(id4).state, "Queued");
    assert.equal(node.mempool.size, 3);

    // Forced restart while block production is paused (before any commit of block 2).
    await forceRestartAtPause(node, production1, pause1);
    node = null;

    // Restart 1: committed block 1 is intact; pending txs and holds are durable.
    node2 = new ChainNode({ dataDir: dir, genesis, validator });
    await node2.init();
    assert.equal(node2.storageFault, null);
    assert.equal(node2.tip.height, 1);
    assert.equal(node2.tip.hash, block1.hash);
    assert.equal(node2.txLifecycle.status(id1).state, "Committed");
    assert.equal(node2.settlementFor(id1).outcome, "Committed");
    assert.equal(node2.settlementFor(id1).blockHash, block1.hash);
    assert.equal(node2.state.ledger.balanceOf(alice.address), initial.get(alice.address) - MICRO_SNN - BigInt(record1.charged));
    assert.equal(node2.state.ledger.balanceOf(bob.address), initial.get(bob.address) + MICRO_SNN);
    assert.equal(node2.txLifecycle.status(id2).state, "Selected");
    assert.equal(node2.txLifecycle.status(id3).state, "Queued");
    assert.equal(node2.txLifecycle.status(id4).state, "Queued");
    assertAccountingConsistency(node2, { pendingIds: [id2, id3, id4], committedIds: [id1] });

    // Start block 2 production again on the restarted node, pause after selecting
    // all three pending txs, and accept a fifth concurrent transaction.
    const pause2 = pausedProvider();
    node2.externalMiningProvider = pause2.provider;
    const production2 = node2.assemble([]);
    await pause2.started;
    assert.equal(node2.txLifecycle.status(id2).state, "Selected");
    assert.equal(node2.txLifecycle.status(id3).state, "Selected");
    assert.equal(node2.txLifecycle.status(id4).state, "Selected");
    const tx5 = await signed(alice, "3", 1);
    const id5 = (await node2.run(() => node2.submitTx(tx5))).txId;
    assert.equal(node2.txLifecycle.status(id5).state, "Queued");
    assert.equal(node2.mempool.size, 4);

    await forceRestartAtPause(node2, production2, pause2);
    node2 = null;

    // Restart 2: both blocks are still at height 1, all four pending txs survive.
    node3 = new ChainNode({ dataDir: dir, genesis, validator });
    await node3.init();
    assert.equal(node3.storageFault, null);
    assert.equal(node3.tip.height, 1);
    assert.equal(node3.tip.hash, block1.hash);
    assert.equal(node3.txLifecycle.status(id2).state, "Selected");
    assert.equal(node3.txLifecycle.status(id3).state, "Selected");
    assert.equal(node3.txLifecycle.status(id4).state, "Selected");
    assert.equal(node3.txLifecycle.status(id5).state, "Queued");
    assertAccountingConsistency(node3, { pendingIds: [id2, id3, id4, id5], committedIds: [id1] });

    // Commit block 2 with all four pending txs. Each is applied exactly once.
    const block2 = await node3.assemble([]);
    assert.equal(block2.height, 2);
    assert.equal(block2.prevHash, block1.hash);
    assert.equal(block2.txs.length, 4);
    const state2 = await applyBlock(node3.state, block2, node3.tip, genesis, node3.blocks);
    await node3.commitBlock(block2, state2);
    assert.equal(node3.tip.height, 2);
    assert.equal(node3.tip.hash, block2.hash);
    assert.equal(node3.mempool.size, 0);
    assert.equal(node3.mempoolStore.entries.length, 0);

    const committedIds = [id1, id2, id3, id4, id5];
    assertAccountingConsistency(node3, { pendingIds: [], committedIds });
    for (const id of [id2, id3, id4, id5]) {
      const record = node3.settlementFor(id);
      assert.equal(record.outcome, "Committed");
      assert.equal(record.height, 2);
      assert.equal(record.blockHash, block2.hash);
      assert.equal(node3.txLifecycle.status(id).height, 2);
      assert.equal(node3.txLifecycle.status(id).blockHash, block2.hash);
    }
    const txAmounts = new Map([
      [id1, { sender: alice, amount: MICRO_SNN }],
      [id2, { sender: carol, amount: 2n * MICRO_SNN }],
      [id3, { sender: dave, amount: MICRO_SNN }],
      [id4, { sender: eve, amount: 4n * MICRO_SNN }],
      [id5, { sender: alice, amount: 3n * MICRO_SNN }],
    ]);
    const expectedSenderDebit = new Map();
    let expectedBobCredit = initial.get(bob.address);
    for (const id of committedIds) {
      const { sender, amount } = txAmounts.get(id);
      const charged = BigInt(node3.settlementFor(id).charged);
      expectedSenderDebit.set(sender.address, (expectedSenderDebit.get(sender.address) ?? 0n) + amount + charged);
      expectedBobCredit += amount;
    }
    for (const sender of [alice, carol, dave, eve]) {
      assert.equal(
        node3.state.ledger.balanceOf(sender.address),
        initial.get(sender.address) - (expectedSenderDebit.get(sender.address) ?? 0n),
        `sender ${sender.address} must be debited exactly once per committed tx`,
      );
    }
    assert.equal(node3.state.ledger.balanceOf(bob.address), expectedBobCredit, "bob must be credited exactly once per committed tx");

    // Final clean restart after commit: no lost block, no double credit/debit,
    // all lifecycle and settlement records agree, and no held fee remains.
    const tipHash = node3.tip.hash;
    const finalBalances = new Map([alice, bob, carol, dave, eve].map((account) => [account.address, node3.state.ledger.balanceOf(account.address)]));
    await node3.close();
    node3 = null;

    node4 = new ChainNode({ dataDir: dir, genesis, validator });
    await node4.init();
    assert.equal(node4.storageFault, null);
    assert.equal(node4.tip.height, 2);
    assert.equal(node4.tip.hash, tipHash);
    assert.equal(node4.mempool.size, 0);
    assertAccountingConsistency(node4, { pendingIds: [], committedIds });
    for (const account of [alice, bob, carol, dave, eve]) {
      assert.equal(node4.state.ledger.balanceOf(account.address), finalBalances.get(account.address));
    }
    await assert.rejects(node4.submitTx(tx1), (error) => error.code === "NONCE_ALREADY_USED");
    await assert.rejects(node4.submitTx(tx5), (error) => error.code === "NONCE_ALREADY_USED");
    assert.throws(() => node4.settleFeeHold(id1, "Expired"), (error) => error.code === "FEE_DOUBLE_DEBIT");
  } finally {
    for (const item of [node, node2, node3, node4]) {
      if (item) stopAndRelease(item);
    }
    cleanup(dir);
  }
});
