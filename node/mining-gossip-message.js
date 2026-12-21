// Strict, versioned message contract for authenticated P2P mining gossip.
// This module validates envelopes only; transport authentication and ordinary block
// validation remain the responsibility of the node. It grants no consensus authority.
import { randomBytes } from "node:crypto";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";

export const MINING_GOSSIP_LIMITS = Object.freeze({
  maxMessageBytes: 16 * 1024,
  maxTtlMs: 60_000,
  maxClockSkewMs: 5_000,
  maxHopCount: 8,
  maxSupportedVersions: 4,
  maxReplayEntries: 8_192,
});

const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const TARGET = /^(?:[1-9a-f][0-9a-f]{0,63})$/;
const isHash = (value) => typeof value === "string" && HASH.test(value);
const isId = (value) => typeof value === "string" && ID.test(value);
const isTarget = (value) => typeof value === "string" && TARGET.test(value);
const TYPES = new Set([
  "WORK_ANNOUNCE", "WORK_REQUEST", "WORK_RESPONSE",
  "WORK_SOLUTION", "WORK_STATUS", "WORK_REJECT",
]);
const STATUSES = new Set(["ACTIVE", "STALE", "EXPIRED", "ACCEPTED", "REJECTED"]);
const REJECTION_CODES = new Set([
  "BUSY", "INVALID_REQUEST", "JOB_EXPIRED", "RATE_LIMITED",
  "STALE_TIP", "UNSUPPORTED_VERSION",
]);
const ENVELOPE_KEYS = Object.freeze([
  "version", "type", "chainId", "genesisHash", "senderNodeId",
  "messageId", "sequence", "issuedAt", "expiresAt", "hopCount", "payload",
]);
const JOB_KEYS = Object.freeze([
  "version", "chainId", "height", "parentHash", "merkleRoot",
  "timestamp", "target", "expiresAt", "jobId",
]);
const HASH_DOMAIN = "snn-mining-job-v1";

export class MiningGossipMessageError extends Error {
  constructor(code) {
    super(code);
    this.name = "MiningGossipMessageError";
    this.code = code;
  }
}

function fail(code) {
  throw new MiningGossipMessageError(code);
}

// Copy only plain enumerable data properties. Accessors, symbols, exotic prototypes,
// and unexpected keys are rejected before any payload value is trusted.
function snapshotObject(value, expectedKeys, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code);
  let prototype;
  let descriptors;
  try {
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    fail(code);
  }
  if (prototype !== Object.prototype && prototype !== null) fail(code);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== expectedKeys.length ||
      keys.some((key) => typeof key !== "string" || !expectedKeys.includes(key))) fail(code);
  const copy = Object.create(null);
  for (const key of expectedKeys) {
    const descriptor = descriptors[key];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail(code);
    copy[key] = descriptor.value;
  }
  return copy;
}

function snapshotArray(value, code, maxLength) {
  let descriptors;
  let length;
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(code);
    descriptors = Object.getOwnPropertyDescriptors(value);
    const lengthDescriptor = descriptors.length;
    if (!lengthDescriptor || !Object.hasOwn(lengthDescriptor, "value")) fail(code);
    length = lengthDescriptor.value;
    if (!Number.isSafeInteger(length) || length < 1 || length > maxLength) fail(code);
  } catch {
    fail(code);
  }
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== length + 1 || keys.some((key) =>
    key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key) ||
      Number(key) >= length))) fail(code);
  const result = [];
  for (let i = 0; i < length; i += 1) {
    const descriptor = descriptors[String(i)];
    if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) fail(code);
    result.push(descriptor.value);
  }
  return result;
}

function validateJob(rawJob, chainId, messageIssuedAt, messageExpiresAt, now) {
  const job = snapshotObject(rawJob, JOB_KEYS, "MINING_GOSSIP_JOB_INVALID");
  if (job.version !== 1 || job.chainId !== chainId ||
      !Number.isSafeInteger(job.height) || job.height < 1 ||
      !isHash(job.parentHash) || !isHash(job.merkleRoot) ||
      !Number.isSafeInteger(job.timestamp) || job.timestamp < 1 ||
      !isTarget(job.target) ||
      !Number.isSafeInteger(job.expiresAt) || job.expiresAt <= now ||
      job.expiresAt - messageIssuedAt > MINING_GOSSIP_LIMITS.maxTtlMs ||
      messageExpiresAt > job.expiresAt || !isHash(job.jobId)) {
    fail("MINING_GOSSIP_JOB_INVALID");
  }
  const fields = {
    version: job.version,
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: job.target,
    expiresAt: job.expiresAt,
  };
  const expectedId = sha256Hex(HASH_DOMAIN + ":" + canonicalJson(fields));
  if (job.jobId !== expectedId) fail("MINING_GOSSIP_JOB_COMMITMENT_INVALID");
  return Object.freeze({ ...job });
}

function validatePayload(type, rawPayload, chainId, messageIssuedAt, messageExpiresAt, now) {
  if (type === "WORK_ANNOUNCE" || type === "WORK_RESPONSE") {
    const payload = snapshotObject(rawPayload, ["job"], "MINING_GOSSIP_PAYLOAD_INVALID");
    return Object.freeze({ job: validateJob(payload.job, chainId, messageIssuedAt, messageExpiresAt, now) });
  }
  if (type === "WORK_REQUEST") {
    const payload = snapshotObject(rawPayload, ["requestId", "knownTip", "supportedVersions"], "MINING_GOSSIP_PAYLOAD_INVALID");
    const tip = snapshotObject(payload.knownTip, ["height", "hash"], "MINING_GOSSIP_TIP_INVALID");
    const versions = snapshotArray(payload.supportedVersions, "MINING_GOSSIP_PAYLOAD_INVALID",
      MINING_GOSSIP_LIMITS.maxSupportedVersions);
    if (!isHash(payload.requestId) ||
        !Number.isSafeInteger(tip.height) || tip.height < 0 || !isHash(tip.hash) ||
        versions.some((v) => !Number.isSafeInteger(v) || v < 1) ||
        new Set(versions).size !== versions.length || !versions.includes(1)) {
      fail("MINING_GOSSIP_PAYLOAD_INVALID");
    }
    return Object.freeze({
      requestId: payload.requestId,
      knownTip: Object.freeze({ height: tip.height, hash: tip.hash }),
      supportedVersions: Object.freeze(versions),
    });
  }
  if (type === "WORK_SOLUTION") {
    const payload = snapshotObject(rawPayload, ["jobId", "nonce"], "MINING_GOSSIP_PAYLOAD_INVALID");
    if (!isHash(payload.jobId) || !Number.isSafeInteger(payload.nonce) || payload.nonce < 0) {
      fail("MINING_GOSSIP_PAYLOAD_INVALID");
    }
    return Object.freeze({ jobId: payload.jobId, nonce: payload.nonce });
  }
  if (type === "WORK_STATUS") {
    const payload = snapshotObject(rawPayload, ["jobId", "status"], "MINING_GOSSIP_PAYLOAD_INVALID");
    if (!isHash(payload.jobId) || !STATUSES.has(payload.status)) fail("MINING_GOSSIP_PAYLOAD_INVALID");
    return Object.freeze({ jobId: payload.jobId, status: payload.status });
  }
  if (type === "WORK_REJECT") {
    const payload = snapshotObject(rawPayload, ["requestId", "code"], "MINING_GOSSIP_PAYLOAD_INVALID");
    if (!isHash(payload.requestId) || !REJECTION_CODES.has(payload.code)) {
      fail("MINING_GOSSIP_PAYLOAD_INVALID");
    }
    return Object.freeze({ requestId: payload.requestId, code: payload.code });
  }
  fail("MINING_GOSSIP_TYPE_UNSUPPORTED");
}

export function createMiningGossipMessage({
  type, chainId, genesisHash, senderNodeId, sequence, payload,
  hopCount = 0, now = Date.now(), ttlMs = MINING_GOSSIP_LIMITS.maxTtlMs,
} = {}) {
  if (!TYPES.has(type) || !isId(chainId) ||
      !isHash(genesisHash) || !isHash(senderNodeId) ||
      !Number.isSafeInteger(sequence) || sequence < 1 ||
      !Number.isSafeInteger(hopCount) || hopCount < 0 || hopCount > MINING_GOSSIP_LIMITS.maxHopCount ||
      !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MINING_GOSSIP_LIMITS.maxTtlMs) {
    fail("MINING_GOSSIP_ENVELOPE_INVALID");
  }
  const message = Object.freeze({
    version: 1,
    type,
    chainId,
    genesisHash,
    senderNodeId,
    messageId: randomBytes(32).toString("hex"),
    sequence,
    issuedAt: now,
    expiresAt: now + ttlMs,
    hopCount,
    payload,
  });
  // Run the same validation used by receivers before returning a locally-created message.
  return validateMiningGossipMessage(message, {
    chainId, genesisHash, authenticatedPeerId: senderNodeId, now,
    replayGuard: { consume() { return true; } },
  });
}

export class MiningGossipReplayGuard {
  constructor({ maxEntries = MINING_GOSSIP_LIMITS.maxReplayEntries } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 ||
        maxEntries > MINING_GOSSIP_LIMITS.maxReplayEntries) fail("MINING_GOSSIP_REPLAY_LIMIT_INVALID");
    this.maxEntries = maxEntries;
    this.seen = new Map();
    this.lastNow = 0;
  }

  consume({ chainId, genesisHash, senderNodeId, messageId, expiresAt, now }) {
    if (!isId(chainId) || !isHash(genesisHash) ||
        !isHash(senderNodeId) || !isHash(messageId) ||
        !Number.isSafeInteger(expiresAt) || !Number.isSafeInteger(now) ||
        now < 0 || expiresAt <= now) {
      fail("MINING_GOSSIP_REPLAY_INPUT_INVALID");
    }
    this.lastNow = Math.max(this.lastNow, now);
    if (expiresAt <= this.lastNow) fail("MINING_GOSSIP_REPLAY_EXPIRED");
    for (const [key, expiry] of this.seen) {
      if (expiry <= this.lastNow) this.seen.delete(key);
    }
    const key = [chainId, genesisHash, senderNodeId, messageId].join("|");
    if (this.seen.has(key)) fail("MINING_GOSSIP_REPLAY");
    if (this.seen.size >= this.maxEntries) fail("MINING_GOSSIP_REPLAY_BACKPRESSURE");
    this.seen.set(key, expiresAt);
    return true;
  }
}

export function validateMiningGossipMessage(rawMessage, {
  chainId, genesisHash, authenticatedPeerId, now = Date.now(), replayGuard,
} = {}) {
  const message = snapshotObject(rawMessage, ENVELOPE_KEYS, "MINING_GOSSIP_ENVELOPE_INVALID");
  if (message.version !== 1 || !TYPES.has(message.type) ||
      !isId(chainId) || message.chainId !== chainId ||
      !isHash(genesisHash) || message.genesisHash !== genesisHash ||
      !isHash(authenticatedPeerId) || message.senderNodeId !== authenticatedPeerId ||
      !isHash(message.messageId) ||
      !Number.isSafeInteger(message.sequence) || message.sequence < 1 ||
      !Number.isSafeInteger(message.hopCount) || message.hopCount < 0 ||
      message.hopCount > MINING_GOSSIP_LIMITS.maxHopCount ||
      !Number.isSafeInteger(message.issuedAt) || message.issuedAt < 0 ||
      !Number.isSafeInteger(message.expiresAt) ||
      !Number.isSafeInteger(now) || now < 0 ||
      message.issuedAt > now + MINING_GOSSIP_LIMITS.maxClockSkewMs ||
      message.expiresAt <= now || message.expiresAt <= message.issuedAt ||
      message.expiresAt - message.issuedAt > MINING_GOSSIP_LIMITS.maxTtlMs ||
      now - message.issuedAt > MINING_GOSSIP_LIMITS.maxTtlMs) {
    fail("MINING_GOSSIP_ENVELOPE_INVALID");
  }
  if (!replayGuard || typeof replayGuard.consume !== "function") fail("MINING_GOSSIP_REPLAY_GUARD_REQUIRED");
  const payload = validatePayload(message.type, message.payload, chainId, message.issuedAt, message.expiresAt, now);
  const normalized = { ...message, payload };
  let encodedBytes;
  try {
    encodedBytes = Buffer.byteLength(JSON.stringify(normalized), "utf8");
  } catch {
    fail("MINING_GOSSIP_ENVELOPE_INVALID");
  }
  if (encodedBytes > MINING_GOSSIP_LIMITS.maxMessageBytes) fail("MINING_GOSSIP_MESSAGE_TOO_LARGE");
  replayGuard.consume({
    chainId, genesisHash, senderNodeId: message.senderNodeId,
    messageId: message.messageId, expiresAt: message.expiresAt, now,
  });
  return Object.freeze(normalized);
}
