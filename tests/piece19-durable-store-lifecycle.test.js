// PIECE 19: durable-store lifecycle: budgets, sealed audit segments, recovery, tamper refusal.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TxTransitionLog } from "../node/tx-transition-log.js";
import { TxSettlementLog } from "../node/tx-settlement-log.js";
import { TxLifecycle } from "../node/tx-lifecycle.js";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import {
  atomicWriteFile,
  atomicWriteHighWater,
  highWaterPath,
  sha256Hex,
} from "../node/atomic-store-file.js";
import {
  loadSealedSegments,
  normalizeDurableStoreOptions,
  segmentDirectory,
  segmentFileName,
} from "../node/durable-store-lifecycle.js";

const ID = (n) => n.toString(16).padStart(64, "0");
const ID_A = "snn-piece19|genesis-a";

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-piece19-"));
  return Promise.resolve().then(() => fn(dir)).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function addTerminalTx(log, id, state = "Committed", height = 1) {
  const lifecycle = new TxLifecycle({ log });
  if (state === "Committed") {
    lifecycle.advanceTo(id, "Committed", { height, blockHash: ID(0xabc) });
  } else {
    lifecycle.receive(id);
    lifecycle.transition(id, state, { reasonCode: "TEST_" + state.toUpperCase() });
  }
  return lifecycle.status(id);
}

function addSettlement(log, id, outcome = "Committed", height = 1) {
  return log.append({
    txId: id,
    holdId: "fee-hold:" + id,
    held: "2000",
    admissionFee: "1000",
    admissionReason: "ADMISSION_FEE_" + outcome.toUpperCase(),
    executionFee: outcome === "Committed" ? "1000" : "0",
    executionReason: "EXECUTION_TEST",
    charged: outcome === "Committed" ? "2000" : "1000",
    refunded: outcome === "Committed" ? "0" : "1000",
    reason: "TEST_" + outcome.toUpperCase(),
    outcome,
    height,
    blockHash: ID(0xdef),
    at: 1_700_000_000_000 + height,
  });
}

function setupTwoTranscripts(path, identity = ID_A) {
  const log = new TxTransitionLog(path, { identity }).load();
  addTerminalTx(log, ID(1), "Committed", 1);
  addTerminalTx(log, ID(2), "Cancelled", 2);
  return log;
}

test("P19: exhausted budgets refuse with stable codes; config is validated", async () => {
  await withDir(async (dir) => {
    assert.throws(() => normalizeDurableStoreOptions({ auditRetentionDepth: -1 }), (e) => e.code === "DURABLE_STORE_CONFIG_INVALID");
    assert.throws(() => normalizeDurableStoreOptions({ maxTxTransitionEntries: 0 }), (e) => e.code === "DURABLE_STORE_CONFIG_INVALID");

    const path = join(dir, "tx-transitions.json");
    const log = new TxTransitionLog(path, { identity: ID_A, maxEntries: 2, maxBytes: 1024 * 1024 }).load();
    const lc = new TxLifecycle({ log });
    lc.receive(ID(1));
    lc.transition(ID(1), "Validated");
    assert.throws(() => lc.transition(ID(1), "Queued"), (e) => e.code === "TX_LOG_BUDGET_EXCEEDED");
    assert.equal(new TxTransitionLog(path, { identity: ID_A, maxEntries: 100 }).load().entries.length, 2);
    assert.throws(() => new TxTransitionLog(path, { identity: ID_A, maxEntries: 1 }).load(),
      (e) => e.code === "TX_LOG_BUDGET_EXCEEDED");

    const spath = join(dir, "tx-settlements.json");
    const settlements = new TxSettlementLog(spath, { identity: ID_A, maxEntries: 1, maxBytes: 1024 * 1024 }).load();
    addSettlement(settlements, ID(1));
    assert.throws(() => addSettlement(settlements, ID(2)), (e) => e.code === "SETTLEMENT_LOG_BUDGET_EXCEEDED");
    assert.ok(settlements.get(ID(1)));
  });
});

test("P19: compaction seals only terminal records older than retention; in-window records stay live", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tx-transitions.json");
    const log = new TxTransitionLog(path, { identity: ID_A }).load();
    addTerminalTx(log, ID(1), "Committed", 1); // seq 1..6
    addTerminalTx(log, ID(2), "Rejected", 2); // seq 7..8
    addTerminalTx(log, ID(3), "Expired", 3); // seq 9..10
    const before = log.entries;
    const sequenceBefore = log.sequence;
    const depth = 3; // cutoff = 10 - 3 = 7; tx1 last seq 6 is eligible, tx2/tx3 stay

    const result = log.compact({ retentionDepth: depth });
    assert.equal(result.sealedSegments, 1);
    assert.equal(result.sealedEntries, 6);
    assert.equal(result.remainingEntries, before.length - 6);
    assert.ok(result.remainingEntries >= 4);
    const liveAfter = log.entries;
    assert.deepEqual(liveAfter.map((e) => e.txId).filter((id) => id === ID(1)), []);
    for (const entry of before.filter((e) => e.txId !== ID(1))) {
      assert.ok(liveAfter.some((e) => e.seq === entry.seq), "in-window record vanished");
    }
    assert.equal(log.sequence, sequenceBefore);

    const reopened = new TxTransitionLog(path, { identity: ID_A }).load();
    assert.equal(reopened.sealedSegments.length, 1);
    assert.deepEqual(reopened.history(ID(1)).map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
    assert.equal(reopened.history(ID(1)).at(-1).to, "Committed");
    assert.deepEqual(reopened.history(ID(2)), before.filter((e) => e.txId === ID(2)));
    assert.deepEqual(reopened.history(ID(3)), before.filter((e) => e.txId === ID(3)));

    const segmentText = readFileSync(join(segmentDirectory(path), segmentFileName(1)), "utf8");
    const manifest = JSON.parse(segmentText);
    assert.equal(manifest.entryEncoding, "gzip-base64");
    assert.equal(typeof manifest.entries, "string");
    assert.match(manifest.entriesHash, /^[0-9a-f]{64}$/);
    assert.equal(manifest.recordCount, 6);
    assert.equal(manifest.firstSeq, 1);
    assert.equal(manifest.lastSeq, 6);
    assert.equal(manifest.firstHeight, 1);
    assert.equal(manifest.lastHeight, 1);
    assert.match(manifest.segmentId, /^[0-9a-f]{64}$/);
    assert.match(manifest.chainHead, /^[0-9a-f]{64}$/);
    assert.equal(manifest.store, "tx-transition-log");
    assert.equal(manifest.identity, ID_A);

    // A compacted terminal transaction cannot re-enter the lifecycle after restart.
    const lifecycle = new TxLifecycle({ log: reopened, sealedTerminalEntries: reopened.sealedTerminalEntries() });
    assert.equal(lifecycle.status(ID(1)).state, "Committed");
    assert.equal(lifecycle.receive(ID(1)).state, "Committed");
    assert.throws(() => lifecycle.transition(ID(1), "Queued"), (e) => e.code === "TX_TRANSITION_TERMINAL");

    // New appends continue the global sequence and survive restart.
    addTerminalTx(reopened, ID(4), "Cancelled", 4);
    const again = new TxTransitionLog(path, { identity: ID_A }).load();
    assert.equal(again.sequence, reopened.sequence);
    assert.equal(again.history(ID(4)).at(-1).to, "Cancelled");
    assert.equal(again.history(ID(1)).length, 6);
  });
});

test("P19: settlement compaction keeps has/get and full history after restart", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tx-settlements.json");
    const log = new TxSettlementLog(path, { identity: ID_A }).load();
    addSettlement(log, ID(11), "Committed", 1);
    addSettlement(log, ID(12), "Cancelled", 2);
    addSettlement(log, ID(13), "Committed", 3);
    // retention depth 1: only the two oldest records are older than the window
    const result = log.compact({ retentionDepth: 1 });
    assert.equal(result.sealedEntries, 2);
    assert.equal(result.remainingEntries, 1);
    assert.equal(log.has(ID(11)), true);
    assert.equal(log.get(ID(11)).outcome, "Committed");
    assert.equal(log.has(ID(13)), true);

    const reopened = new TxSettlementLog(path, { identity: ID_A }).load();
    assert.equal(reopened.sealedSegments.length, 1);
    assert.equal(reopened.has(ID(11)), true);
    assert.equal(reopened.get(ID(12)).outcome, "Cancelled");
    assert.equal(reopened.history(ID(11)).length, 1);
    assert.equal(reopened.entries.length, 1);
    assert.throws(() => reopened.append({
      ...reopened.get(ID(11)),
      seq: undefined,
    }), (e) => e.code === "FEE_DOUBLE_DEBIT" || e.code === "SETTLEMENT_LOG_CORRUPT");

    addSettlement(reopened, ID(14), "Rejected", 4);
    const again = new TxSettlementLog(path, { identity: ID_A }).load();
    assert.equal(again.get(ID(14)).outcome, "Rejected");
    assert.equal(again.get(ID(11)).outcome, "Committed");
  });
});

test("P19: crash before seal, after seal, after live rewrite, and after sidecar all recover to a whole state", async () => {
  for (const phase of ["before-seal", "after-seal", "after-live-write", "after-sidecar-write"]) {
    await withDir(async (dir) => {
      const path = join(dir, "tx-transitions.json");
      const log = setupTwoTranscripts(path);
      const beforeLive = log.entries;
      const beforeSeq = log.sequence;
      let crashed = false;
      try {
        log.compact({
          retentionDepth: 2,
          onPhase(step) {
            if (step === phase) {
              crashed = true;
              throw new Error("SIMULATED_CRASH_" + phase);
            }
          },
        });
      } catch (error) {
        if (!crashed) throw error;
      }
      assert.equal(crashed, true);
      if (phase === "before-seal") {
        assert.equal(existsSync(segmentDirectory(path)), false);
      }
      const reopened = new TxTransitionLog(path, { identity: ID_A }).load();
      assert.equal(reopened.sequence, beforeSeq);
      assert.equal(reopened.history(ID(1)).length, 6);
      assert.equal(reopened.history(ID(2)).length, 2);
      assert.equal(reopened.history(ID(1)).at(-1).to, "Committed");
      if (phase === "before-seal") {
        // Old state is intact; compaction has not started.
        assert.deepEqual(reopened.entries.map((e) => e.seq), beforeLive.map((e) => e.seq));
        assert.equal(reopened.sealedSegments.length, 0);
      } else {
        assert.equal(reopened.entries.length, 2, phase + " should end fully compacted");
        assert.equal(reopened.sealedSegments.length, 1);
      }
      addTerminalTx(reopened, ID(9), "Committed", 9);
      const again = new TxTransitionLog(path, { identity: ID_A }).load();
      assert.equal(again.history(ID(1)).length, 6);
      assert.equal(again.history(ID(9)).at(-1).to, "Committed");
    });
  }
});

function copyCompacted(sourceDir, targetDir) {
  cpSync(sourceDir, targetDir, { recursive: true });
  return join(targetDir, "tx-transitions.json");
}

test("P19: tampered sealed segments refuse startup with stable segment codes", async () => {
  await withDir(async (root) => {
    // Build a clean compacted fixture in its own directory.
    const seedDir = join(root, "seed");
    mkdirSync(seedDir, { recursive: true });
    const seedPath = join(seedDir, "tx-transitions.json");
    const log = setupTwoTranscripts(seedPath);
    log.compact({ retentionDepth: 2 });
    const seedSegment = join(segmentDirectory(seedPath), segmentFileName(1));
    const seedHead = join(segmentDirectory(seedPath), "head.json");
    const original = readFileSync(seedSegment, "utf8");
    const originalHead = readFileSync(seedHead, "utf8");
    const originalSidecar = readFileSync(highWaterPath(seedSegment), "utf8");

    const cases = [
      ["flipped byte", (path, segment) => {
        const flipped = original.replace(/"firstHeight":1/, '"firstHeight":9');
        assert.notEqual(flipped, original);
        writeFileSync(segment, flipped, "utf8");
      }, /^TX_LOG_SEGMENT_/],
      ["corrupted compressed payload", (path, segment) => {
        const parsed = JSON.parse(original);
        const replacement = parsed.entries[0] === "A" ? "B" : "A";
        parsed.entries = replacement + parsed.entries.slice(1);
        const text = JSON.stringify(parsed);
        assert.notEqual(text, original);
        writeFileSync(segment, text, "utf8");
        atomicWriteHighWater(highWaterPath(segment), {
          store: "tx-transition-log",
          identity: ID_A,
          sequence: 1,
          stateHash: sha256Hex(text),
        });
      }, /^TX_LOG_SEGMENT_(HASH_MISMATCH|CORRUPT|CORRUPT_JSON)$/],
      ["truncated compressed payload", (path, segment) => {
        const parsed = JSON.parse(original);
        parsed.entries = parsed.entries.slice(0, Math.max(4, parsed.entries.length - 16));
        while (parsed.entries.length % 4 !== 0) parsed.entries = parsed.entries.slice(0, -1);
        const text = JSON.stringify(parsed);
        writeFileSync(segment, text, "utf8");
        atomicWriteHighWater(highWaterPath(segment), {
          store: "tx-transition-log",
          identity: ID_A,
          sequence: 1,
          stateHash: sha256Hex(text),
        });
      }, /^TX_LOG_SEGMENT_(HASH_MISMATCH|CORRUPT|CORRUPT_JSON)$/],
      ["edited count", (path, segment) => {
        const parsed = JSON.parse(original);
        parsed.recordCount += 1;
        writeFileSync(segment, JSON.stringify(parsed), "utf8");
      }, /^TX_LOG_SEGMENT_/],
      ["foreign segment id", (path, segment) => {
        const parsed = JSON.parse(original);
        parsed.segmentId = sha256Hex("foreign-segment");
        const text = JSON.stringify(parsed);
        writeFileSync(segment, text, "utf8");
        atomicWriteHighWater(highWaterPath(segment), {
          store: "tx-transition-log",
          identity: ID_A,
          sequence: 1,
          stateHash: sha256Hex(text),
        });
      }, /^TX_LOG_SEGMENT_ID_MISMATCH$/],
      ["foreign identity", (path, segment) => {
        const parsed = JSON.parse(original);
        parsed.identity = "snn-piece19|genesis-b";
        writeFileSync(segment, JSON.stringify(parsed), "utf8");
      }, /^TX_LOG_SEGMENT_/],
      ["truncated file", (path, segment) => {
        truncateSync(segment, Math.max(1, original.length - 25));
      }, /^TX_LOG_SEGMENT_/],
      ["removed newest segment", (path, segment) => {
        unlinkSync(segment);
        unlinkSync(highWaterPath(segment));
      }, /^TX_LOG_SEGMENT_(ROLLBACK|STATE_MISSING)$/],
      ["corrupt head", (path) => {
        const head = join(segmentDirectory(path), "head.json");
        const parsed = JSON.parse(originalHead);
        parsed.ordinal += 1;
        writeFileSync(head, JSON.stringify(parsed), "utf8");
      }, /^TX_LOG_SEGMENT_/],
    ];
    for (const [name, mutate, expected] of cases) {
      const caseDir = join(root, "case-" + name.replaceAll(" ", "-"));
      const path = copyCompacted(seedDir, caseDir);
      const segment = join(segmentDirectory(path), segmentFileName(1));
      // Restore baseline bytes because cpSync copies the pristine seed.
      writeFileSync(segment, original, "utf8");
      writeFileSync(highWaterPath(segment), originalSidecar, "utf8");
      writeFileSync(join(segmentDirectory(path), "head.json"), originalHead, "utf8");
      mutate(path, segment);
      assert.throws(() => new TxTransitionLog(path, { identity: ID_A }).load(),
        (error) => {
          assert.match(error.code ?? "", expected, name + " got " + error.code);
          return true;
        }, name);
    }
  });
});

test("P19: disk-full during compaction keeps the old live state intact", async () => {
  await withDir(async (dir) => {
    // Failure while writing the sealed segment: no segment, old live log intact.
    mkdirSync(join(dir, "segment-full"), { recursive: true });
    const path = join(dir, "segment-full", "tx-transitions.json");
    const seed = new TxTransitionLog(path, { identity: ID_A }).load();
    addTerminalTx(seed, ID(1), "Committed", 1);
    addTerminalTx(seed, ID(2), "Cancelled", 2);
    const before = seed.entries;
    const full = new TxTransitionLog(path, {
      identity: ID_A,
      atomicWrite(target, data, options) {
        if (String(target).includes(".segments")) {
          const error = new Error("ENOSPC");
          error.code = "ENOSPC";
          throw error;
        }
        return atomicWriteFile(target, data, options);
      },
    }).load();
    assert.throws(() => full.compact({ retentionDepth: 2 }), (e) => e.code === "TX_LOG_SEGMENT_WRITE_FAILED");
    const raw = new TxTransitionLog(path, { identity: ID_A }).load();
    assert.deepEqual(raw.entries.map((e) => e.seq), before.map((e) => e.seq));
    assert.equal(raw.sealedSegments.length, 0);

    // Failure while rewriting the live log after a valid seal: live bytes stay old.
    let failLive = false;
    const injected = new TxTransitionLog(path, {
      identity: ID_A,
      atomicWrite(target, data, options) {
        if (failLive && !String(target).includes(".segments")) {
          const error = new Error("ENOSPC");
          error.code = "ENOSPC";
          throw error;
        }
        return atomicWriteFile(target, data, options);
      },
    }).load();
    failLive = true;
    assert.throws(() => injected.compact({ retentionDepth: 2 }), (e) => e.code === "TX_LOG_WRITE_FAILED");
    failLive = false;
    const rawOld = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(rawOld.entries.length, before.length, "old live entries must survive disk-full");
    const recovered = new TxTransitionLog(path, { identity: ID_A }).load();
    assert.equal(recovered.history(ID(1)).length, 6);
    assert.equal(recovered.history(ID(2)).length, 2);
    assert.equal(recovered.entries.length, 2);
  });
});

test("P19: node exposes bounded full history and restarts from compacted stores", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-piece19-node-"));
  const chainId = "snn-piece19-node";
  let node;
  let reopened;
  try {
    const alice = await makeAccount(chainId);
    const charlie = await makeAccount(chainId);
    const bob = await makeAccount(chainId);
    const validator = await generateValidatorKey();
    const genesis = createGenesisConfig({
      chainId,
      timestamp: Date.now(),
      allocations: [alice.address, charlie.address, bob.address],
      validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
      maxShareBps: 10_000,
    });
    node = new ChainNode({ dataDir: dir, genesis, validator });
    await node.init();
    const first = await signedTransfer(alice, bob.address, "1", 0);
    const second = await signedTransfer(charlie, bob.address, "2", 0);
    const id1 = (await node.submitTx(first)).txId;
    const id2 = (await node.submitTx(second)).txId;
    await node.cancelTx(id1, { reasonCode: "TEST_CANCEL_1" });
    await node.cancelTx(id2, { reasonCode: "TEST_CANCEL_2" });
    const cutoffDepth = 1; // keep the newest transaction history in the live log
    const result = node.compactTxStores({ retentionDepth: cutoffDepth });
    assert.ok(result.transitions.sealedEntries > 0);
    assert.ok(result.settlements.sealedEntries > 0);
    const history = node.transactionHistory(id1);
    assert.equal(history.transitions.at(-1).to, "Cancelled");
    assert.equal(history.settlements.at(-1).outcome, "Cancelled");
    assert.ok([...node.transactionHistoryStream(id1)].length >= 2);
    node.stop();
    await node.close();
    node = null;

    reopened = new ChainNode({ dataDir: dir, genesis, validator, auditRetentionDepth: cutoffDepth });
    await reopened.init();
    const after = reopened.transactionHistory(id1);
    assert.equal(after.transitions.at(-1).to, "Cancelled");
    assert.equal(after.settlements.at(-1).outcome, "Cancelled");
    assert.equal(reopened.txLifecycle.status(id1).state, "Cancelled");
    await assert.rejects(reopened.submitTx(first), (error) => error.code === "NONCE_ALREADY_USED" || error.code === "TX_TRANSITION_TERMINAL");
  } finally {
    for (const candidate of [node, reopened]) {
      if (!candidate) continue;
      try { candidate.stop(); } catch { /* test cleanup */ }
      try { if (candidate.storageLock.token !== null) candidate.storageLock.release(); } catch { /* test cleanup */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P19: sealed segments use deterministic compression with round-trip hash and never compress the live log", async () => {
  await withDir(async (root) => {
    const build = (name, options = {}) => {
      const dir = join(root, name);
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "tx-transitions.json");
      const log = new TxTransitionLog(path, { identity: ID_A, ...options }).load();
      addTerminalTx(log, ID(1), "Committed", 1);
      addTerminalTx(log, ID(2), "Cancelled", 2);
      log.compact({ retentionDepth: 2 });
      return path;
    };
    const realNow = Date.now;
    let firstPath;
    let secondPath;
    try {
      Date.now = () => 1_700_000_000_000;
      firstPath = build("first");
      secondPath = build("second");
    } finally {
      Date.now = realNow;
    }
    const firstSegment = readFileSync(join(segmentDirectory(firstPath), segmentFileName(1)), "utf8");
    const secondSegment = readFileSync(join(segmentDirectory(secondPath), segmentFileName(1)), "utf8");
    assert.equal(firstSegment, secondSegment, "compression must be deterministic");
    const parsed = JSON.parse(firstSegment);
    assert.equal(parsed.entryEncoding, "gzip-base64");
    assert.match(parsed.entriesHash, /^[0-9a-f]{64}$/);

    const liveText = readFileSync(firstPath, "utf8");
    const live = JSON.parse(liveText);
    assert.equal(live.store, "tx-transition-log");
    assert.ok(Array.isArray(live.entries), "live log must stay plain JSON");
    assert.equal(live.entryEncoding, undefined);
    assert.equal(readFileSync(highWaterPath(firstPath), "utf8").includes("gzip"), false);

    // Legacy plain segments remain readable after the format addition.
    const plainPath = build("plain", { compressSegments: false });
    const plainRaw = JSON.parse(readFileSync(join(segmentDirectory(plainPath), segmentFileName(1)), "utf8"));
    assert.equal(plainRaw.entryEncoding, undefined);
    assert.ok(Array.isArray(plainRaw.entries));
    const plainReopened = new TxTransitionLog(plainPath, { identity: ID_A }).load();
    assert.equal(plainReopened.history(ID(1)).length, 6);
    const compressedReopened = new TxTransitionLog(firstPath, { identity: ID_A }).load();
    assert.equal(compressedReopened.history(ID(1)).length, 6);
    assert.equal(compressedReopened.history(ID(2)).length, 2);
  });
});

test("P19: sealed segment continuity manifest is verifiable from disk", async () => {
  await withDir(async (dir) => {
    const path = join(dir, "tx-transitions.json");
    const log = setupTwoTranscripts(path);
    log.compact({ retentionDepth: 2, maxSegmentEntries: 2 });
    assert.equal(log.sealedSegments.length, 3);
    const loaded = loadSealedSegments(path, {
      store: "tx-transition-log",
      identity: ID_A,
      prefix: "TX_LOG_SEGMENT",
      validateEntry() {},
    });
    assert.equal(loaded.segments.length, 3);
    assert.equal(loaded.segments.reduce((sum, s) => sum + s.recordCount, 0), 6);
    assert.equal(loaded.segments[0].previousHead, null);
    assert.equal(loaded.segments[1].previousHead, loaded.segments[0].chainHead);
    assert.equal(loaded.segments[2].previousHead, loaded.segments[1].chainHead);
    assert.equal(loaded.head.ordinal, 3);
    assert.equal(loaded.head.chainHead, loaded.segments[2].chainHead);
  });
});
