import { test } from "node:test";
import assert from "node:assert/strict";
import { mineV2, powWorkHashV2 } from "../chain/pow-v2.js";
import {
  createMiningJobV2,
  verifyMiningSubmissionV2,
} from "../node/mining-job-v2-contract.js";

const chainId = "snn-mining-job-v2-test";
const target = 1n << 250n;
const parent = { height: 40, hash: "11".repeat(32), timestamp: 1_800_000_000 };
const now = 1_800_000_000_100;
const expiresAt = now + 30_000;
const candidate = (overrides = {}) => ({
  powVersion: 2,
  headerSchemaVersion: 2,
  chainId,
  height: parent.height + 1,
  parentHash: parent.hash,
  timestamp: parent.timestamp + 1,
  merkleRoot: "22".repeat(32),
  evidenceRoot: "33".repeat(32),
  evmCommitment: "44".repeat(32),
  stateRoot: "55".repeat(32),
  target,
  ...overrides,
});
function fixture(overrides = {}) {
  const header = candidate();
  const job = createMiningJobV2({ header, parent, expectedTarget: target, now, expiresAt });
  const solved = mineV2(header, { maxAttempts: 1_000_000 });
  return {
    job,
    submission: { jobId: job.jobId, nonce: solved.nonce },
    config: { chainId },
    currentTip: parent,
    expectedTarget: target,
    now: now + 1,
    ...overrides,
  };
}

test("v2 external mining job accepts a proof bound to the complete header", () => {
  const result = verifyMiningSubmissionV2(fixture());
  assert.equal(result.version, 2);
  assert.equal(result.chainId, chainId);
  assert.equal(result.height, parent.height + 1);
  assert.equal(result.parentHash, parent.hash);
  assert.equal(result.headerCommitment.length, 64);
  assert.equal(result.workHash.length, 64);
  assert.equal(result.submissionId.length, 64);
});

test("changing any committed field invalidates the immutable job identifier", () => {
  const data = fixture();
  const mutations = [
    { evidenceRoot: "aa".repeat(32) },
    { evmCommitment: "bb".repeat(32) },
    { stateRoot: "cc".repeat(32) },
    { merkleRoot: "dd".repeat(32) },
    { timestamp: parent.timestamp + 2 },
  ];
  for (const mutation of mutations) {
    assert.throws(() => verifyMiningSubmissionV2({
      ...data,
      job: { ...data.job, header: { ...data.job.header, ...mutation } },
    }), { code: "MINING_JOB_V2_ID_INVALID" });
  }
});

test("v2 job rejects a wrong chain, stale tip, and miner-selected target", () => {
  const data = fixture();
  assert.throws(() => verifyMiningSubmissionV2({ ...data, config: { chainId: "other" } }), { code: "MINING_JOB_V2_WRONG_CHAIN" });
  assert.throws(() => verifyMiningSubmissionV2({
    ...data,
    currentTip: { ...parent, height: parent.height + 1, hash: "66".repeat(32) },
  }), { code: "MINING_JOB_V2_STALE" });
  assert.throws(() => verifyMiningSubmissionV2({ ...data, expectedTarget: target * 2n }), { code: "MINING_JOB_V2_TARGET_MISMATCH" });
});

test("v2 job expiry and excessive lifetime are rejected", () => {
  const data = fixture();
  assert.throws(() => verifyMiningSubmissionV2({ ...data, now: expiresAt }), { code: "MINING_JOB_V2_EXPIRED" });
  assert.throws(() => createMiningJobV2({
    header: candidate(), parent, expectedTarget: target, now,
    expiresAt: now + 60_001,
  }), { code: "MINING_JOB_V2_EXPIRY_INVALID" });
});

test("malformed, accessor-backed, unknown-field and downgraded jobs fail closed", () => {
  const data = fixture();
  assert.throws(() => verifyMiningSubmissionV2({
    ...data, job: { ...data.job, version: 1 },
  }), { code: "MINING_JOB_V2_INVALID" });
  assert.throws(() => verifyMiningSubmissionV2({
    ...data, job: { ...data.job, injected: true },
  }), { code: "MINING_JOB_V2_INVALID" });
  let invoked = false;
  const hostile = { ...data.job };
  Object.defineProperty(hostile, "version", { enumerable: true, get() { invoked = true; return 2; } });
  assert.throws(() => verifyMiningSubmissionV2({ ...data, job: hostile }), { code: "MINING_JOB_V2_INVALID" });
  assert.equal(invoked, false);
});

test("invalid proof does not become an accepted mining result", () => {
  const data = fixture();
  let badNonce = 0;
  while (powWorkHashV2(data.job.header, badNonce) <= target) badNonce += 1;
  assert.throws(() => verifyMiningSubmissionV2({
    ...data, submission: { jobId: data.job.jobId, nonce: badNonce },
  }), { code: "POW_V2_INVALID" });
});

test("submission must bind the exact job and a safe nonce", () => {
  const data = fixture();
  assert.throws(() => verifyMiningSubmissionV2({
    ...data, submission: { jobId: "ff".repeat(32), nonce: data.submission.nonce },
  }), { code: "MINING_SUBMISSION_V2_INVALID" });
  assert.throws(() => verifyMiningSubmissionV2({
    ...data, submission: { jobId: data.job.jobId, nonce: Number.MAX_SAFE_INTEGER + 1 },
  }), { code: "MINING_SUBMISSION_V2_INVALID" });
});


test("parent, current tip, and chain config accessors are rejected without invocation", () => {
  const data = fixture();
  for (const key of ["height", "hash", "timestamp"]) {
    let invoked = false;
    const hostile = { ...parent };
    Object.defineProperty(hostile, key, {
      enumerable: true,
      get() { invoked = true; return parent[key]; },
    });
    assert.throws(() => createMiningJobV2({
      header: candidate(), parent: hostile, expectedTarget: target, now, expiresAt,
    }), { code: "MINING_JOB_V2_PARENT_INVALID" });
    assert.equal(invoked, false);

    const hostileTip = { ...parent };
    Object.defineProperty(hostileTip, key, {
      enumerable: true,
      get() { invoked = true; return parent[key]; },
    });
    assert.throws(() => verifyMiningSubmissionV2({ ...data, currentTip: hostileTip }), {
      code: "MINING_JOB_V2_TIP_INVALID",
    });
    assert.equal(invoked, false);
  }

  let chainInvoked = false;
  const hostileConfig = {};
  Object.defineProperty(hostileConfig, "chainId", {
    enumerable: true,
    get() { chainInvoked = true; return chainId; },
  });
  assert.throws(() => verifyMiningSubmissionV2({ ...data, config: hostileConfig }), {
    code: "MINING_JOB_V2_CONFIG_INVALID",
  });
  assert.equal(chainInvoked, false);
});


test("independent verifier replicas derive the same acceptance record from the same job", () => {
  const issued = fixture();
  // Model separate processes: each verifier receives its own data-only snapshot.
  const replicaA = structuredClone(issued);
  const replicaB = structuredClone(issued);
  const acceptedA = verifyMiningSubmissionV2(replicaA);
  const acceptedB = verifyMiningSubmissionV2(replicaB);
  assert.deepEqual(acceptedA, acceptedB);
  assert.equal(acceptedA.submissionId, acceptedB.submissionId);
  assert.equal(acceptedA.headerCommitment, acceptedB.headerCommitment);
});

test("a replica on a divergent tip rejects the same otherwise-valid mining job", () => {
  const issued = fixture();
  const divergentReplica = structuredClone(issued);
  divergentReplica.currentTip = {
    height: parent.height,
    hash: "99".repeat(32),
    timestamp: parent.timestamp,
  };
  assert.throws(() => verifyMiningSubmissionV2(divergentReplica), {
    code: "MINING_JOB_V2_STALE",
  });
});

test("expiry tampering cannot extend a signed-by-identity job lifetime", () => {
  const issued = fixture();
  const tampered = structuredClone(issued);
  tampered.job = {
    ...tampered.job,
    expiresAt: tampered.job.expiresAt + 1,
  };
  assert.throws(() => verifyMiningSubmissionV2(tampered), {
    code: "MINING_JOB_V2_ID_INVALID",
  });
});


test("verification uses the immutable chain-config snapshot rather than rereading the input", () => {
  const issued = fixture();
  const hostileConfig = new Proxy({ chainId }, {
    get(target, key, receiver) {
      if (key === "chainId") throw new Error("unexpected live config read");
      return Reflect.get(target, key, receiver);
    },
  });
  const accepted = verifyMiningSubmissionV2({
    ...issued,
    config: hostileConfig,
  });
  assert.equal(accepted.chainId, chainId);
});
