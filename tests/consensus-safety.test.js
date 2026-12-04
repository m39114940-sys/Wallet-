import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsensusSafetyStore } from "../node/consensus-safety.js";

async function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-consensus-safety-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("validator vote intent survives restart and permits only an identical re-sign", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-test", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.recordVote(1, 0, "prevote", "a".repeat(64));

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-test", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const state = reopened.beginHeight(1);
    assert.equal(state.votes["0|prevote"], "a".repeat(64));
    assert.doesNotThrow(() => reopened.recordVote(1, 0, "prevote", "a".repeat(64)));
    assert.throws(
      () => reopened.recordVote(1, 0, "prevote", "b".repeat(64)),
      { code: "CONSENSUS_DOUBLE_SIGN_BLOCKED" },
    );
  });
});

test("consensus lock survives restart", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    const block = { height: 1, hash: "c".repeat(64), txs: [] };
    const polka = [{ validator: "validator-key", signature: "signed-polka" }];
    first.setLock(1, 2, block, polka);

    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-lock", validator: "validator-key" });
    reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    assert.deepEqual(reopened.beginHeight(1).lock, {
      round: 2, hash: "c".repeat(64), block, polka,
    });
  });
});

test("a committed height marker detects rollback to an older chain", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rollback", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.markCommitted(1, "d".repeat(64));

    const validBlocks = [{ hash: "genesis" }, { hash: "d".repeat(64) }];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rollback", validator: "validator-key" });
    reopened.load({ chainHeight: 1, blocks: validBlocks });
    assert.throws(
      () => new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-rollback", validator: "validator-key" }).load({ chainHeight: 0, blocks: [], allowInitialize: true }),
      { code: "CONSENSUS_SAFETY_ROLLBACK" },
    );
    assert.throws(() => reopened.beginHeight(0), { code: "CONSENSUS_SAFETY_ROLLBACK" });
  });
});

test("a replay-verified chain ahead of the journal is safely reconciled after a crash", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-reconcile", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);

    const chain = [
      { hash: "genesis" },
      { hash: "a".repeat(64) },
      { hash: "b".repeat(64) },
    ];
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-reconcile", validator: "validator-key" });
    reopened.load({ chainHeight: 2, blocks: chain });
    reopened.markCommitted(2, chain[2].hash);
    assert.equal(reopened.state.committedHeight, 2);
    assert.equal(reopened.state.committedHash, chain[2].hash);
    assert.equal(reopened.state.height, 2);
  });
});

test("a journal more than one height ahead of the replayed chain is rejected", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-ahead", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    first.beginHeight(1);
    first.beginHeight(2);
    first.beginHeight(3);
    const reopened = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-ahead", validator: "validator-key" });
    assert.throws(
      () => reopened.load({ chainHeight: 0, blocks: [], allowInitialize: true }),
      { code: "CONSENSUS_SAFETY_ROLLBACK" },
    );
  });
});

test("a missing journal on an existing genesis data directory is not silently recreated", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-missing", validator: "validator-key" });
    assert.throws(
      () => store.load({ chainHeight: 0, blocks: [] }),
      { code: "CONSENSUS_SAFETY_MIGRATION_REQUIRED" },
    );
  });
});

test("an existing validator chain without a journal requires explicit migration", async () => {
  await withDir(async (dir) => {
    const store = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-migration", validator: "validator-key" });
    assert.throws(
      () => store.load({ chainHeight: 8, blocks: [] }),
      { code: "CONSENSUS_SAFETY_MIGRATION_REQUIRED" },
    );
  });
});

test("journal identity mismatch and symlink files are rejected", async () => {
  await withDir(async (dir) => {
    const first = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-identity", validator: "validator-key" });
    first.load({ chainHeight: 0, blocks: [], allowInitialize: true });
    const wrong = new ConsensusSafetyStore({ dataDir: dir, chainId: "other-chain", validator: "validator-key" });
    assert.throws(() => wrong.load({ chainHeight: 0, blocks: [], allowInitialize: true }), /غير صالح/);

    const journal = join(dir, "consensus-safety.json");
    const real = join(dir, "real-journal.json");
    renameSync(journal, real);
    symlinkSync(real, journal);
    const linked = new ConsensusSafetyStore({ dataDir: dir, chainId: "safety-identity", validator: "validator-key" });
    assert.throws(() => linked.load({ chainHeight: 0, blocks: [], allowInitialize: true }), /ملف أمان الإجماع/);
  });
});
