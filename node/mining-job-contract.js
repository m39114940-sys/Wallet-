// Reference contract for externally produced PoW solutions.
// This module validates immutable job commitments; it does not expose a network listener,
// persist job state, or grant a miner validator/proposer authority.
import { sha256Hex, canonicalJson } from "../chain/crypto.js";
import { validateWork, PowError } from "../chain/pow.js";

const DOMAIN = "snn-mining-job-v1";
const TWO_256 = 1n << 256n;
export const MAX_MINING_JOB_TTL_MS = 60_000;

export class MiningJobError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningJobError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new MiningJobError(code, message); };

function snapshotRecord(value, expectedKeys, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(code, "Mining record must be a plain data object.");
  }
  let prototype;
  let descriptors;
  try {
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    fail(code, "Mining record cannot be inspected safely.");
  }
  if (prototype !== Object.prototype && prototype !== null) {
    fail(code, "Mining record prototype is not permitted.");
  }
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== expectedKeys.length ||
      keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))) {
    fail(code, "Mining record has missing or unexpected fields.");
  }
  const out = Object.create(null);
  for (const key of expectedKeys) {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      fail(code, "Mining record fields must be enumerable data properties.");
    }
    out[key] = descriptor.value;
  }
  return out;
}

const JOB_KEYS = Object.freeze([
  "version", "chainId", "height", "parentHash", "merkleRoot",
  "timestamp", "target", "issuedAt", "expiresAt", "jobId",
]);
const SUBMISSION_KEYS = Object.freeze(["jobId", "nonce"]);
const TIP_KEYS = Object.freeze(["height", "hash", "timestamp"]);
const HASH = /^[0-9a-f]{64}$/;
const TARGET = /^(?:[1-9a-f][0-9a-f]{0,63})$/;

function validateJobFields(job) {
  if (job.version !== 1 ||
      typeof job.chainId !== "string" || job.chainId.length < 1 || job.chainId.length > 128 ||
      !Number.isSafeInteger(job.height) || job.height < 1 ||
      typeof job.parentHash !== "string" || !HASH.test(job.parentHash) ||
      typeof job.merkleRoot !== "string" || !HASH.test(job.merkleRoot) ||
      !Number.isSafeInteger(job.timestamp) || job.timestamp < 1 ||
      typeof job.target !== "string" || !TARGET.test(job.target) ||
      !Number.isSafeInteger(job.issuedAt) || job.issuedAt < 1 ||
      !Number.isSafeInteger(job.expiresAt) || job.expiresAt < 1 ||
      job.expiresAt <= job.issuedAt || job.expiresAt - job.issuedAt > MAX_MINING_JOB_TTL_MS ||
      typeof job.jobId !== "string" || !HASH.test(job.jobId)) {
    fail("MINING_JOB_INVALID", "Mining job fields are malformed.");
  }
}

export function jobDigest(fields) {
  return sha256Hex(DOMAIN + ":" + canonicalJson(fields));
}

export function miningSubmissionId(jobId, nonce) {
  if (typeof jobId !== "string" || !HASH.test(jobId) ||
      !Number.isSafeInteger(nonce) || nonce < 0) {
    fail("MINING_SUBMISSION_INVALID", "Cannot derive an ID from an invalid mining submission.");
  }
  return sha256Hex("snn-mining-submission-v1:" + jobId + ":" + String(nonce));
}

function expectedJobFields(job) {
  return {
    version: job.version,
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: job.target,
    issuedAt: job.issuedAt,
    expiresAt: job.expiresAt,
  };
}

export function deriveJobId(job) {
  const validated = validateMiningJob(job);
  return validated.jobId;
}
export const computeJobId = deriveJobId;
export const miningJobId = deriveJobId;
export const jobIdFromFields = deriveJobId;

export function validateMiningJob(rawJob) {
  const job = snapshotRecord(rawJob, JOB_KEYS, "MINING_JOB_INVALID");
  validateJobFields(job);
  if (job.jobId !== jobDigest(expectedJobFields(job))) {
    fail("MINING_JOB_ID_INVALID", "Mining job commitment does not match its fields.");
  }
  return Object.freeze({ ...job });
}

export function createMiningJob({ config, parent, block, expectedTarget, expiresAt, now = Date.now() }) {
  if (config === null || typeof config !== "object" ||
      typeof config.chainId !== "string" || config.chainId.length < 1 || config.chainId.length > 128) {
    fail("MINING_JOB_CONFIG_INVALID", "Mining chain configuration is invalid.");
  }
  if (parent === null || typeof parent !== "object" ||
      !Number.isSafeInteger(parent.height) || parent.height < 0 || parent.height >= Number.MAX_SAFE_INTEGER ||
      typeof parent.hash !== "string" || !HASH.test(parent.hash) ||
      !Number.isSafeInteger(parent.timestamp) || parent.timestamp < 1) {
    fail("MINING_JOB_PARENT_INVALID", "Mining parent is invalid.");
  }
  if (block === null || typeof block !== "object" ||
      !Number.isSafeInteger(block.height) || block.height !== parent.height + 1 || block.prevHash !== parent.hash ||
      typeof block.merkleRoot !== "string" || !HASH.test(block.merkleRoot) ||
      !Number.isSafeInteger(block.timestamp) || block.timestamp <= parent.timestamp) {
    fail("MINING_JOB_BLOCK_INVALID", "Candidate block does not extend the supplied parent.");
  }
  if (typeof expectedTarget !== "bigint" || expectedTarget < 1n || expectedTarget >= TWO_256) {
    fail("MINING_JOB_TARGET_INVALID", "Expected target is outside the 256-bit range.");
  }
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now || expiresAt - now > MAX_MINING_JOB_TTL_MS) {
    fail("MINING_JOB_EXPIRY_INVALID", "Mining job expiry is invalid or exceeds the maximum TTL.");
  }

  const fields = {
    version: 1,
    chainId: config.chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target: expectedTarget.toString(16),
    issuedAt: now,
    expiresAt,
  };
  return Object.freeze({ ...fields, jobId: jobDigest(fields) });
}

export function verifyMiningSubmission({
  job: rawJob,
  submission: rawSubmission,
  config,
  currentTip: rawTip,
  expectedTarget,
  now = Date.now(),
}) {
  const job = snapshotRecord(rawJob, JOB_KEYS, "MINING_JOB_INVALID");
  const submission = snapshotRecord(rawSubmission, SUBMISSION_KEYS, "MINING_SUBMISSION_INVALID");
  const tip = snapshotRecord(rawTip, TIP_KEYS, "MINING_TIP_INVALID");
  validateJobFields(job);

  if (typeof config?.chainId !== "string" || config.chainId !== job.chainId) {
    fail("MINING_JOB_WRONG_CHAIN", "Mining job belongs to another chain.");
  }
  if (!Number.isSafeInteger(now) || now < 0) {
    fail("MINING_JOB_CLOCK_INVALID", "Mining clock is invalid.");
  }
  if (job.expiresAt <= now) {
    fail("MINING_JOB_EXPIRED", "Mining job has expired.");
  }
  if (now < job.issuedAt) {
    fail("MINING_JOB_NOT_YET_VALID", "Mining job is not valid yet.");
  }
  if (!Number.isSafeInteger(tip.height) || tip.height < 0 ||
      typeof tip.hash !== "string" || !HASH.test(tip.hash) ||
      !Number.isSafeInteger(tip.timestamp) || tip.timestamp < 1) {
    fail("MINING_TIP_INVALID", "Current chain tip is invalid.");
  }
  if (job.height !== tip.height + 1 || job.parentHash !== tip.hash ||
      job.timestamp <= tip.timestamp) {
    fail("MINING_JOB_STALE", "Mining job no longer extends the current chain tip.");
  }
  if (job.jobId !== jobDigest(expectedJobFields(job))) {
    fail("MINING_JOB_ID_INVALID", "Mining job commitment does not match its fields.");
  }
  if (typeof expectedTarget !== "bigint" || expectedTarget < 1n || expectedTarget >= TWO_256 ||
      job.target !== expectedTarget.toString(16)) {
    fail("MINING_JOB_TARGET_MISMATCH", "Mining job target differs from the locally derived chain target.");
  }
  if (submission.jobId !== job.jobId ||
      !Number.isSafeInteger(submission.nonce) || submission.nonce < 0) {
    fail("MINING_SUBMISSION_INVALID", "Mining submission does not match the job or has an invalid nonce.");
  }

  try {
    validateWork({
      chainId: job.chainId,
      height: job.height,
      parentHash: job.parentHash,
      merkleRoot: job.merkleRoot,
      timestamp: job.timestamp,
      target: expectedTarget,
      nonce: submission.nonce,
    }, expectedTarget, config.chainId);
  } catch (error) {
    if (error instanceof PowError) fail(error.code, error.message);
    throw error;
  }

  return Object.freeze({
    submissionId: miningSubmissionId(job.jobId, submission.nonce),
    jobId: job.jobId,
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    work: Object.freeze({ nonce: submission.nonce, target: job.target }),
  });
}


// Bounded in-memory job registry. An optional durable store prevents a consumed job
// from being accepted again after this process restarts. The store is node-local; a
// multi-node deployment still needs a consensus-backed or otherwise atomic shared barrier.
export class MiningJobRegistry {
  constructor({ maxJobs = 256, submissionStore = null } = {}) {
    if (!Number.isSafeInteger(maxJobs) || maxJobs < 1 || maxJobs > 4096) {
      fail("MINING_REGISTRY_LIMIT_INVALID", "Mining registry capacity is outside the allowed bounds.");
    }
    if (submissionStore !== null &&
        (typeof submissionStore.has !== "function" || typeof submissionStore.consume !== "function")) {
      fail("MINING_REGISTRY_STORE_INVALID", "Durable submission store does not implement the required contract.");
    }
    this.maxJobs = maxJobs;
    this.submissionStore = submissionStore;
    this.jobs = new Map();
    this.consumed = new Map();
  }

  // Expose only active membership so transport brokers can release ownership when
  // pruning removes expired or stale jobs. The Map itself remains an implementation detail.
  hasActiveJob(jobId) {
    return this.jobs.has(jobId);
  }

  prune({ now = Date.now(), currentTip = null } = {}) {
    if (!Number.isSafeInteger(now) || now < 0) {
      fail("MINING_REGISTRY_CLOCK_INVALID", "Mining registry clock is invalid.");
    }
    let tip = null;
    if (currentTip !== null) {
      tip = snapshotRecord(currentTip, TIP_KEYS, "MINING_TIP_INVALID");
      if (!Number.isSafeInteger(tip.height) || tip.height < 0 ||
          typeof tip.hash !== "string" || !HASH.test(tip.hash) ||
          !Number.isSafeInteger(tip.timestamp) || tip.timestamp < 1) {
        fail("MINING_TIP_INVALID", "Current chain tip is invalid.");
      }
    }
    let removed = 0;
    for (const [jobId, job] of this.jobs) {
      const stale = tip !== null &&
        (job.height !== tip.height + 1 || job.parentHash !== tip.hash || job.timestamp <= tip.timestamp);
      if (job.expiresAt <= now || stale) {
        this.jobs.delete(jobId);
        removed += 1;
      }
    }
    for (const [jobId, expiresAt] of this.consumed) {
      if (expiresAt <= now) this.consumed.delete(jobId);
    }
    // Keep the consumed table bounded and evict by expiry, not insertion order.
    while (this.consumed.size > this.maxJobs) {
      let oldestId = null;
      let oldestExpiry = Infinity;
      for (const [jobId, expiresAt] of this.consumed) {
        if (expiresAt < oldestExpiry) { oldestExpiry = expiresAt; oldestId = jobId; }
      }
      if (oldestId === null) break;
      this.consumed.delete(oldestId);
    }
    return removed;
  }

  register(rawJob, { now = Date.now() } = {}) {
    const job = snapshotRecord(rawJob, JOB_KEYS, "MINING_JOB_INVALID");
    validateJobFields(job);
    if (!Number.isSafeInteger(now) || now < 0) {
      fail("MINING_JOB_CLOCK_INVALID", "Mining clock is invalid.");
    }
    if (job.expiresAt <= now) {
      fail("MINING_JOB_EXPIRED", "Cannot register an expired mining job.");
    }
    if (now < job.issuedAt) {
      fail("MINING_JOB_NOT_YET_VALID", "Cannot register a mining job before its issue time.");
    }
    if (job.jobId !== jobDigest(expectedJobFields(job))) {
      fail("MINING_JOB_ID_INVALID", "Mining job commitment does not match its fields.");
    }
    this.prune({ now });
    if (this.jobs.has(job.jobId) || this.consumed.has(job.jobId) || this.submissionStore?.has(job.jobId)) {
      fail("MINING_JOB_DUPLICATE", "Mining job is already registered or consumed.");
    }
    if (this.jobs.size >= this.maxJobs) {
      fail("MINING_REGISTRY_FULL", "Mining job registry is full.");
    }
    const frozen = Object.freeze({ ...job });
    this.jobs.set(job.jobId, frozen);
    return frozen;
  }

  accept({ jobId, nonce, config, currentTip, expectedTarget, now = Date.now() }) {
    if (typeof jobId !== "string" || !HASH.test(jobId)) {
      fail("MINING_SUBMISSION_INVALID", "Mining submission job ID is invalid.");
    }
    this.prune({ now, currentTip });
    if (this.consumed.has(jobId) || this.submissionStore?.has(jobId)) {
      fail("MINING_JOB_ALREADY_CONSUMED", "A valid solution has already been accepted for this job.");
    }
    const job = this.jobs.get(jobId);
    if (!job) fail("MINING_JOB_UNKNOWN", "Mining job is not active in this receiver.");
    const result = verifyMiningSubmission({
      job,
      submission: { jobId, nonce },
      config,
      currentTip,
      expectedTarget,
      now,
    });
    // Persist before acknowledging or mutating the in-memory registry. If the
    // append/fsync fails, the caller receives an error and the job remains active.
    if (this.submissionStore && !this.submissionStore.consume(jobId, result.submissionId, job.expiresAt)) {
      fail("MINING_JOB_ALREADY_CONSUMED", "A valid solution has already been accepted for this job.");
    }
    this.jobs.delete(jobId);
    this.consumed.set(jobId, job.expiresAt);
    while (this.consumed.size > this.maxJobs) {
      let oldestId = null;
      let oldestExpiry = Infinity;
      for (const [consumedId, expiresAt] of this.consumed) {
        if (expiresAt < oldestExpiry) { oldestExpiry = expiresAt; oldestId = consumedId; }
      }
      if (oldestId === null) break;
      this.consumed.delete(oldestId);
    }
    return result;
  }
}
