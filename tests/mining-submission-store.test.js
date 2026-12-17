import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, appendFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mine } from "../chain/pow.js";
import { createMiningJob, MiningJobRegistry } from "../node/mining-job-contract.js";
import { DurableMiningSubmissionStore } from "../node/mining-submission-store.js";
import { StorageLock } from "../node/storage-lock.js";

const target = 1n << 250n;
const config = { chainId: "snn-durable-mining-test" };
const parent = { height: 4, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };
const block = { height: 5, prevHash: parent.hash, merkleRoot: "22".repeat(32), timestamp: parent.timestamp + 1 };
const now = 1_700_000_000_100;
const expiresAt = now + 30_000;

function fixture() {
  const job = createMiningJob({ config, parent, block, expectedTarget: target, now, expiresAt });
  const solved = mine({
    chainId: config.chainId, height: block.height, parentHash: block.prevHash,
    merkleRoot: block.merkleRoot, timestamp: block.timestamp, target, nonce: 0,
  });
  return { job, nonce: solved.nonce };
}

function withDirectory(run) {
  const dir = mkdtempSync(join(tmpdir(), "snn-mining-store-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}
function lockDirectory(dir) {
  const lock = new StorageLock(dir);
  lock.acquire();
  return lock;
}
function openStore(dir, storageLock) {
  return new DurableMiningSubmissionStore(dir, { storageLock });
}

test("durable mining store survives restart and refuses a second consume for the same job", () => {
  withDirectory((dir) => {
    const firstLock = lockDirectory(dir);
    const first = openStore(dir, firstLock);
    assert.equal(first.consume("aa".repeat(32), "bb".repeat(32), expiresAt), true);
    assert.equal(first.consume("aa".repeat(32), "cc".repeat(32), expiresAt), false);

    firstLock.release();
    const restartedLock = lockDirectory(dir);
    const reopened = openStore(dir, restartedLock);
    assert.equal(reopened.has("aa".repeat(32)), true);
    assert.equal(reopened.size, 1);
    assert.equal(reopened.consume("aa".repeat(32), "cc".repeat(32), expiresAt), false);
    restartedLock.release();
  });
});

test("registry persists a valid solution before accepting and blocks re-registration after restart", () => {
  withDirectory((dir) => {
    const { job, nonce } = fixture();
    const lock = lockDirectory(dir);
    const store = openStore(dir, lock);
    const registry = new MiningJobRegistry({ submissionStore: store });
    registry.register(job, { now });
    const result = registry.accept({
      jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 1,
    });
    assert.equal(result.jobId, job.jobId);

    lock.release();
    const restartedLock = lockDirectory(dir);
    const reopenedStore = openStore(dir, restartedLock);
    const reopenedRegistry = new MiningJobRegistry({ submissionStore: reopenedStore });
    assert.throws(() => reopenedRegistry.register(job, { now: now + 2 }), {
      code: "MINING_JOB_DUPLICATE",
    });
    restartedLock.release();
  });
});

test("durable store fails closed at its configured capacity", () => {
  withDirectory((dir) => {
    const lock = lockDirectory(dir);
    const store = new DurableMiningSubmissionStore(dir, { maxEntries: 1, storageLock: lock });
    assert.equal(store.consume("aa".repeat(32), "bb".repeat(32), expiresAt), true);
    assert.throws(() => store.consume("cc".repeat(32), "dd".repeat(32), expiresAt), {
      code: "MINING_STORE_FULL",
    });
    lock.release();
  });
});

test("durable store rejects malformed identifiers and corrupted journal data", () => {
  withDirectory((dir) => {
    const lock = lockDirectory(dir);
    const store = openStore(dir, lock);
    assert.throws(() => store.has("not-a-hash"), { code: "MINING_STORE_INVALID" });
    assert.throws(() => store.consume("aa".repeat(32), "bad", expiresAt), {
      code: "MINING_STORE_INVALID",
    });
    store.consume("aa".repeat(32), "bb".repeat(32), expiresAt);
    const segment = join(dir, "mining-submissions", "seg-000001.log");
    appendFileSync(segment, "{}\n");
    assert.throws(() => openStore(dir, lock), { code: "LOG_CORRUPT" });
    lock.release();
  });
});


test("durable store requires the active exclusive lock and stops after lock release", () => {
  withDirectory((dir) => {
    assert.throws(() => new DurableMiningSubmissionStore(dir), {
      code: "MINING_STORE_INVALID",
    });
    const lock = lockDirectory(dir);
    const store = openStore(dir, lock);
    lock.release();
    assert.throws(() => store.has("aa".repeat(32)), {
      code: "MINING_STORE_INVALID",
    });
  });
});

 
test("durable store refuses operations after its lock directory is replaced", () => {
  withDirectory((dir) => {
    const originalLock = lockDirectory(dir);
    const store = openStore(dir, originalLock);
    const displacedLockPath = join(dir, "displaced-node-lock");
    renameSync(join(dir, ".snn-node-lock"), displacedLockPath);

    const replacementLock = lockDirectory(dir);
    try {
      assert.throws(() => store.has("aa".repeat(32)), /exclusive node storage lock/i);
      assert.throws(
        () => store.consume("aa".repeat(32), "bb".repeat(32), expiresAt),
        /exclusive node storage lock/i,
      );
      assert.throws(() => originalLock.assertHeld(), /قفل التخزين/);
      assert.throws(() => originalLock.release(), /تغير مجلد قفل التخزين/);
    } finally {
      replacementLock.release();
    }
  });
});


test("expired consumed jobs remain replay-blocked after restart until safe compaction exists", () => {
  withDirectory((dir) => {
    const jobId = "ee".repeat(32);
    const submissionId = "ff".repeat(32);
    const expiredAt = now - 1;
    const firstLock = lockDirectory(dir);
    const first = openStore(dir, firstLock);
    assert.equal(first.consume(jobId, submissionId, expiredAt), true);
    firstLock.release();

    const restartedLock = lockDirectory(dir);
    const reopened = openStore(dir, restartedLock);
    assert.equal(reopened.has(jobId), true);
    assert.equal(reopened.consume(jobId, "aa".repeat(32), expiresAt), false);
    assert.equal(reopened.size, 1);
    restartedLock.release();
  });
});
