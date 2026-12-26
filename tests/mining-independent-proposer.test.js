import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workHash } from "../chain/pow.js";
import {
  createMiningJob,
  verifyMiningSubmission,
  MiningJobRegistry,
} from "../node/mining-job-contract.js";
import { DurableMiningSubmissionStore } from "../node/mining-submission-store.js";
import { StorageLock } from "../node/storage-lock.js";

const target = 1n << 250n;
const config = { chainId: "snn-independent-miner-proposer-test" };
const parent = { height: 12, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };
const now = 1_700_000_000_100;
const expiresAt = now + 30_000;

function makeJob(merkleRoot = "22".repeat(32)) {
  return createMiningJob({
    config, parent,
    block: { height: parent.height + 1, prevHash: parent.hash, merkleRoot, timestamp: parent.timestamp + 1_000 },
    expectedTarget: target, now, expiresAt,
  });
}

function findNonce(job, predicate = () => true) {
  const header = {
    chainId: job.chainId, height: job.height, parentHash: job.parentHash,
    merkleRoot: job.merkleRoot, timestamp: job.timestamp, target,
  };
  for (let nonce = 0; nonce < 1_000_000; nonce += 1) {
    if (workHash({ ...header, nonce }) <= target && predicate(nonce)) return nonce;
  }
  throw new Error("deterministic test nonce search exhausted");
}

function withDirectory(run) {
  const dir = mkdtempSync(join(tmpdir(), "snn-mining-replica-"));
  try { run(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

function openReplica(dir, job) {
  const lock = new StorageLock(dir);
  lock.acquire();
  const store = new DurableMiningSubmissionStore(dir, { storageLock: lock });
  const registry = new MiningJobRegistry({ submissionStore: store });
  registry.register(job, { now });
  return { lock, store, registry };
}

test("independent proposer journals are local barriers, not a global replay coordinator", () => {
  const job = makeJob();
  const nonce = findNonce(job);

  withDirectory((leftDir) => withDirectory((rightDir) => {
    const left = openReplica(leftDir, job);
    const right = openReplica(rightDir, job);
    try {
      const acceptedLeft = left.registry.accept({
        jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 1,
      });
      const acceptedRight = right.registry.accept({
        jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 1,
      });
      assert.equal(acceptedLeft.submissionId, acceptedRight.submissionId);
      assert.equal(acceptedLeft.jobId, acceptedRight.jobId);
      assert.throws(() => left.registry.accept({
        jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 2,
      }), { code: "MINING_JOB_ALREADY_CONSUMED" });
      assert.throws(() => right.registry.accept({
        jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 2,
      }), { code: "MINING_JOB_ALREADY_CONSUMED" });
    } finally {
      left.lock.release();
      right.lock.release();
    }

    const restartedLeftLock = new StorageLock(leftDir);
    restartedLeftLock.acquire();
    const restartedLeftStore = new DurableMiningSubmissionStore(leftDir, { storageLock: restartedLeftLock });
    assert.equal(restartedLeftStore.has(job.jobId), true);
    restartedLeftLock.release();

    const restartedRightLock = new StorageLock(rightDir);
    restartedRightLock.acquire();
    const restartedRightStore = new DurableMiningSubmissionStore(rightDir, { storageLock: restartedRightLock });
    assert.equal(restartedRightStore.has(job.jobId), true);
    restartedRightLock.release();
  }));
});

test("a proof is bound to one candidate commitment and cannot be reused for another job", () => {
  const firstJob = makeJob("22".repeat(32));
  const secondJob = makeJob("33".repeat(32));
  assert.notEqual(firstJob.jobId, secondJob.jobId);

  const nonce = findNonce(firstJob, (candidateNonce) => {
    const secondHeader = {
      chainId: secondJob.chainId, height: secondJob.height, parentHash: secondJob.parentHash,
      merkleRoot: secondJob.merkleRoot, timestamp: secondJob.timestamp, target, nonce: candidateNonce,
    };
    return workHash(secondHeader) > target;
  });

  const accepted = verifyMiningSubmission({
    job: firstJob, submission: { jobId: firstJob.jobId, nonce },
    config, currentTip: parent, expectedTarget: target, now: now + 1,
  });
  assert.equal(accepted.jobId, firstJob.jobId);

  assert.throws(() => verifyMiningSubmission({
    job: secondJob, submission: { jobId: secondJob.jobId, nonce },
    config, currentTip: parent, expectedTarget: target, now: now + 1,
  }), { code: "POW_INVALID" });
});
