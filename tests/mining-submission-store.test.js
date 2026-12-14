import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mine } from "../chain/pow.js";
import { createMiningJob, MiningJobRegistry } from "../node/mining-job-contract.js";
import { DurableMiningSubmissionStore } from "../node/mining-submission-store.js";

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

test("durable mining store survives restart and refuses a second consume for the same job", () => {
  withDirectory((dir) => {
    const first = new DurableMiningSubmissionStore(dir);
    assert.equal(first.consume("aa".repeat(32), "bb".repeat(32), expiresAt), true);
    assert.equal(first.consume("aa".repeat(32), "cc".repeat(32), expiresAt), false);

    const reopened = new DurableMiningSubmissionStore(dir);
    assert.equal(reopened.has("aa".repeat(32)), true);
    assert.equal(reopened.size, 1);
    assert.equal(reopened.consume("aa".repeat(32), "cc".repeat(32), expiresAt), false);
  });
});

test("registry persists a valid solution before accepting and blocks re-registration after restart", () => {
  withDirectory((dir) => {
    const { job, nonce } = fixture();
    const store = new DurableMiningSubmissionStore(dir);
    const registry = new MiningJobRegistry({ submissionStore: store });
    registry.register(job, { now });
    const result = registry.accept({
      jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 1,
    });
    assert.equal(result.jobId, job.jobId);

    const reopenedStore = new DurableMiningSubmissionStore(dir);
    const reopenedRegistry = new MiningJobRegistry({ submissionStore: reopenedStore });
    assert.throws(() => reopenedRegistry.register(job, { now: now + 2 }), {
      code: "MINING_JOB_DUPLICATE",
    });
  });
});

test("durable store fails closed at its configured capacity", () => {
  withDirectory((dir) => {
    const store = new DurableMiningSubmissionStore(dir, { maxEntries: 1 });
    assert.equal(store.consume("aa".repeat(32), "bb".repeat(32), expiresAt), true);
    assert.throws(() => store.consume("cc".repeat(32), "dd".repeat(32), expiresAt), {
      code: "MINING_STORE_FULL",
    });
  });
});

test("durable store rejects malformed identifiers and corrupted journal data", () => {
  withDirectory((dir) => {
    const store = new DurableMiningSubmissionStore(dir);
    assert.throws(() => store.has("not-a-hash"), { code: "MINING_STORE_INVALID" });
    assert.throws(() => store.consume("aa".repeat(32), "bad", expiresAt), {
      code: "MINING_STORE_INVALID",
    });
    store.consume("aa".repeat(32), "bb".repeat(32), expiresAt);
    const segment = join(dir, "mining-submissions", "seg-000001.log");
    appendFileSync(segment, "{}\n");
    assert.throws(() => new DurableMiningSubmissionStore(dir), { code: "LOG_CORRUPT" });
  });
});

