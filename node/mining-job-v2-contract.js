// Versioned external mining-job contract for the inactive PoW v2 prototype.
// Deliberately separate from the active V1 contract and node transport.
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import { powHeaderCommitmentV2, validateWorkV2, PowV2Error } from "../chain/pow-v2.js";

const MAX_TTL_MS = 60_000;
const HASH = /^[0-9a-f]{64}$/;
const JOB_KEYS = Object.freeze(["version", "header", "expiresAt", "jobId"]);
const HEADER_KEYS = Object.freeze([
  "powVersion", "headerSchemaVersion", "chainId", "height", "parentHash",
  "timestamp", "merkleRoot", "evidenceRoot", "evmCommitment", "stateRoot", "target",
]);

export class MiningJobV2Error extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningJobV2Error";
    this.code = code;
  }
}
const fail = (code, message) => { throw new MiningJobV2Error(code, message); };

function snapshot(value, keys, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code, "Expected a plain data object.");
  let proto;
  let descriptors;
  try {
    proto = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    fail(code, "Object cannot be inspected safely.");
  }
  if (proto !== Object.prototype && proto !== null) fail(code, "Object prototype is not permitted.");
  const ownKeys = Reflect.ownKeys(descriptors);
  if (ownKeys.length !== keys.length || ownKeys.some((key) => typeof key !== "string" || !keys.includes(key))) {
    fail(code, "Object has missing or unexpected fields.");
  }
  const result = Object.create(null);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) fail(code, "Only enumerable data properties are permitted.");
    result[key] = descriptor.value;
  }
  return result;
}

function normalizeHeader(raw) {
  const h = snapshot(raw, HEADER_KEYS, "MINING_JOB_V2_HEADER_INVALID");
  try {
    // Reuse the exact PoW v2 schema validator and canonical commitment implementation.
    powHeaderCommitmentV2(h);
  } catch (error) {
    if (error instanceof PowV2Error) fail("MINING_JOB_V2_HEADER_INVALID", error.message);
    throw error;
  }
  return Object.freeze({ ...h });
}

function jobDigest(header, expiresAt) {
  return sha256Hex("snn-mining-job-v2:" + canonicalJson({
    version: 2,
    headerCommitment: powHeaderCommitmentV2(header),
    expiresAt,
  }));
}

export function createMiningJobV2({ header: rawHeader, parent, expectedTarget, now = Date.now(), expiresAt }) {
  const header = normalizeHeader(rawHeader);
  const parentTip = snapshot(parent, ["height", "hash", "timestamp"], "MINING_JOB_V2_PARENT_INVALID");
  if (!Number.isSafeInteger(parentTip.height) || parentTip.height < 0 ||
      typeof parentTip.hash !== "string" || !HASH.test(parentTip.hash) ||
      !Number.isSafeInteger(parentTip.timestamp) || parentTip.timestamp < 1) {
    fail("MINING_JOB_V2_PARENT_INVALID", "Parent tip is malformed.");
  }
  if (header.height !== parentTip.height + 1 || header.parentHash !== parentTip.hash ||
      header.timestamp <= parentTip.timestamp) {
    fail("MINING_JOB_V2_STALE", "Candidate header does not extend the supplied parent.");
  }
  if (typeof expectedTarget !== "bigint" || header.target !== expectedTarget) {
    fail("MINING_JOB_V2_TARGET_MISMATCH", "Header target must equal the locally derived target.");
  }
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= now || expiresAt - now > MAX_TTL_MS) {
    fail("MINING_JOB_V2_EXPIRY_INVALID", "Job expiry is invalid or exceeds the maximum lifetime.");
  }
  return Object.freeze({
    version: 2,
    header,
    expiresAt,
    jobId: jobDigest(header, expiresAt),
  });
}

export function verifyMiningSubmissionV2({ job: rawJob, submission, config, currentTip, expectedTarget, now = Date.now() }) {
  const job = snapshot(rawJob, JOB_KEYS, "MINING_JOB_V2_INVALID");
  if (job.version !== 2 || !Number.isSafeInteger(job.expiresAt) || job.expiresAt < 1 ||
      typeof job.jobId !== "string" || !HASH.test(job.jobId)) {
    fail("MINING_JOB_V2_INVALID", "Mining job envelope is malformed or unsupported.");
  }
  const header = normalizeHeader(job.header);
  const chainConfig = snapshot(config, ["chainId"], "MINING_JOB_V2_CONFIG_INVALID");
  if (typeof chainConfig.chainId !== "string" || chainConfig.chainId !== header.chainId) {
    fail("MINING_JOB_V2_WRONG_CHAIN", "Mining job belongs to another chain.");
  }
  if (!Number.isSafeInteger(now) || now < 0 || job.expiresAt <= now) {
    fail("MINING_JOB_V2_EXPIRED", "Mining job has expired.");
  }
  const tip = snapshot(currentTip, ["height", "hash", "timestamp"], "MINING_JOB_V2_TIP_INVALID");
  if (!Number.isSafeInteger(tip.height) || tip.height < 0 ||
      typeof tip.hash !== "string" || !HASH.test(tip.hash) ||
      !Number.isSafeInteger(tip.timestamp) || tip.timestamp < 1 ||
      header.height !== tip.height + 1 || header.parentHash !== tip.hash ||
      header.timestamp <= tip.timestamp) {
    fail("MINING_JOB_V2_STALE", "Mining job no longer extends the current chain tip.");
  }
  if (typeof expectedTarget !== "bigint" || header.target !== expectedTarget) {
    fail("MINING_JOB_V2_TARGET_MISMATCH", "Job target differs from the locally derived target.");
  }
  if (job.jobId !== jobDigest(header, job.expiresAt)) {
    fail("MINING_JOB_V2_ID_INVALID", "Mining job commitment does not match its complete header.");
  }
  const proof = snapshot(submission, ["jobId", "nonce"], "MINING_SUBMISSION_V2_INVALID");
  if (proof.jobId !== job.jobId || !Number.isSafeInteger(proof.nonce) || proof.nonce < 0) {
    fail("MINING_SUBMISSION_V2_INVALID", "Submission does not match this job or has an invalid nonce.");
  }
  try {
    const workHash = validateWorkV2(header, expectedTarget, chainConfig.chainId, proof.nonce);
    return Object.freeze({
      version: 2,
      submissionId: sha256Hex("snn-mining-submission-v2:" + job.jobId + ":" + String(proof.nonce)),
      jobId: job.jobId,
      headerCommitment: powHeaderCommitmentV2(header),
      chainId: header.chainId,
      height: header.height,
      parentHash: header.parentHash,
      nonce: proof.nonce,
      workHash: workHash.toString(16).padStart(64, "0"),
      target: expectedTarget.toString(16),
    });
  } catch (error) {
    if (error instanceof PowV2Error) fail(error.code, error.message);
    throw error;
  }
}
