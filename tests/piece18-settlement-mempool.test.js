import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig, applyBlock } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { FeeModel, quoteFee } from "../econ/fee-model.js";
import { MempoolStore } from "../node/mempool-store.js";
import { atomicWriteFile } from "../node/atomic-store-file.js";
import { TxLifecycle } from "../node/tx-lifecycle.js";

const EASY = "0000" + "f".repeat(60);

async function simpleNode(chainId) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p18-"));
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
  await node.init();
  return { dir, genesis, validator, alice, bob, node };
}

async function economicsNode(chainId) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p18-econ-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const fee = await makeAccount(chainId);
  const treasury = await makeAccount(chainId);
  const pool = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const econ = {
    feeModel: "v1.1",
    sendFeeMicro: "1000",
    maxSendFeeMicro: "10000",
    executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: "1000000000000",
    blockCapacity: "10",
    blocksPerPeriod: "4",
    feeAddress: fee.address,
    treasuryAddress: treasury.address,
    poolAddress: pool.address,
    genesisAllocations: [
      { address: alice.address, units: "50000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: pool.address, units: "1000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: treasury.address, units: "49000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
    ],
  };
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    economics: econ,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  await node.init();
  return { dir, genesis, validator, alice, bob, node };
}

function stopAndRelease(node) {
  try { node.stop(); } catch { /* test cleanup */ }
  try { if (node.storageLock.token !== null) node.storageLock.release(); } catch { /* test cleanup */ }
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

function assertSettledHold(hold, { amount, charged, refunded }) {
  assert.notEqual(hold.status, "held");
  assert.equal(hold.settled, true);
  assert.equal(hold.amount, amount);
  assert.equal(hold.charged, charged);
  assert.equal(hold.refunded, refunded);
  assert.equal(hold.released, refunded);
  assert.equal(hold.charged + hold.released, hold.amount);
}

test("P18: cancelled transaction on an economics chain pays admission fee only; execution cost is zero", async () => {
  const s = await economicsNode("snn-p18-cancel");
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100000;
    const id = (await s.node.submitTx(tx)).txId;
    assert.equal(s.node.feeHolds.get(id).amount, 2000n); // 1000 send fee + 1000 worst-case execution
    const record = await s.node.cancelTx(id, { reasonCode: "POLICY_CANCEL" });
    assert.equal(record.outcome, "Cancelled");
    assert.equal(record.held, "2000");
    assert.equal(record.admissionFee, "1000");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "1000");
    assert.equal(record.admissionReason, "ADMISSION_FEE_CANCELLED");
    assert.equal(record.executionReason, "EXECUTION_COST_ZERO_NOT_EXECUTED");
    assert.equal(record.reason, "POLICY_CANCEL");
    assert.equal(s.node.txLifecycle.status(id).state, "Cancelled");
    assertSettledHold(s.node.feeHolds.get(id), { amount: 2000n, charged: 1000n, refunded: 1000n });
    assert.deepEqual(s.node.settlementFor(id), record);
  } finally {
    stopAndRelease(s.node);
    cleanup(s.dir);
  }
});

test("P18: expired transaction on restart pays admission fee only; execution cost is zero", async () => {
  const chainId = "snn-p18-expire";
  const s = await economicsNode(chainId);
  const dir = s.dir;
  let node2;
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100000;
    const id = (await s.node.submitTx(tx)).txId;
    stopAndRelease(s.node);
    // Simulate a lost mempool snapshot while the lifecycle and hold records survive.
    rmSync(join(dir, "mempool.json"), { force: true });
    rmSync(join(dir, "mempool.json.highwater.json"), { force: true });
    node2 = new ChainNode({ dataDir: dir, genesis: s.genesis, validator: s.validator });
    await node2.init();
    assert.equal(node2.txLifecycle.status(id).state, "Expired");
    assert.equal(node2.mempool.has(id), false);
    const record = node2.settlementFor(id);
    assert.equal(record.outcome, "Expired");
    assert.equal(record.admissionFee, "1000");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "1000");
    assert.equal(record.admissionReason, "ADMISSION_FEE_EXPIRED");
    assert.equal(record.executionReason, "EXECUTION_COST_ZERO_NOT_EXECUTED");
    assertSettledHold(node2.feeHolds.get(id), { amount: 2000n, charged: 1000n, refunded: 1000n });
  } finally {
    if (node2) stopAndRelease(node2);
    cleanup(dir);
  }
});

test("P18: execution failure charges real execution cost only and refunds excess", async () => {
  const s = await economicsNode("snn-p18-execfail");
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100000;
    const id = (await s.node.submitTx(tx)).txId;
    const record = await s.node.failTxExecution(id, { actualExecutionFee: 3n, reasonCode: "OUT_OF_GAS" });
    assert.equal(record.outcome, "ExecutionFailed");
    assert.equal(record.admissionFee, "1000");
    assert.equal(record.executionFee, "3"); // real cost, not the 1000 estimate
    assert.equal(record.charged, "1003");
    assert.equal(record.refunded, "997");
    assert.equal(record.executionReason, "EXECUTION_COST_REAL_FAILED");
    assertSettledHold(s.node.feeHolds.get(id), { amount: 2000n, charged: 1003n, refunded: 997n });
  } finally {
    stopAndRelease(s.node);
    cleanup(s.dir);
  }
});

test("P18: network failure refunds the full hold; no hold stays locked", async () => {
  const s = await economicsNode("snn-p18-netfail");
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100000;
    const id = (await s.node.submitTx(tx)).txId;
    const record = await s.node.failTxNetwork(id, { reasonCode: "PEER_TIMEOUT" });
    assert.equal(record.outcome, "NetworkFailure");
    assert.equal(record.admissionFee, "0");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "0");
    assert.equal(record.refunded, "2000");
    assert.equal(record.admissionReason, "ADMISSION_FEE_REFUNDED_NETWORK_FAILURE");
    assert.equal(record.executionReason, "EXECUTION_COST_NONE_NETWORK_FAILURE");
    assertSettledHold(s.node.feeHolds.get(id), { amount: 2000n, charged: 0n, refunded: 2000n });
  } finally {
    stopAndRelease(s.node);
    cleanup(s.dir);
  }
});

test("P18: double debit is refused with FEE_DOUBLE_DEBIT after restart", async () => {
  const chainId = "snn-p18-double";
  const s = await economicsNode(chainId);
  const dir = s.dir;
  let node2;
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100000;
    const id = (await s.node.submitTx(tx)).txId;
    await s.node.cancelTx(id);
    stopAndRelease(s.node);
    node2 = new ChainNode({ dataDir: dir, genesis: s.genesis, validator: s.validator });
    await node2.init();
    assert.equal(node2.settlementFor(id).outcome, "Cancelled");
    assert.equal(node2.feeHolds.get(id).charged, 1000n);
    assert.throws(() => node2.settleFeeHold(id, "Expired"), (err) => err.code === "FEE_DOUBLE_DEBIT");
    assert.throws(() => node2.settleFeeHold(id, "NetworkFailure"), (err) => err.code === "FEE_DOUBLE_DEBIT");
    assert.equal(node2.feeHolds.get(id).charged, 1000n);
    // A terminal transaction cannot re-enter after restart either.
    await assert.rejects(node2.submitTx(tx), (err) => err.code === "TX_TRANSITION_TERMINAL");
  } finally {
    if (node2) stopAndRelease(node2);
    cleanup(dir);
  }
});

test("P18: crash between charge and settlement log write recovers consistently on restart", async () => {
  const chainId = "snn-p18-crash-log";
  const s = await economicsNode(chainId);
  const dir = s.dir;
  let node2;
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    tx.gasLimit = 100000;
    const id = (await s.node.submitTx(tx)).txId;
    await s.node.cancelTx(id);
    stopAndRelease(s.node);
    // Simulate a crash after the hold/lifecycle write but before the settlement log write.
    rmSync(join(dir, "tx-settlements.json"), { force: true });
    rmSync(join(dir, "tx-settlements.json.highwater.json"), { force: true });
    node2 = new ChainNode({ dataDir: dir, genesis: s.genesis, validator: s.validator });
    await node2.init();
    const record = node2.settlementFor(id);
    assert.ok(record);
    assert.equal(record.outcome, "Cancelled");
    assert.equal(record.admissionFee, "1000");
    assert.equal(record.executionFee, "0");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "1000");
    assertSettledHold(node2.feeHolds.get(id), { amount: 2000n, charged: 1000n, refunded: 1000n });
  } finally {
    if (node2) stopAndRelease(node2);
    cleanup(dir);
  }
});

test("P18: corrupt settlement log refuses startup with a stable code", async () => {
  const chainId = "snn-p18-corrupt-log";
  const s = await economicsNode(chainId);
  const dir = s.dir;
  let node2;
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    const id = (await s.node.submitTx(tx)).txId;
    await s.node.cancelTx(id);
    stopAndRelease(s.node);
    writeFileSync(join(dir, "tx-settlements.json"), "{corrupt", "utf8");
    node2 = new ChainNode({ dataDir: dir, genesis: s.genesis, validator: s.validator });
    await assert.rejects(node2.init(), (err) => err.code === "SETTLEMENT_LOG_CORRUPT_JSON");
  } finally {
    if (node2) stopAndRelease(node2);
    cleanup(dir);
  }
});

test("P18: recovery rule preserves Queued/Selected and closes other non-terminal states as Expired", () => {
  const states = ["Received", "Validated", "Queued", "Selected", "Executing"];
  for (const [index, state] of states.entries()) {
    const lc = new TxLifecycle();
    const id = index.toString(16).padStart(64, "0");
    lc.receive(id);
    if (state !== "Received") lc.advanceTo(id, state);
    lc.reconcileChain([], { preserve: [id] });
    if (state === "Queued" || state === "Selected") {
      assert.equal(lc.status(id).state, state);
    } else {
      assert.equal(lc.status(id).state, "Expired");
      assert.equal(lc.status(id).reasonCode, "TX_RECOVERY_NOT_COMMITTED");
    }
  }
});

test("P18: Selected tx survives restart, re-enters mempool, applies once and keeps its fee record", async () => {
  const chainId = "snn-p18-selected";
  const s = await simpleNode(chainId);
  const dir = s.dir;
  let node2;
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    const before = s.node.state.ledger.balanceOf(s.alice.address);
    const id = (await s.node.submitTx(tx)).txId;
    const candidate = await s.node.assemble([]);
    assert.ok(candidate.txs.some((entry) => entry === tx || entry.nonce === tx.nonce));
    assert.equal(s.node.txLifecycle.status(id).state, "Selected");
    assert.equal(s.node.mempool.has(id), true);
    stopAndRelease(s.node);

    node2 = new ChainNode({ dataDir: dir, genesis: s.genesis, validator: s.validator });
    await node2.init();
    assert.equal(node2.txLifecycle.status(id).state, "Selected");
    assert.equal(node2.mempool.has(id), true);
    assert.equal(node2.mempoolStore.entries.length, 1);
    assert.equal(node2.feeHolds.get(id).status, "held");
    const block = await node2.assemble([]);
    const state = await applyBlock(node2.state, block, node2.tip, s.genesis, node2.blocks);
    await node2.commitBlock(block, state);
    assert.equal(node2.txLifecycle.status(id).state, "Committed");
    assert.equal(node2.mempool.has(id), false);
    assert.equal(node2.mempoolStore.entries.length, 0);
    const record = node2.settlementFor(id);
    assert.equal(record.outcome, "Committed");
    assert.equal(record.admissionFee, "0");
    assert.equal(record.executionFee, "0");
    assert.notEqual(node2.feeHolds.get(id).status, "held");
    // Applied exactly once: amount 1 SNN and zero admission fee on this chain.
    assert.equal(node2.state.ledger.balanceOf(s.alice.address), before - 1_000_000n);
    await assert.rejects(node2.submitTx(tx), (err) => err.code === "NONCE_ALREADY_USED");
  } finally {
    if (node2) stopAndRelease(node2);
    cleanup(dir);
  }
});

test("P18: mempool count/byte caps and disk-full leave previous good state intact", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p18-mempool-store-"));
  try {
    const identity = "chain|genesis";
    const path = join(dir, "mempool.json");
    const tx1 = { from: "a", to: "b", amount: "1", nonce: 0 };
    const tx2 = { from: "a", to: "b", amount: "2", nonce: 1 };

    const countStore = new MempoolStore(path, { identity, maxEntries: 1, maxBytes: 4096 });
    countStore.load();
    countStore.save([tx1]);
    assert.throws(() => countStore.save([tx1, tx2]), (err) => err.code === "MEMPOOL_FULL");
    assert.deepEqual(new MempoolStore(path, { identity, maxEntries: 1, maxBytes: 4096 }).load().entries, [tx1]);

    let fail = false;
    const injected = (target, data, options) => {
      if (fail) {
        const err = new Error("ENOSPC");
        err.code = "ENOSPC";
        throw err;
      }
      return atomicWriteFile(target, data, options);
    };
    const diskPath = join(dir, "mempool-disk.json");
    const diskStore = new MempoolStore(diskPath, { identity, maxEntries: 2, maxBytes: 4096, atomicWrite: injected });
    diskStore.load();
    diskStore.save([tx1]);
    fail = true;
    assert.throws(() => diskStore.save([tx1, tx2]), (err) => err.code === "MEMPOOL_WRITE_FAILED");
    fail = false;
    assert.deepEqual(new MempoolStore(diskPath, { identity, maxEntries: 2, maxBytes: 4096 }).load().entries, [tx1]);

    const byteStore = new MempoolStore(join(dir, "mempool-bytes.json"), { identity, maxEntries: 2, maxBytes: 20 });
    byteStore.load();
    assert.throws(() => byteStore.save([tx1]), (err) => err.code === "MEMPOOL_BYTES_FULL");
  } finally {
    cleanup(dir);
  }
});

test("P18: mempool persistence failure stops the node (fails closed) with its stable code", async () => {
  const s = await simpleNode("snn-p18-fail-closed");
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    s.node.mempoolStore.save = () => {
      const err = new Error("ENOSPC");
      err.code = "MEMPOOL_WRITE_FAILED";
      throw err;
    };
    await assert.rejects(s.node.submitTx(tx), (err) => err.code === "MEMPOOL_WRITE_FAILED");
    assert.equal(s.node.storageFault?.code, "MEMPOOL_WRITE_FAILED");
  } finally {
    stopAndRelease(s.node);
    cleanup(s.dir);
  }
});

test("P18: supply conservation across a mixed batch of success, failure, expiry and refund", () => {
  const fm = new FeeModel();
  const cases = [
    ["Committed", { executionFee: 1n }],
    ["ExecutionFailed", { executionFee: 2n }],
    ["Expired", {}],
    ["Cancelled", {}],
    ["NetworkFailure", {}],
    ["Committed", { executionFee: 0n }],
  ];
  let totalHeld = 0n;
  let totalCharged = 0n;
  let totalRefunded = 0n;
  for (const [index, [outcome, options]] of cases.entries()) {
    const q = quoteFee({ resourceUnits: BigInt((index + 1) * 100) });
    const hold = fm.hold("alice", q.maxCost, `tx-mixed-${index}`);
    const record = fm.settle(hold, outcome, options);
    assert.equal(record.held, q.maxCost);
    assert.equal(record.admissionFee + record.executionFee, record.charged);
    assert.equal(record.charged + record.refunded, record.held);
    assert.equal(hold.remaining, 0n);
    assert.equal(hold.charged + hold.released, hold.amount);
    assert.ok(record.admissionReason.length > 0);
    assert.ok(record.executionReason.length > 0);
    if (outcome === "Expired" || outcome === "Cancelled") {
      assert.equal(record.executionFee, 0n);
      assert.equal(record.charged, q.sendFee);
    }
    if (outcome === "ExecutionFailed") {
      assert.equal(record.executionFee, 2n);
      assert.ok(record.refunded < q.executionFee); // estimate is refunded, only real cost charged
    }
    if (outcome === "NetworkFailure") {
      assert.equal(record.charged, 0n);
      assert.equal(record.refunded, q.maxCost);
    }
    totalHeld += record.held;
    totalCharged += record.charged;
    totalRefunded += record.refunded;
  }
  assert.equal(totalCharged + totalRefunded, totalHeld);
});
