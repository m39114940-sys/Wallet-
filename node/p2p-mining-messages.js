// P2P mining protocol messages. Strict, versioned schemas for WORK_ANNOUNCE,
// WORK_REQUEST, WORK_RESPONSE, WORK_SOLUTION, WORK_STATUS, WORK_REJECT.
// Bound to chain ID, Genesis hash, sender node identity, message ID, expiry,
// sequence, and bounded hop count. Fail-closed. No network activation.

import { hashWithContext, HASH_CONTEXTS } from "../chain/pqc/hash-engine.js";

export const MINING_PROTOCOL_VERSION = 1;
export const MAX_HOP_COUNT = 4;
export const MAX_MESSAGE_BYTES = 64 * 1024;
export const WORK_MESSAGE_TYPES = Object.freeze([
  "WORK_ANNOUNCE", "WORK_REQUEST", "WORK_RESPONSE",
  "WORK_SOLUTION", "WORK_STATUS", "WORK_REJECT",
]);

const HASH = /^[0-9a-f]{64}$/;
const NODE_ID = /^[A-Za-z0-9:._-]{1,128}$/;

export class MiningProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningProtocolError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new MiningProtocolError(code, message); };

const BASE_KEYS = Object.freeze([
  "type", "version", "chainId", "genesisHash", "senderNodeId",
  "messageId", "sequence", "expiresAt", "hopCount",
]);

function snapshot(value, expectedKeys, code) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(code, "Mining message must be a plain object.");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail(code, "Mining message prototype is not permitted.");
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expectedKeys.length || keys.some((k) => typeof k !== "string" || !expectedKeys.includes(k))) {
    fail(code, "Mining message has missing or unexpected fields.");
  }
  const out = Object.create(null);
  for (const k of expectedKeys) {
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (!d || !d.enumerable || !("value" in d)) fail(code, "Mining message fields must be enumerable data properties.");
    out[k] = d.value;
  }
  return out;
}

function validateBase(m, now) {
  if (typeof m.type !== "string" || !WORK_MESSAGE_TYPES.includes(m.type)) fail("MINING_MSG_TYPE_INVALID", "Unknown work message type.");
  if (m.version !== MINING_PROTOCOL_VERSION) fail("MINING_MSG_VERSION_INVALID", "Unsupported protocol version.");
  if (typeof m.chainId !== "string" || m.chainId.length < 1 || m.chainId.length > 128) fail("MINING_MSG_CHAIN_INVALID", "Invalid chain ID.");
  if (typeof m.genesisHash !== "string" || !HASH.test(m.genesisHash)) fail("MINING_MSG_GENESIS_INVALID", "Invalid genesis hash.");
  if (typeof m.senderNodeId !== "string" || !NODE_ID.test(m.senderNodeId)) fail("MINING_MSG_SENDER_INVALID", "Invalid sender node ID.");
  if (typeof m.messageId !== "string" || !HASH.test(m.messageId)) fail("MINING_MSG_ID_INVALID", "Invalid message ID.");
  if (!Number.isSafeInteger(m.sequence) || m.sequence < 0) fail("MINING_MSG_SEQUENCE_INVALID", "Invalid sequence.");
  if (!Number.isSafeInteger(m.expiresAt) || m.expiresAt < 1) fail("MINING_MSG_EXPIRY_INVALID", "Invalid expiry.");
  if (!Number.isSafeInteger(now) || now < 0 || m.expiresAt <= now) fail("MINING_MSG_EXPIRED", "Work message has expired.");
  if (!Number.isSafeInteger(m.hopCount) || m.hopCount < 0 || m.hopCount > MAX_HOP_COUNT) fail("MINING_MSG_HOP_INVALID", "Hop count out of bounds.");
}

const EXTRA_KEYS = Object.freeze({
  WORK_ANNOUNCE: ["jobId", "height", "parentHash", "merkleRoot", "timestamp", "target", "issuedAtJob", "expiresAtJob"],
  WORK_REQUEST: ["jobId", "preferredHeight"],
  WORK_RESPONSE: ["jobId", "nonceStart", "nonceCount", "leaseId"],
  WORK_SOLUTION: ["jobId", "nonce", "submissionId"],
  WORK_STATUS: ["jobId", "status"],
  WORK_REJECT: ["jobId", "reason"],
});

export function messageKeys(type) {
  const extra = EXTRA_KEYS[type];
  if (!extra) fail("MINING_MSG_TYPE_INVALID", "Unknown type.");
  return Object.freeze([...BASE_KEYS, ...extra]);
}

export function validateWorkMessage(raw, { now = Date.now(), chainId, genesisHash } = {}) {
  if (!raw || typeof raw !== "object") fail("MINING_MSG_INVALID", "Message must be an object.");
  const type = raw.type;
  if (typeof type !== "string" || !WORK_MESSAGE_TYPES.includes(type)) fail("MINING_MSG_TYPE_INVALID", "Unknown type.");
  const keys = messageKeys(type);
  const m = snapshot(raw, keys, "MINING_MSG_INVALID");
  validateBase(m, now);
  if (chainId !== undefined && m.chainId !== chainId) fail("MINING_MSG_WRONG_CHAIN", "Chain ID mismatch.");
  if (genesisHash !== undefined && m.genesisHash !== genesisHash) fail("MINING_MSG_WRONG_GENESIS", "Genesis hash mismatch.");
  const HASH2 = HASH;
  if (type === "WORK_ANNOUNCE") {
    if (typeof m.jobId !== "string" || !HASH2.test(m.jobId)) fail("MINING_MSG_JOB_INVALID", "Invalid job ID.");
    if (!Number.isSafeInteger(m.height) || m.height < 1) fail("MINING_MSG_HEIGHT_INVALID", "Invalid height.");
    if (typeof m.parentHash !== "string" || !HASH2.test(m.parentHash)) fail("MINING_MSG_PARENT_INVALID", "Invalid parent hash.");
    if (typeof m.merkleRoot !== "string" || !HASH2.test(m.merkleRoot)) fail("MINING_MSG_MERKLE_INVALID", "Invalid merkle root.");
    if (!Number.isSafeInteger(m.timestamp) || m.timestamp < 1) fail("MINING_MSG_TIMESTAMP_INVALID", "Invalid job timestamp.");
    if (typeof m.target !== "string" || !/^[1-9a-f][0-9a-f]{0,63}$/.test(m.target)) fail("MINING_MSG_TARGET_INVALID", "Invalid target.");
    if (!Number.isSafeInteger(m.issuedAtJob) || m.issuedAtJob < 1) fail("MINING_MSG_EXPIRY_INVALID", "Invalid job issue time.");
    if (!Number.isSafeInteger(m.expiresAtJob) || m.expiresAtJob < 1 ||
        m.expiresAtJob <= m.issuedAtJob || m.expiresAtJob - m.issuedAtJob > 60_000) {
      fail("MINING_MSG_EXPIRY_INVALID", "Invalid job expiry.");
    }
    if (now !== undefined && m.expiresAtJob <= now) fail("MINING_MSG_EXPIRED", "Work job has expired.");
  } else if (type === "WORK_REQUEST") {
    if (typeof m.jobId !== "string" || !HASH2.test(m.jobId)) fail("MINING_MSG_JOB_INVALID", "Invalid job ID.");
    if (!Number.isSafeInteger(m.preferredHeight) || m.preferredHeight < 0) fail("MINING_MSG_HEIGHT_INVALID", "Invalid preferred height.");
  } else if (type === "WORK_RESPONSE") {
    if (typeof m.jobId !== "string" || !HASH2.test(m.jobId)) fail("MINING_MSG_JOB_INVALID", "Invalid job ID.");
    if (!Number.isSafeInteger(m.nonceStart) || m.nonceStart < 0) fail("MINING_MSG_NONCE_INVALID", "Invalid nonce start.");
    if (!Number.isSafeInteger(m.nonceCount) || m.nonceCount < 1) fail("MINING_MSG_NONCE_INVALID", "Invalid nonce count.");
    if (typeof m.leaseId !== "string" || !HASH2.test(m.leaseId)) fail("MINING_MSG_LEASE_INVALID", "Invalid lease ID.");
  } else if (type === "WORK_SOLUTION") {
    if (typeof m.jobId !== "string" || !HASH2.test(m.jobId)) fail("MINING_MSG_JOB_INVALID", "Invalid job ID.");
    if (!Number.isSafeInteger(m.nonce) || m.nonce < 0) fail("MINING_MSG_NONCE_INVALID", "Invalid nonce.");
    if (typeof m.submissionId !== "string" || !HASH2.test(m.submissionId)) fail("MINING_MSG_SUBMISSION_INVALID", "Invalid submission ID.");
  } else if (type === "WORK_STATUS") {
    if (typeof m.jobId !== "string" || !HASH2.test(m.jobId)) fail("MINING_MSG_JOB_INVALID", "Invalid job ID.");
    if (typeof m.status !== "string" || m.status.length === 0 || m.status.length > 32) fail("MINING_MSG_STATUS_INVALID", "Invalid status.");
  } else if (type === "WORK_REJECT") {
    if (typeof m.jobId !== "string" || !HASH2.test(m.jobId)) fail("MINING_MSG_JOB_INVALID", "Invalid job ID.");
    if (typeof m.reason !== "string" || m.reason.length === 0 || m.reason.length > 128) fail("MINING_MSG_REASON_INVALID", "Invalid reason.");
  }
  return Object.freeze({ ...m });
}

export function createWorkMessage(type, fields, { chainId, genesisHash, senderNodeId, sequence = 0, hopCount = 0, ttlMs = 30_000, now = Date.now() }) {
  if (!WORK_MESSAGE_TYPES.includes(type)) fail("MINING_MSG_TYPE_INVALID", "Unknown type.");
  if (typeof chainId !== "string" || chainId.length < 1) fail("MINING_MSG_CHAIN_INVALID", "Invalid chain ID.");
  if (typeof genesisHash !== "string" || !HASH.test(genesisHash)) fail("MINING_MSG_GENESIS_INVALID", "Invalid genesis hash.");
  if (typeof senderNodeId !== "string" || !NODE_ID.test(senderNodeId)) fail("MINING_MSG_SENDER_INVALID", "Invalid sender.");
  const messageId = hashWithContext(HASH_CONTEXTS.NETWORK_MESSAGE, { type, version: MINING_PROTOCOL_VERSION, chainId, genesisHash, senderNodeId, sequence, now });
  const expiresAt = now + ttlMs;
  const base = {
    type, version: MINING_PROTOCOL_VERSION, chainId, genesisHash, senderNodeId,
    messageId, sequence, expiresAt, hopCount,
  };
  const extra = {};
  const keys = EXTRA_KEYS[type];
  for (const k of keys) {
    if (fields && fields[k] !== undefined) extra[k] = fields[k];
    else fail("MINING_MSG_MISSING_FIELD", `Missing field ${k}.`);
  }
  const msg = { ...base, ...extra };
  validateWorkMessage(msg, { now, chainId, genesisHash });
  return Object.freeze(msg);
}

export function verifyMinerIdentity(senderNodeId, expectedMinerId) {
  if (typeof senderNodeId !== "string" || !NODE_ID.test(senderNodeId)) fail("MINING_MSG_SENDER_INVALID", "Invalid sender node ID.");
  if (expectedMinerId !== undefined && expectedMinerId !== null && String(expectedMinerId) !== senderNodeId) {
    fail("MINING_MSG_MINER_MISMATCH", "Miner identity does not match the work message sender.");
  }
  return true;
}

export function isExpired(msg, now = Date.now()) {
  return !msg || typeof msg.expiresAt !== "number" || msg.expiresAt <= now;
}

export function incrementHop(msg) {
  if (!msg || typeof msg !== "object") fail("MINING_MSG_INVALID", "Message invalid.");
  if (msg.hopCount >= MAX_HOP_COUNT) fail("MINING_MSG_HOP_EXCEEDED", "Hop count exceeded.");
  return Object.freeze({ ...msg, hopCount: msg.hopCount + 1, messageId: msg.messageId });
}