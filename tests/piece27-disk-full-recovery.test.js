// Piece 27: disk-full / ENOSPC fail-closed and recovery after space returns.
// Deterministic fault injection through the real Node fs bindings (renameSync),
// covering mempool, transition log, settlement log, witness high-water, admission
// ledger, signer evidence store, and the node fail-stop + restart path.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MempoolStore } from "../node/mempool-store.js";
import { TxTransitionLog } from "../node/tx-transition-log.js";
import { TxSettlementLog } from "../node/tx-settlement-log.js";
import { WitnessHighWaterStore } from "../node/witness-highwater-store.js";
import { DurableAdmissionReplayLedger } from "../node/durable-admission-replay-ledger.js";
import { FileEvidenceStore } from "../node/signer-evidence-file-store.js";
import { startupEvidenceDigest } from "../node/signer-startup-evidence-gate.js";
import { StorageLock } from "../node/storage-lock.js";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const fs = createRequire(import.meta.url)("node:fs");
const originalRenameSync = fs.renameSync;
let failTarget = null;

function installFault() {
  fs.renameSync = (from, to) => {
    if (failTarget !== null && failTarget(to)) {
      const error = new Error("ENOSPC: no space left on device");
      error.code = "ENOSPC";
      throw error;
    }
    return originalRenameSync(from, to);
  };
  syncBuiltinESMExports();
}

function restoreFault() {
  failTarget = null;
}

installFault();

function targetIs(path) {
  return (to) => to === path;
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `snn-p27-disk-${prefix}-`));
}

const HEX = (c) => c.repeat(64);
const TX_ID_A = HEX("a");
const TX_ID_B = HEX("b");

function transition(txId, from, to, at = 1000) {
  return { txId, from, to, reasonCode: "TEST", height: null, blockHash: null, at };
}

function settlement(txId, at = 1000) {
  return {
    txId,
    holdId: "hold-1",
    held: "100",
    admissionFee: "10",
    admissionReason: "TX_ADMISSION",
    executionFee: "20",
    executionReason: "TX_EXECUTION",
    charged: "30",
    refunded: "70",
    reason: "TEST",
    outcome: "Committed",
    height: 1,
    blockHash: HEX("c"),
    at,
  };
}

test("P27: mempool ENOSPC fails closed, keeps old state, and accepts writes after space returns", () => {
  const dir = tempDir("mempool");
  try {
    const path = join(dir, "mempool.json");
    const identity = "chain|genesis";
    const tx1 = { from: "a", to: "b", amount: "1", nonce: 0 };
    const tx2 = { from: "a", to: "b", amount: "2", nonce: 1 };
    const store = new MempoolStore(path, { identity, maxEntries: 2, maxBytes: 4096 }).load();
    store.save([tx1]);
    failTarget = targetIs(path);
    assert.throws(() => store.save([tx1, tx2]),
      (error) => error.code === "MEMPOOL_WRITE_FAILED" && error.cause?.code === "ENOSPC");
    assert.deepEqual(new MempoolStore(path, { identity, maxEntries: 2, maxBytes: 4096 }).load().entries, [tx1]);
    failTarget = null;
    store.save([tx1, tx2]);
    assert.deepEqual(new MempoolStore(path, { identity, maxEntries: 2, maxBytes: 4096 }).load().entries, [tx1, tx2]);
  } finally {
    restoreFault();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P27: transition log ENOSPC refuses the append and recovers after space returns", () => {
  const dir = tempDir("transition");
  try {
    const path = join(dir, "transitions.json");
    const identity = "chain|genesis";
    const log = new TxTransitionLog(path, { identity }).load();
    log.append(transition(TX_ID_A, null, "Received"));
    const before = readFileSync(path, "utf8");
    failTarget = targetIs(path);
    assert.throws(() => log.append(transition(TX_ID_B, null, "Received")),
      (error) => error.code === "TX_LOG_WRITE_FAILED" && error.cause?.code === "ENOSPC");
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(log.sequence, 1);
    failTarget = null;
    log.append(transition(TX_ID_B, null, "Received"));
    assert.equal(log.sequence, 2);
    const reopened = new TxTransitionLog(path, { identity }).load();
    assert.equal(reopened.sequence, 2);
    assert.equal(reopened.history(TX_ID_B).length, 1);
  } finally {
    restoreFault();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P27: settlement log ENOSPC refuses the append and recovers after space returns", () => {
  const dir = tempDir("settlement");
  try {
    const path = join(dir, "settlements.json");
    const identity = "chain|genesis";
    const log = new TxSettlementLog(path, { identity }).load();
    log.append(settlement(TX_ID_A));
    const before = readFileSync(path, "utf8");
    failTarget = targetIs(path);
    assert.throws(() => log.append(settlement(TX_ID_B, 2000)),
      (error) => error.code === "SETTLEMENT_LOG_WRITE_FAILED" && error.cause?.code === "ENOSPC");
    assert.equal(readFileSync(path, "utf8"), before);
    assert.equal(log.sequence, 1);
    failTarget = null;
    log.append(settlement(TX_ID_B, 2000));
    assert.equal(log.sequence, 2);
    const reopened = new TxSettlementLog(path, { identity }).load();
    assert.equal(reopened.sequence, 2);
    assert.equal(reopened.get(TX_ID_B).outcome, "Committed");
  } finally {
    restoreFault();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P27: witness high-water ENOSPC fails closed and recovers on reopen after space returns", () => {
  const dir = tempDir("witness");
  try {
    const path = join(dir, "witness-highwater.log");
    const store = new WitnessHighWaterStore(path, { chainId: "chain-a" });
    store.load();
    store.record({ height: 1, round: 0, kind: "vote" });
    const before = readFileSync(path, "utf8");
    failTarget = targetIs(path);
    assert.throws(() => store.record({ height: 2, round: 0, kind: "vote" }),
      (error) => error.code === "WITNESS_HIGHWATER_WRITE_FAILED" && error.cause?.code === "ENOSPC");
    assert.throws(() => store.record({ height: 2, round: 0, kind: "vote" }),
      (error) => error.code === "WITNESS_HIGHWATER_POISONED");
    assert.equal(readFileSync(path, "utf8"), before);
    failTarget = null;
    const reopened = new WitnessHighWaterStore(path, { chainId: "chain-a" });
    reopened.load();
    assert.deepEqual(reopened.highest(), { height: 1, round: 0, kind: "vote" });
    reopened.record({ height: 2, round: 0, kind: "vote" });
    assert.deepEqual(reopened.highest(), { height: 2, round: 0, kind: "vote" });
  } finally {
    restoreFault();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P27: admission replay ledger ENOSPC poisons the instance and recovers on reopen", () => {
  const dir = tempDir("admission");
  const lock = new StorageLock(dir);
  lock.acquire();
  try {
    const path = join(dir, "admission.log");
    const options = { storageLock: lock, identity: "node-a" };
    const item = (index) => ({
      challengeNonce: index.toString(16).padStart(32, "0"),
      expiresAt: 5000,
      proofDigest: HEX("a"),
    });
    const ledger = new DurableAdmissionReplayLedger(path, options);
    ledger.consume(item(1));
    failTarget = targetIs(path);
    assert.throws(() => ledger.consume(item(2)),
      (error) => error.code === "ADMISSION_LEDGER_WRITE_FAILED" && error.cause?.code === "ENOSPC");
    assert.equal(ledger.size, 1);
    assert.throws(() => ledger.consume(item(2)),
      (error) => error.code === "ADMISSION_LEDGER_POISONED");
    failTarget = null;
    ledger.close();
    const reopened = new DurableAdmissionReplayLedger(path, options);
    assert.equal(reopened.size, 1);
    reopened.consume(item(2));
    assert.equal(reopened.size, 2);
    reopened.close();
  } finally {
    restoreFault();
    try { lock.release(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P27: signer evidence store ENOSPC keeps the last record and retries after space returns", { skip: process.platform === "win32" }, async () => {
  const dir = tempDir("evidence");
  try {
    const store = new FileEvidenceStore(dir);
    const record = (index) => ({
      version: 1,
      chainId: "snn-test",
      validator: HEX("a"),
      signerInstanceId: "signer-1",
      reconciliationDigest: HEX("b"),
      signerGeneration: index,
      signerRecordCount: index,
      signerDigest: HEX("c"),
      witnessHeight: 42,
      openedAt: index * 1000,
    });
    const first = record(1);
    const second = record(2);
    const scope = first.chainId + "|" + first.validator + "|" + first.signerInstanceId;
    await store.appendIfPrior(null, first);
    failTarget = (to) => String(to).includes(".jsonl");
    await assert.rejects(
      () => store.appendIfPrior(startupEvidenceDigest(first), second),
      (error) => error.code === "EVIDENCE_STORE_WRITE_FAILED" && error.cause?.code === "ENOSPC",
    );
    failTarget = null;
    assert.deepEqual(await store.latest(scope), first);
    await store.appendIfPrior(startupEvidenceDigest(first), second);
    assert.deepEqual(await store.latest(scope), second);
  } finally {
    restoreFault();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P27: node fails closed on mempool ENOSPC and restarts cleanly after space returns", async () => {
  const dir = tempDir("node");
  const chainId = "snn-p27-disk-node";
  let node;
  let reopened;
  try {
    const alice = await makeAccount(chainId);
    const bob = await makeAccount(chainId);
    const charlie = await makeAccount(chainId);
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({
      chainId,
      timestamp: 1_700_000_000_000,
      allocations: [alice.address, bob.address, charlie.address],
      validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
      maxShareBps: 10_000,
    });
    node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const tx1 = await signedTransfer(alice, bob.address, "1", 0);
    const tx2 = await signedTransfer(alice, charlie.address, "2", 1);
    assert.equal((await node.submitTx(tx1)).status, "accepted");
    failTarget = targetIs(join(dir, "mempool.json"));
    await assert.rejects(node.submitTx(tx2), (error) => error.code === "MEMPOOL_WRITE_FAILED");
    assert.equal(node.storageFault?.code, "MEMPOOL_WRITE_FAILED");
    assert.throws(() => node.status(), (error) => error.code === "STORAGE_FAULT");
    failTarget = null;
    try { await node.close(); } catch {}
    node = null;

    reopened = new ChainNode({ dataDir: dir, genesis, validator });
    await reopened.init();
    assert.equal(reopened.storageFault, null);
    assert.equal(reopened.mempool.size, 1);
    const tx3 = await signedTransfer(alice, charlie.address, "3", 1);
    assert.equal((await reopened.submitTx(tx3)).status, "accepted");
    assert.equal(reopened.status().mempool, 2);
  } finally {
    restoreFault();
    try { await node?.close(); } catch {}
    try { await reopened?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
