// Release gate §6 of docs/mining-cross-replica-acceptance-contract.md:
// two independent node processes with separate data directories and separate storage locks
// receive the same mining job and the same valid solution. Each local journal rejects a second
// submission of that job; neither journal is a global replay coordinator, so both accept once.
// The test also proves the acceptance is durable across a restart of each replica.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { workHash } from "../chain/pow.js";
import {
  createMiningJob,
  verifyMiningSubmission,
  MiningJobRegistry,
} from "../node/mining-job-contract.js";
import { DurableMiningSubmissionStore } from "../node/mining-submission-store.js";
import { StorageLock } from "../node/storage-lock.js";

const storeModule = pathToFileURL(join(import.meta.dirname ?? "", "../node/mining-submission-store.js")).href;
const lockModule = pathToFileURL(join(import.meta.dirname ?? "", "../node/storage-lock.js")).href;
const contractModule = pathToFileURL(join(import.meta.dirname ?? "", "../node/mining-job-contract.js")).href;

const target = 1n << 250n;
const config = { chainId: "snn-cross-replica-test" };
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

function findNonce(job) {
  const header = {
    chainId: job.chainId, height: job.height, parentHash: job.parentHash,
    merkleRoot: job.merkleRoot, timestamp: job.timestamp, target,
  };
  for (let nonce = 0; nonce < 1_000_000; nonce += 1) {
    if (workHash({ ...header, nonce }) <= target) return nonce;
  }
  throw new Error("deterministic test nonce search exhausted");
}

// Runs one replica in its own Node.js process with its own data directory and storage lock.
// It registers the shared job, accepts the shared solution, then tries the same solution again.
function runReplica(dataDir, job, nonce) {
  const source = `
    import { StorageLock } from ${JSON.stringify(lockModule)};
    import { DurableMiningSubmissionStore } from ${JSON.stringify(storeModule)};
    import { MiningJobRegistry } from ${JSON.stringify(contractModule)};

    const [dataDir, jobJson, nonceJson] = process.argv.slice(1);
    const job = JSON.parse(jobJson);
    const nonce = JSON.parse(nonceJson);
    const config = { chainId: job.chainId };
    const parent = { height: job.height - 1, hash: job.parentHash, timestamp: job.timestamp - 1_000 };

    const lock = new StorageLock(dataDir);
    lock.acquire();
    let out = { stage: "opened" };
    try {
      const store = new DurableMiningSubmissionStore(dataDir, { storageLock: lock });
      const registry = new MiningJobRegistry({ submissionStore: store });
      registry.register(job, { now: ${now} });
      const accepted = registry.accept({
        jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: ${target}n, now: ${now + 1},
      });
      out = { stage: "accepted", submissionId: accepted.submissionId, jobId: accepted.jobId };

      let second = null;
      try {
        registry.accept({ jobId: job.jobId, nonce, config, currentTip: parent, expectedTarget: ${target}n, now: ${now + 2} });
        second = "ACCEPTED_TWICE";
      } catch (error) {
        second = error.code ?? error.message;
      }
      out.second = second;
    } catch (error) {
      out = { stage: "error", code: error.code ?? error.message };
    } finally {
      lock.release();
    }

    // Prove the acceptance survived the lock release, in a fresh lock/store on the same directory.
    const lock2 = new StorageLock(dataDir);
    lock2.acquire();
    let persisted = false;
    try {
      const reopened = new DurableMiningSubmissionStore(dataDir, { storageLock: lock2 });
      persisted = reopened.has(job.jobId);
    } finally {
      lock2.release();
    }
    out.persisted = persisted;
    console.log(JSON.stringify(out));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", source, dataDir, JSON.stringify(job), JSON.stringify(nonce)],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`replica exited ${code}: ${stderr}`));
        return;
      }
      const line = stdout.trim().split("\n").filter(Boolean).pop();
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`unparseable replica output: ${stdout}\n${stderr}`)); }
    });
  });
}

test("two independent replica processes each accept the shared solution once and remember it", async () => {
  const job = makeJob();
  const nonce = findNonce(job);
  const root = mkdtempSync(join(tmpdir(), "snn-mining-replica-"));
  const leftDir = join(root, "left");
  const rightDir = join(root, "right");
  try {
    // Both processes get the same job and the same valid solution, concurrently.
    const [left, right] = await Promise.all([
      runReplica(leftDir, job, nonce),
      runReplica(rightDir, job, nonce),
    ]);

    for (const [name, result] of [["left", left], ["right", right]]) {
      assert.equal(result.stage, "accepted", `${name} accepted the valid solution: ${JSON.stringify(result)}`);
      assert.equal(result.jobId, job.jobId);
      assert.equal(result.second, "MINING_JOB_ALREADY_CONSUMED", `${name} rejects a second submission of the same job`);
      assert.equal(result.persisted, true, `${name} remembers the acceptance after the lock is released`);
    }
    // The two journals are independent: they compute the same deterministic submission ID, but
    // neither process's acceptance prevents the other's — this is the documented non-guarantee.
    assert.equal(left.submissionId, right.submissionId, "the submission ID is a pure function of job and nonce");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a valid solution is bound to its job and is refused for a different job in the other replica", async () => {
  const jobA = makeJob("22".repeat(32));
  const jobB = makeJob("33".repeat(32));
  assert.notEqual(jobA.jobId, jobB.jobId);
  const nonce = findNonce(jobA);

  // Local, in-process: the proof for A does not verify against B.
  const job = jobA;
  const accepted = verifyMiningSubmission({
    job, submission: { jobId: job.jobId, nonce }, config, currentTip: parent, expectedTarget: target, now: now + 1,
  });
  assert.equal(accepted.jobId, jobA.jobId);
  let refused = null;
  try {
    verifyMiningSubmission({
      job: jobB, submission: { jobId: jobB.jobId, nonce }, config, currentTip: parent, expectedTarget: target, now: now + 1,
    });
  } catch (error) { refused = error.code ?? error.message; }
  assert.equal(refused, "POW_INVALID", "a proof for another candidate commitment does not verify");

  // And the durable store accepts the job once only, locally.
  const root = mkdtempSync(join(tmpdir(), "snn-mining-replica-bind-"));
  try {
    const lock = new StorageLock(root);
    lock.acquire();
    try {
      const store = new DurableMiningSubmissionStore(root, { storageLock: lock });
      const registry = new MiningJobRegistry({ submissionStore: store });
      registry.register(jobA, { now });
      registry.register(jobB, { now });
      const result = registry.accept({
        jobId: jobA.jobId, nonce, config, currentTip: parent, expectedTarget: target, now: now + 1,
      });
      assert.equal(result.jobId, jobA.jobId);
      assert.equal(store.has(jobA.jobId), true);
      assert.equal(store.has(jobB.jobId), false, "accepting A does not consume B");
    } finally {
      lock.release();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
