// Lease-aware mining coordinator for ChainNode work generators.
// It bounds issued jobs, allocates every nonce range through the durable lease
// store, validates submissions against the issued job and lease, and credits a
// node-local reward only after a proven submission is durably accepted.
// It does not change consensus rules, block validity, signing, or Mainnet economics.
import { createHash } from "node:crypto";
import { validateWork, PowError } from "../chain/pow.js";
import {
  MAX_MINING_JOB_TTL_MS,
  MiningJobError,
  validateMiningJob,
  verifyMiningSubmission,
} from "./mining-job-contract.js";

const HASH = /^[0-9a-f]{64}$/;
const MAX_NONCE_COUNT = 1_000_000;
const MAX_JOBS = 4096;
const SUBMISSION_HASH_DOMAIN = "SNN-MINING-LEASE-SUBMISSION-V1|";

export class MiningLeaseCoordinatorError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "MiningLeaseCoordinatorError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new MiningLeaseCoordinatorError(code, message); };

function hash(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function validateHash(value, code) {
  if (typeof value !== "string" || !HASH.test(value)) fail(code, "Mining lease field must be a lowercase SHA-256 hash.");
}

function validateInteger(value, min, max, code) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(code, "Mining lease integer is out of bounds.");
}

export function leaseSubmissionHash(jobId, nonce) {
  validateHash(jobId, "MINING_SUBMISSION_INVALID");
  validateInteger(nonce, 0, Number.MAX_SAFE_INTEGER, "MINING_SUBMISSION_INVALID");
  return hash(`${SUBMISSION_HASH_DOMAIN}${jobId}|${String(nonce)}`);
}

export class MiningLeaseCoordinator {
  constructor({
    leaseStore,
    proposerEpoch = 0,
    leaseNonceCount = MAX_NONCE_COUNT,
    maxJobs = 256,
    maxLeaseTtlMs = MAX_MINING_JOB_TTL_MS,
    rewardUnits = 1n,
    now = Date.now,
  } = {}) {
    if (leaseStore === null || typeof leaseStore !== "object" ||
        typeof leaseStore.allocateLease !== "function" ||
        typeof leaseStore.acceptSubmission !== "function" ||
        typeof leaseStore.getLease !== "function") {
      fail("MINING_LEASE_STORE_INVALID", "Mining lease coordinator requires a durable lease store.");
    }
    validateInteger(proposerEpoch, 0, Number.MAX_SAFE_INTEGER, "MINING_LEASE_CONFIG_INVALID");
    validateInteger(leaseNonceCount, 1, MAX_NONCE_COUNT, "MINING_LEASE_CONFIG_INVALID");
    validateInteger(maxJobs, 1, MAX_JOBS, "MINING_LEASE_CONFIG_INVALID");
    validateInteger(maxLeaseTtlMs, 1, MAX_MINING_JOB_TTL_MS, "MINING_LEASE_CONFIG_INVALID");
    if (typeof rewardUnits !== "bigint" || rewardUnits < 0n) {
      fail("MINING_LEASE_CONFIG_INVALID", "Mining reward units must be a non-negative bigint.");
    }
    if (typeof now !== "function") fail("MINING_LEASE_CONFIG_INVALID", "Mining clock must be a function.");

    this.leaseStore = leaseStore;
    this.proposerEpoch = proposerEpoch;
    this.leaseNonceCount = leaseNonceCount;
    this.maxJobs = maxJobs;
    this.maxLeaseTtlMs = maxLeaseTtlMs;
    this.rewardUnits = rewardUnits;
    this.now = now;
    this.jobs = new Map();
    this.credited = new Map();
    this.balances = new Map();
    this.#seedRewards();
  }

  #seedRewards() {
    if (typeof this.leaseStore.listSubmissions !== "function") return;
    for (const submission of this.leaseStore.listSubmissions()) {
      const credit = Object.freeze({
        jobId: submission.jobId,
        leaseId: submission.leaseId,
        minerId: submission.minerId,
        nonce: submission.nonce,
        units: this.rewardUnits,
      });
      this.credited.set(submission.leaseId, credit);
      if (this.rewardUnits > 0n) {
        this.balances.set(submission.minerId,
          (this.balances.get(submission.minerId) ?? 0n) + this.rewardUnits);
      }
    }
  }

  #clock(now) {
    const value = now ?? this.now();
    validateInteger(value, 0, Number.MAX_SAFE_INTEGER, "MINING_JOB_CLOCK_INVALID");
    return value;
  }

  prune({ now = this.now() } = {}) {
    const value = this.#clock(now);
    let removed = 0;
    for (const [jobId, job] of this.jobs) {
      if (job.expiresAt <= value) {
        this.jobs.delete(jobId);
        removed += 1;
      }
    }
    return removed;
  }

  issueJob(rawJob, { now = this.now() } = {}) {
    const value = this.#clock(now);
    let job;
    try {
      job = validateMiningJob(rawJob);
    } catch (error) {
      if (error instanceof MiningJobError) fail(error.code, error.message);
      throw error;
    }
    if (job.expiresAt <= value) fail("MINING_JOB_EXPIRED", "Cannot issue an expired mining job.");
    if (value < job.issuedAt) fail("MINING_JOB_NOT_YET_VALID", "Cannot issue a mining job before its issue time.");
    this.prune({ now: value });
    if (this.jobs.has(job.jobId)) fail("MINING_JOB_DUPLICATE", "Mining job is already tracked by this node.");
    if (this.jobs.size >= this.maxJobs) {
      fail("MINING_JOB_TABLE_FULL", "Mining job table is full of unexpired jobs.");
    }
    this.jobs.set(job.jobId, job);
    return job;
  }

  #requireJob(jobId, now) {
    const job = this.jobs.get(jobId);
    if (!job) {
      this.prune({ now });
      fail("MINING_JOB_UNKNOWN", "Mining job was not issued by this node.");
    }
    if (job.expiresAt <= now) {
      this.jobs.delete(jobId);
      fail("MINING_JOB_EXPIRED", "Mining job has expired.");
    }
    if (now < job.issuedAt) fail("MINING_JOB_NOT_YET_VALID", "Mining job is not valid yet.");
    return job;
  }

  getJob(jobId, { now = this.now() } = {}) {
    validateHash(jobId, "MINING_JOB_INVALID");
    return this.#requireJob(jobId, this.#clock(now));
  }

  allocateLease({
    jobId,
    minerId,
    requestId,
    leaseNonceCount = this.leaseNonceCount,
    now = this.now(),
  }) {
    const value = this.#clock(now);
    validateHash(jobId, "MINING_LEASE_INPUT_INVALID");
    validateHash(minerId, "MINING_LEASE_INPUT_INVALID");
    validateHash(requestId, "MINING_LEASE_INPUT_INVALID");
    validateInteger(leaseNonceCount, 1, MAX_NONCE_COUNT, "MINING_LEASE_CONFIG_INVALID");
    const job = this.#requireJob(jobId, value);
    const expiresAt = Math.min(job.expiresAt, value + this.maxLeaseTtlMs);
    if (expiresAt <= value) fail("MINING_LEASE_EXPIRY_INVALID", "Mining lease expiry is invalid.");
    return this.leaseStore.allocateLease({
      jobId,
      proposerEpoch: this.proposerEpoch,
      minerId,
      requestId,
      nonceCount: leaseNonceCount,
      expiresAt,
      now: value,
    });
  }

  #verifyProof(job, jobId, nonce, { currentTip, expectedTarget, now }) {
    if (currentTip !== undefined && currentTip !== null) {
      try {
        verifyMiningSubmission({
          job,
          submission: { jobId, nonce },
          config: { chainId: job.chainId },
          currentTip,
          expectedTarget: expectedTarget ?? BigInt("0x" + job.target),
          now,
        });
      } catch (error) {
        if (error instanceof MiningJobError) fail(error.code, error.message);
        throw error;
      }
      return;
    }
    const target = BigInt("0x" + job.target);
    if (expectedTarget !== undefined && (typeof expectedTarget !== "bigint" || expectedTarget !== target)) {
      fail("MINING_JOB_TARGET_MISMATCH", "Mining job target differs from the locally derived target.");
    }
    try {
      validateWork({
        chainId: job.chainId,
        height: job.height,
        parentHash: job.parentHash,
        merkleRoot: job.merkleRoot,
        timestamp: job.timestamp,
        target,
        nonce,
      }, target, job.chainId);
    } catch (error) {
      if (error instanceof PowError) fail(error.code, error.message);
      throw error;
    }
  }

  #credit(job, lease, nonce) {
    if (this.credited.has(lease.leaseId)) {
      return Object.freeze({ credited: false, units: 0n, balance: this.rewardBalance(lease.minerId) });
    }
    // Reward proof: issued unexpired job, accepted lease from this node's store,
    // matching miner identity, nonce inside the lease, and a valid PoW proof.
    const storedLease = this.leaseStore.getLease(lease.leaseId);
    if (!storedLease || storedLease.status !== "accepted" ||
        storedLease.jobId !== job.jobId || storedLease.minerId !== lease.minerId ||
        storedLease.proposerEpoch !== this.proposerEpoch ||
        nonce < storedLease.nonceStart || nonce >= storedLease.nonceStart + storedLease.nonceCount) {
      fail("MINING_REWARD_PROOF_INVALID", "Reward proof does not match an accepted lease.");
    }
    const credit = Object.freeze({
      jobId: job.jobId,
      leaseId: lease.leaseId,
      minerId: lease.minerId,
      nonce,
      units: this.rewardUnits,
    });
    this.credited.set(lease.leaseId, credit);
    if (this.rewardUnits > 0n) {
      this.balances.set(lease.minerId,
        (this.balances.get(lease.minerId) ?? 0n) + this.rewardUnits);
    }
    return Object.freeze({ credited: true, units: this.rewardUnits, balance: this.rewardBalance(lease.minerId) });
  }

  acceptSolution({
    jobId,
    leaseId,
    minerId,
    nonce,
    currentTip,
    expectedTarget,
    now = this.now(),
  }) {
    const value = this.#clock(now);
    validateHash(jobId, "MINING_SUBMISSION_INVALID");
    validateHash(leaseId, "MINING_SUBMISSION_INVALID");
    validateHash(minerId, "MINING_SUBMISSION_INVALID");
    validateInteger(nonce, 0, Number.MAX_SAFE_INTEGER, "MINING_SUBMISSION_INVALID");
    let lease;
    try {
      lease = this.leaseStore.getLease(leaseId);
    } catch (error) {
      throw error;
    }
    if (!lease || lease.jobId !== jobId || lease.minerId !== minerId ||
        lease.proposerEpoch !== this.proposerEpoch) {
      fail("MINING_LEASE_UNKNOWN", "Mining lease was not issued by this node to this miner.");
    }
    const hashValue = leaseSubmissionHash(jobId, nonce);
    const terminal = Object.freeze({ accepted: true, finalized: false, jobId });

    if (lease.status === "accepted") {
      // Exact replay returns the stored terminal response and never credits again.
      const response = this.leaseStore.acceptSubmission({
        jobId,
        proposerEpoch: this.proposerEpoch,
        leaseId,
        minerId,
        nonce,
        hash: hashValue,
        response: terminal,
        now: value,
      });
      return Object.freeze({
        accepted: true,
        response,
        lease,
        rewardCredited: false,
        rewardUnits: 0n,
        rewardBalance: this.rewardBalance(minerId),
      });
    }

    const job = this.#requireJob(jobId, value);
    if (value >= lease.expiresAt) fail("MINING_LEASE_EXPIRED", "Mining lease has expired.");
    if (nonce < lease.nonceStart || nonce >= lease.nonceStart + lease.nonceCount) {
      fail("MINING_SUBMISSION_NONCE_OUT_OF_RANGE", "Mining nonce is outside the assigned lease range.");
    }
    this.#verifyProof(job, jobId, nonce, { currentTip, expectedTarget, now: value });

    let response;
    try {
      response = this.leaseStore.acceptSubmission({
        jobId,
        proposerEpoch: this.proposerEpoch,
        leaseId,
        minerId,
        nonce,
        hash: hashValue,
        response: terminal,
        now: value,
      });
    } catch (error) {
      throw error;
    }
    // Credit only after the durable lease/submission record is committed.
    const credit = this.#credit(job, lease, nonce);
    return Object.freeze({
      accepted: true,
      response,
      lease: this.leaseStore.getLease(leaseId),
      rewardCredited: credit.credited,
      rewardUnits: credit.units,
      rewardBalance: credit.balance,
    });
  }

  rewardBalance(minerId) {
    validateHash(minerId, "MINING_REWARD_INPUT_INVALID");
    return this.balances.get(minerId) ?? 0n;
  }

  rewardCredits() {
    return Object.freeze([...this.credited.values()]);
  }

  stats() {
    return Object.freeze({
      trackedJobs: this.jobs.size,
      maxJobs: this.maxJobs,
      creditedSubmissions: this.credited.size,
      rewardUnits: this.rewardUnits.toString(),
    });
  }
}
