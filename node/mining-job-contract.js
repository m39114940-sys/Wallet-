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
  "timestamp", "target", "expiresAt", "jobId",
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
      !Number.isSafeInteger(job.expiresAt) || job.expiresAt < 1 ||
      typeof job.jobId !== "string" || !HASH.test(job.jobId)) {
    fail("MINING_JOB_INVALID", "Mining job fields are malformed.");
  }
}

function jobDigest(fields) {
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
    expiresAt: job.expiresAt,
  };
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
  if (!Number.isSafeInteger(now) || now < 0 || job.expiresAt <= now) {
    fail("MINING_JOB_EXPIRED", "Mining job has expired.");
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
