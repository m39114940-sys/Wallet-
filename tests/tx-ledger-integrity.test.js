// PIECE 17: transaction lifecycle integrity and ledger invariants.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { ChainNode } from "../node/node.js";
import { TxLifecycle } from "../node/tx-lifecycle.js";
import { TxTransitionLog } from "../node/tx-transition-log.js";
import { highWaterPath } from "../node/atomic-store-file.js";
import {
  applyBlock,
  applyBlockTransaction,
  attachStateRoot,
  blockHashOf,
  buildBlock,
  createGenesisConfig,
  feeOf,
  genesisBlock,
  genesisState,
  txId,
  voteMessage,
  withWork,
} from "../chain/core.js";
import { assertLedgerBatchInvariants } from "../chain/ledger-invariants.js";
import { signText } from "../chain/crypto.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const HASH = (n) => n.toString(16).padStart(64, "0");
const fs = createRequire(import.meta.url)("node:fs");
const T0 = 1_700_000_000;
const EASY = "0000" + "f".repeat(60);

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-tx-ledger-integrity-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function withRenameThrow(predicate, operation) {
  const original = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (predicate(String(from), String(to))) throw new Error("simulated crash before rename");
    return original(from, to);
  };
  syncBuiltinESMExports();
  try {
    return await operation();
  } finally {
    fs.renameSync = original;
    syncBuiltinESMExports();
  }
}

async function setupNode(chainId, extra = {}) {
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId,
    timestamp: Date.now(),
    allocations: [alice.address, bob.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
    ...extra,
  });
  return { alice, bob, validator, genesis };
}

async function withCertificate(block, chainId, validator) {
  const signature = await signText(
    validator.privateKeyDer,
    voteMessage(chainId, "precommit", block.height, 0, block.hash),
  );
  return { ...block, certificate: { round: 0, signatures: [{ validator: validator.publicKey, signature }] } };
}

async function commitOne(node, genesis, validator, tx) {
  await node.submitTx(tx);
  const raw = await node.assemble([]);
  const block = await withCertificate(raw, genesis.chainId, validator);
  const next = await applyBlock(node.state, block, node.tip, genesis, node.blocks);
  await node.commitBlock(block, next);
  return block;
}

// ---------------------------------------------------------------------------
// Part A: lifecycle and durable transition log

test("restart from every non-terminal state lands in Expired and never contradictory", async () => {
  for (const state of ["Received", "Validated", "Queued", "Selected", "Executing"]) {
    await withDir(async (dir) => {
      const path = join(dir, "tx-transitions.json");
      const identity = "snn-lifecycle|genesis-a";
      const firstLog = new TxTransitionLog(path, { identity }).load();
      const first = new TxLifecycle({ log: firstLog });
      const id = HASH(1);
      first.advanceTo(id, state);
      assert.equal(first.status(id).state, state);

      const reopened = new TxTransitionLog(path, { identity }).load();
      const recovered = new TxLifecycle({ log: reopened });
      recovered.reconcileChain([]);
      assert.equal(recovered.status(id).state, "Expired", state);
      assert.equal(recovered.status(id).reasonCode, "TX_RECOVERY_NOT_COMMITTED");
      assert.throws(() => recovered.transition(id, "Received"), (error) => error.code === "TX_TRANSITION_TERMINAL");
      assert.equal(reopened.entries.at(-1).to, "Expired");
    });
  }
});

test("restart with a committed transaction keeps Committed when the chain proves it", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tx-transitions.json");
    const identity = "snn-lifecycle|genesis-b";
    const log = new TxTransitionLog(path, { identity }).load();
    const lc = new TxLifecycle({ log });
    const id = HASH(2);
    lc.advanceTo(id, "Committed", { height: 3, blockHash: HASH(30) });
    const reopened = new TxTransitionLog(path, { identity }).load();
    const recovered = new TxLifecycle({ log: reopened });
    const result = recovered.reconcileChain([{ txId: id, height: 3, blockHash: HASH(30) }]);
    assert.equal(result.recovered, 0);
    assert.equal(recovered.status(id).state, "Committed");
    assert.equal(recovered.status(id).height, 3);
  });
});

test("a crash after the state rename and before the sidecar rename recovers one sequence ahead", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tx-transitions.json");
    const sidecar = highWaterPath(path);
    const identity = "snn-lifecycle|genesis-c";
    const log = new TxTransitionLog(path, { identity }).load();
    const lc = new TxLifecycle({ log });
    const id = HASH(3);
    lc.receive(id);

    await withRenameThrow(
      (from, to) => to === sidecar,
      () => {
        assert.throws(
          () => lc.transition(id, "Validated"),
          (error) => error.code === "TX_LOG_SIDECAR_WRITE_FAILED",
        );
      },
    );
    // The state file moved forward while the high-water sidecar is still at sequence 1.
    assert.equal(JSON.parse(readFileSync(path, "utf8")).sequence, 2);
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).sequence, 1);

    const reopened = new TxTransitionLog(path, { identity }).load();
    const recovered = new TxLifecycle({ log: reopened });
    assert.equal(recovered.status(id).state, "Validated");
    assert.equal(reopened.sequence, 2);
    assert.equal(JSON.parse(readFileSync(sidecar, "utf8")).sequence, 2);
    recovered.transition(id, "Queued");
    assert.equal(recovered.status(id).state, "Queued");
  });
});

test("corrupt transition log and rolled-back transition state refuse to load", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tx-transitions.json");
    const identity = "snn-lifecycle|genesis-d";
    const log = new TxTransitionLog(path, { identity }).load();
    const lc = new TxLifecycle({ log });
    lc.receive(HASH(4));
    writeFileSync(path, "{ broken", "utf8");
    assert.throws(() => new TxTransitionLog(path, { identity }).load(), (error) => error.code === "TX_LOG_CORRUPT_JSON");
  });
  await withDir(async (dir) => {
    const path = join(dir, "tx-transitions.json");
    const identity = "snn-lifecycle|genesis-e";
    const log = new TxTransitionLog(path, { identity }).load();
    const lc = new TxLifecycle({ log });
    lc.receive(HASH(5));
    lc.transition(HASH(5), "Validated");
    // Restore the older state file while the newer high-water sidecar survives.
    const old = JSON.parse(readFileSync(path, "utf8"));
    old.entries = old.entries.slice(0, 1);
    old.sequence = 1;
    writeFileSync(path, JSON.stringify(old), "utf8");
    assert.throws(() => new TxTransitionLog(path, { identity }).load(), (error) => error.code === "TX_LOG_ROLLBACK");
  });
});

test("node restart from Queued recovers the durable mempool, then expires only when the snapshot is lost", async () => {
  const chainId = "snn-piece17-queued-restart";
  const { alice, bob, validator, genesis } = await setupNode(chainId);
  await withDir(async (dir) => {
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const id = txId(tx);
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await first.init();
      await first.submitTx(tx);
      assert.equal(first.txLifecycle.status(id).state, "Queued");
    } finally {
      first.stop();
      await first.close().catch(() => {});
    }
    const second = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await second.init();
      // Piece 18: durable mempool recovery keeps a Queued transaction pending; it is not expired.
      assert.equal(second.txLifecycle.status(id).state, "Queued");
      assert.equal(second.mempool.has(id), true);
      assert.equal((await second.submitTx(tx)).status, "known");
    } finally {
      second.stop();
      await second.close().catch(() => {});
    }
    // If the mempool snapshot is gone, the explicit rule closes the non-terminal tx as Expired.
    rmSync(join(dir, "mempool.json"), { force: true });
    rmSync(join(dir, "mempool.json.highwater.json"), { force: true });
    const third = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await third.init();
      assert.equal(third.txLifecycle.status(id).state, "Expired");
      assert.equal(third.txLifecycle.status(id).reasonCode, "TX_RECOVERY_NOT_COMMITTED");
      await assert.rejects(third.submitTx(tx), (error) => error.code === "TX_TRANSITION_TERMINAL");
      assert.equal(third.mempool.size, 0);
    } finally {
      third.stop();
      await third.close().catch(() => {});
    }
  });
});

test("late replay after commit cannot regress or double-apply the transaction", async () => {
  const chainId = "snn-piece17-late-replay";
  const { alice, bob, validator, genesis } = await setupNode(chainId);
  await withDir(async (dir) => {
    const node = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await node.init();
      const tx = await signedTransfer(alice, bob.address, "1", 0);
      const id = txId(tx);
      await commitOne(node, genesis, validator, tx);
      assert.equal(node.txLifecycle.status(id).state, "Committed");
      await assert.rejects(node.submitTx(tx), (error) => error.code === "NONCE_ALREADY_USED");
      assert.equal(node.txLifecycle.status(id).state, "Committed");
      assert.throws(() => node.txLifecycle.transition(id, "Queued"), (error) => error.code === "TX_TRANSITION_TERMINAL");
      assert.equal(node.state.ledger.balanceOf(bob.address), 101_000_000n);
      assert.equal(node.state.ledger.balanceOf(alice.address), 99_000_000n);
    } finally {
      node.stop();
      await node.close().catch(() => {});
    }
  });
});

test("node commit crash between chain write and transition log write recovers without double-apply", async () => {
  const chainId = "snn-piece17-commit-crash";
  const { alice, bob, validator, genesis } = await setupNode(chainId);
  await withDir(async (dir) => {
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const id = txId(tx);
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    let block;
    try {
      await first.init();
      await first.submitTx(tx);
      const raw = await first.assemble([]);
      block = await withCertificate(raw, genesis.chainId, validator);
      const next = await applyBlock(first.state, block, first.tip, genesis, first.blocks);
      await withRenameThrow(
        (from, to) => to === join(dir, "tx-transitions.json"),
        async () => {
          await assert.rejects(
            first.commitBlock(block, next),
            (error) => error.code === "TX_LOG_WRITE_FAILED",
          );
        },
      );
    } finally {
      first.stop();
      await first.close().catch(() => {});
    }

    const second = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await second.init();
      assert.equal(second.tip.height, 1);
      assert.equal(second.txLifecycle.status(id).state, "Committed");
      assert.equal(second.txLifecycle.status(id).height, 1);
      assert.equal(second.txLifecycle.status(id).blockHash, block.hash);
      // One transfer only: restart replayed the chain and reconciled the log, it did not apply twice.
      assert.equal(second.state.ledger.balanceOf(alice.address), 99_000_000n);
      assert.equal(second.state.ledger.balanceOf(bob.address), 101_000_000n);
      await assert.rejects(second.submitTx(tx), (error) => error.code === "NONCE_ALREADY_USED");
    } finally {
      second.stop();
      await second.close().catch(() => {});
    }
  });
});

test("a node with a corrupt transition log refuses to start with a stable code", async () => {
  const chainId = "snn-piece17-log-corrupt";
  const { validator, genesis } = await setupNode(chainId);
  await withDir(async (dir) => {
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    await first.init();
    first.stop();
    await first.close().catch(() => {});
    writeFileSync(join(dir, "tx-transitions.json"), "{ broken", "utf8");
    const second = new ChainNode({ dataDir: dir, genesis, validator });
    await assert.rejects(second.init(), (error) => error.code === "TX_LOG_CORRUPT_JSON");
  });
});

// ---------------------------------------------------------------------------
// Part B: ledger and apply invariants

test("double spend and nonce reuse are refused before and after restart", async () => {
  const chainId = "snn-piece17-nonce-restart";
  const { alice, bob, validator, genesis } = await setupNode(chainId);
  await withDir(async (dir) => {
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    const conflict = await signedTransfer(alice, bob.address, "2", 0);
    const first = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await first.init();
      await commitOne(first, genesis, validator, tx);
      await assert.rejects(first.submitTx(tx), (error) => error.code === "NONCE_ALREADY_USED");
      await assert.rejects(first.submitTx(conflict), (error) => error.code === "NONCE_ALREADY_USED");
    } finally {
      first.stop();
      await first.close().catch(() => {});
    }

    const second = new ChainNode({ dataDir: dir, genesis, validator });
    try {
      await second.init();
      await assert.rejects(second.submitTx(tx), (error) => error.code === "NONCE_ALREADY_USED");
      await assert.rejects(second.submitTx(conflict), (error) => error.code === "NONCE_ALREADY_USED");
      assert.equal(second.state.ledger.balanceOf(bob.address), 101_000_000n);
      assert.equal(second.state.ledger.balanceOf(alice.address), 99_000_000n);
    } finally {
      second.stop();
      await second.close().catch(() => {});
    }
  });
});

test("a transaction absent from the committed block is refused and changes no balance", async () => {
  const chainId = "snn-piece17-absent-tx";
  const { alice, bob, genesis: config } = await setupNode(chainId);
  const state0 = genesisState(config);
  const genesisBlockObject = genesisBlock(config);
  const tx = await signedTransfer(alice, bob.address, "1", 0);
  const empty = buildBlock({
    height: 1,
    timestamp: T0 + 10,
    prevHash: genesisBlockObject.hash,
    txs: [],
  });
  await assert.rejects(
    applyBlockTransaction(state0, tx, empty, config, 0n, 1),
    (error) => error.code === "TX_NOT_IN_COMMITTED_BLOCK",
  );
  assert.equal(state0.ledger.balanceOf(alice.address), 100_000_000n);
  assert.equal(state0.ledger.balanceOf(bob.address), 100_000_000n);

  const containing = buildBlock({
    height: 1,
    timestamp: T0 + 10,
    prevHash: genesisBlockObject.hash,
    txs: [tx],
  });
  await applyBlockTransaction(state0, tx, containing, config, 0n, 1);
  assert.equal(state0.ledger.balanceOf(bob.address), 101_000_000n);
});

test("StateRoot mismatch stops the apply and fails closed without publishing state", async () => {
  const chainId = "snn-piece17-stateroot";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId,
    timestamp: T0,
    allocations: [alice.address, bob.address],
    validators: keys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
  });
  const genesisBlockObject = genesisBlock(config);
  const state0 = genesisState(config);
  const tx = await signedTransfer(alice, bob.address, "3", 0);
  let block = buildBlock({ height: 1, timestamp: T0 + 10, prevHash: genesisBlockObject.hash, txs: [tx] });
  block = await attachStateRoot(state0, block, genesisBlockObject, config);
  block = withWork(block, config, genesisBlockObject);
  const tampered = { ...block, stateRoot: "0x" + "e".repeat(64) };
  tampered.hash = blockHashOf(tampered);
  await assert.rejects(
    applyBlock(state0, tampered, genesisBlockObject, config),
    (error) => error.code === "BAD_STATE_ROOT",
  );
  assert.equal(state0.ledger.balanceOf(alice.address), 100_000_000n);
  assert.equal(state0.ledger.balanceOf(bob.address), 100_000_000n);
  assert.equal(state0.ledger.nextNonce(alice.address), 0);
});

test("supply is conserved over a batch of transfers with fees", async () => {
  const chainId = "snn-piece17-batch-fees";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const carol = await makeAccount(chainId);
  const fee = await makeAccount(chainId);
  const treasury = await makeAccount(chainId);
  const pool = await makeAccount(chainId);
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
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
  const config = createGenesisConfig({
    chainId,
    timestamp: T0,
    allocations: [],
    validators: keys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    economics: econ,
  });
  const genesisBlockObject = genesisBlock(config);
  const state0 = genesisState(config);
  const tx0 = await signedTransfer(alice, bob.address, "1", 0);
  const tx1 = await signedTransfer(alice, bob.address, "2", 1);
  const tx2 = await signedTransfer(alice, carol.address, "3", 2);
  let block = buildBlock({
    height: 1,
    timestamp: T0 + 10,
    prevHash: genesisBlockObject.hash,
    txs: [tx0, tx1, tx2],
  });
  block = await attachStateRoot(state0, block, genesisBlockObject, config);
  block = withWork(block, config, genesisBlockObject);
  const signatures = [];
  for (const i of [0, 1, 2]) {
    signatures.push({
      validator: keys[i].publicKey,
      signature: await signText(keys[i].privateKeyDer, voteMessage(chainId, "precommit", block.height, 0, block.hash)),
    });
  }
  const certified = { ...block, certificate: { round: 0, signatures } };
  const before = state0.ledger.totalBalance([]);
  const next = await applyBlock(state0, certified, genesisBlockObject, config);
  const after = next.ledger.totalBalance([]);
  const feePerTx = feeOf(genesisBlockObject, config);
  const expectedBurn = (feePerTx * 3n * 500n) / 10_000n;
  assert.equal(before - after, expectedBurn);
  assert.equal(next.ledger.balanceOf(bob.address), 3_000_000n);
  assert.equal(next.ledger.balanceOf(carol.address), 3_000_000n);
  assert.equal(next.ledger.balanceOf(alice.address), 50_000_000_000_000n - 6_000_000n - feePerTx * 3n);
  assert.equal(next.ledger.balanceOf(fee.address), 0n);
});

test("batch invariant rejects missing credit, duplicate nonce and wrong nonce state", () => {
  const before = { balances: { a: "100", b: "0" }, nonces: { a: 0 }, transactions: [] };
  const transfer = { type: "transfer", from: "a", to: "b", amount: "10", nonce: 0 };
  assert.throws(
    () => assertLedgerBatchInvariants({
      before,
      after: { balances: { a: "90", b: "5" }, nonces: { a: 1 }, transactions: [] },
      entries: [transfer],
    }),
    (error) => error.code === "LEDGER_SUPPLY_INVARIANT",
  );
  assert.throws(
    () => assertLedgerBatchInvariants({
      before,
      after: { balances: { a: "80", b: "20" }, nonces: { a: 2 }, transactions: [] },
      entries: [transfer, transfer],
    }),
    (error) => error.code === "NONCE_ALREADY_USED",
  );
  assert.throws(
    () => assertLedgerBatchInvariants({
      before,
      after: { balances: { a: "90", b: "10" }, nonces: { a: 0 }, transactions: [] },
      entries: [transfer],
    }),
    (error) => error.code === "LEDGER_NONCE_INVARIANT",
  );
});
