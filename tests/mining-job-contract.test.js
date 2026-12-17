import { test } from "node:test";
import assert from "node:assert/strict";
import { mine, workHash } from "../chain/pow.js";
import {
  createMiningJob,
  verifyMiningSubmission,
  miningSubmissionId,
  MiningJobRegistry,
  MAX_MINING_JOB_TTL_MS,
} from "../node/mining-job-contract.js";

const target = 1n << 250n;
const config = { chainId: "snn-mining-job-test" };
const parent = {
  height: 7,
  hash: "11".repeat(32),
  timestamp: 1_700_000_000_000,
};
const block = {
  height: 8,
  prevHash: parent.hash,
  merkleRoot: "22".repeat(32),
  timestamp: parent.timestamp + 1_000,
};
const now = 1_700_000_000_100;
const expiresAt = now + 30_000;

function fixture(overrides = {}) {
  const job = createMiningJob({
    config,
    parent,
    block,
    expectedTarget: target,
    now,
    expiresAt,
  });
  const solved = mine({
    chainId: config.chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
    nonce: 0,
  });
  return {
    job,
    submission: { jobId: job.jobId, nonce: solved.nonce },
    config,
    currentTip: parent,
    expectedTarget: target,
    now: now + 1,
    ...overrides,
  };
}

test("a valid external miner nonce is verified against the immutable job and local target", () => {
  const result = verifyMiningSubmission(fixture());
  assert.equal(result.submissionId.length, 64);
  assert.equal(result.chainId, config.chainId);
  assert.equal(result.height, block.height);
  assert.equal(result.parentHash, parent.hash);
  assert.equal(result.work.target, target.toString(16));
  assert.ok(Number.isSafeInteger(result.work.nonce));
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.work), true);
});

test("a job cannot be replayed on another chain", () => {
  assert.throws(
    () => verifyMiningSubmission(fixture({ config: { chainId: "snn-other-chain" } })),
    { code: "MINING_JOB_WRONG_CHAIN" },
  );
});

test("stale parent and height are rejected after the chain tip advances", () => {
  assert.throws(
    () => verifyMiningSubmission(fixture({
      currentTip: { ...parent, height: parent.height + 1, hash: "33".repeat(32) },
    })),
    { code: "MINING_JOB_STALE" },
  );
});

test("expired jobs are rejected", () => {
  assert.throws(
    () => verifyMiningSubmission(fixture({ now: expiresAt })),
    { code: "MINING_JOB_EXPIRED" },
  );
});

test("modified job fields cannot retain the original job commitment", () => {
  const data = fixture();
  assert.throws(
    () => verifyMiningSubmission({
      ...data,
      job: { ...data.job, merkleRoot: "44".repeat(32) },
    }),
    { code: "MINING_JOB_ID_INVALID" },
  );
});

test("miner cannot downgrade the locally derived target", () => {
  const data = fixture();
  assert.throws(
    () => verifyMiningSubmission({
      ...data,
      job: { ...data.job, target: (target * 2n).toString(16) },
    }),
    { code: "MINING_JOB_ID_INVALID" },
  );
  assert.throws(
    () => verifyMiningSubmission({ ...data, expectedTarget: target * 2n }),
    { code: "MINING_JOB_TARGET_MISMATCH" },
  );
});

test("submissions reject mismatched job IDs, malformed nonce, and extra fields", () => {
  const data = fixture();
  assert.throws(
    () => verifyMiningSubmission({ ...data, submission: { jobId: "55".repeat(32), nonce: data.submission.nonce } }),
    { code: "MINING_SUBMISSION_INVALID" },
  );
  assert.throws(
    () => verifyMiningSubmission({ ...data, submission: { ...data.submission, nonce: Number.MAX_SAFE_INTEGER + 1 } }),
    { code: "MINING_SUBMISSION_INVALID" },
  );
  assert.throws(
    () => verifyMiningSubmission({ ...data, submission: { ...data.submission, extra: true } }),
    { code: "MINING_SUBMISSION_INVALID" },
  );
});

test("getter-backed and symbol-keyed job data are rejected without evaluating getters", () => {
  const data = fixture();
  let getterCalled = false;
  const hostile = Object.defineProperty({ ...data.job }, "chainId", {
    enumerable: true,
    get() { getterCalled = true; return config.chainId; },
  });
  assert.throws(
    () => verifyMiningSubmission({ ...data, job: hostile }),
    { code: "MINING_JOB_INVALID" },
  );
  assert.equal(getterCalled, false);

  const symbolJob = { ...data.job, [Symbol("hidden")]: true };
  assert.throws(
    () => verifyMiningSubmission({ ...data, job: symbolJob }),
    { code: "MINING_JOB_INVALID" },
  );
});

test("job creation rejects excessive lifetime and a candidate that does not extend parent", () => {
  assert.throws(() => createMiningJob({
    config, parent, block, expectedTarget: target, now,
    expiresAt: now + MAX_MINING_JOB_TTL_MS + 1,
  }), { code: "MINING_JOB_EXPIRY_INVALID" });
  assert.throws(() => createMiningJob({
    config, parent, block: { ...block, prevHash: "66".repeat(32) },
    expectedTarget: target, now, expiresAt,
  }), { code: "MINING_JOB_BLOCK_INVALID" });
});

test("submission deduplication ID is deterministic and binds the nonce", () => {
  const data = fixture();
  const first = miningSubmissionId(data.job.jobId, 17);
  assert.equal(first, miningSubmissionId(data.job.jobId, 17));
  assert.notEqual(first, miningSubmissionId(data.job.jobId, 18));
  assert.throws(() => miningSubmissionId(data.job.jobId, -1), { code: "MINING_SUBMISSION_INVALID" });
});

test("job creation rejects unsafe heights and negative local clock values", () => {
  assert.throws(() => createMiningJob({
    config,
    parent: { ...parent, height: Number.MAX_SAFE_INTEGER },
    block: { ...block, height: Number.MAX_SAFE_INTEGER + 1 },
    expectedTarget: target,
    now,
    expiresAt,
  }), { code: "MINING_JOB_PARENT_INVALID" });
  assert.throws(() => createMiningJob({
    config, parent, block, expectedTarget: target,
    now: -1, expiresAt,
  }), { code: "MINING_JOB_EXPIRY_INVALID" });
});

test("bounded mining registry accepts one valid solution per active job", () => {
  const data = fixture();
  const registry = new MiningJobRegistry({ maxJobs: 2 });
  registry.register(data.job, { now });
  const accepted = registry.accept({
    jobId: data.job.jobId,
    nonce: data.submission.nonce,
    config,
    currentTip: parent,
    expectedTarget: target,
    now: now + 1,
  });
  assert.equal(accepted.jobId, data.job.jobId);
  assert.equal(registry.jobs.size, 0);
  assert.throws(() => registry.accept({
    jobId: data.job.jobId,
    nonce: data.submission.nonce,
    config,
    currentTip: parent,
    expectedTarget: target,
    now: now + 2,
  }), { code: "MINING_JOB_ALREADY_CONSUMED" });
  assert.throws(() => registry.register(data.job, { now: now + 2 }), { code: "MINING_JOB_DUPLICATE" });
});

test("bounded mining registry rejects capacity exhaustion and prunes stale jobs", () => {
  const data = fixture();
  const registry = new MiningJobRegistry({ maxJobs: 1 });
  registry.register(data.job, { now });
  const secondJob = createMiningJob({
    config,
    parent,
    block: { ...block, timestamp: block.timestamp + 1 },
    expectedTarget: target,
    now,
    expiresAt,
  });
  assert.throws(() => registry.register(secondJob, { now: now + 1 }), { code: "MINING_REGISTRY_FULL" });
  assert.equal(registry.prune({
    now: now + 2,
    currentTip: { ...parent, height: parent.height + 1, hash: "77".repeat(32) },
  }), 1);
  assert.equal(registry.jobs.size, 0);
});

test("mining registry enforces a bounded configured capacity", () => {
  assert.throws(() => new MiningJobRegistry({ maxJobs: 0 }), { code: "MINING_REGISTRY_LIMIT_INVALID" });
  assert.throws(() => new MiningJobRegistry({ maxJobs: 4097 }), { code: "MINING_REGISTRY_LIMIT_INVALID" });
});

test("invalid proof does not consume an otherwise active mining job", () => {
  const data = fixture();
  const registry = new MiningJobRegistry({ maxJobs: 2 });
  registry.register(data.job, { now });
  let badNonce = 0;
  const header = {
    chainId: config.chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
    nonce: badNonce,
  };
  while (workHash(header) <= target) {
    badNonce += 1;
    header.nonce = badNonce;
  }
  assert.throws(() => registry.accept({
    jobId: data.job.jobId,
    nonce: badNonce,
    config,
    currentTip: parent,
    expectedTarget: target,
    now: now + 1,
  }), { code: "POW_INVALID" });
  assert.equal(registry.jobs.size, 1);
  assert.equal(registry.accept({
    jobId: data.job.jobId,
    nonce: data.submission.nonce,
    config,
    currentTip: parent,
    expectedTarget: target,
    now: now + 1,
  }).jobId, data.job.jobId);
});

test("registry prunes expired and stale jobs before accepting further work", () => {
  const expired = fixture().job;
  const registry = new MiningJobRegistry({ maxJobs: 2 });
  registry.register(expired, { now });
  assert.equal(registry.prune({ now: expired.expiresAt }), 1);
  assert.equal(registry.jobs.size, 0);

  const stale = fixture().job;
  registry.register(stale, { now: now + 1 });
  assert.equal(registry.prune({
    now: now + 2,
    currentTip: { height: parent.height + 1, hash: "33".repeat(32), timestamp: parent.timestamp + 2_000 },
  }), 1);
  assert.equal(registry.jobs.size, 0);
});

test("registry capacity is enforced without evicting an active valid job", () => {
  const first = fixture().job;
  const secondBlock = { ...block, timestamp: block.timestamp + 1 };
  const second = createMiningJob({
    config, parent, block: secondBlock, expectedTarget: target,
    now, expiresAt,
  });
  const registry = new MiningJobRegistry({ maxJobs: 1 });
  registry.register(first, { now });
  assert.throws(() => registry.register(second, { now }), {
    code: "MINING_REGISTRY_FULL",
  });
  assert.equal(registry.jobs.has(first.jobId), true);
  assert.equal(registry.jobs.has(second.jobId), false);
});

