// Authenticated, bounded envelope for mining gossip messages.
// This is a transport-neutral foundation: it does not broadcast jobs, authorize proposers,
// validate a PoW job, or grant miner/validator authority.
import { canonicalJson, sha256Hex, signText, verifyText } from "../chain/crypto.js";
import { nodeIdOf } from "./identity.js";

export const MINING_GOSSIP_PROTOCOL = "snn-mining-gossip-v1";
export const MINING_GOSSIP_MAX_TTL_MS = 60_000;
export const MINING_GOSSIP_MAX_BODY_BYTES = 64 * 1024;
export const MINING_GOSSIP_SEQUENCE_WINDOW = 128;
export const MINING_GOSSIP_TYPES = Object.freeze([
  "WORK_ANNOUNCE",
  "WORK_REQUEST",
  "WORK_RESPONSE",
  "WORK_SOLUTION",
  "WORK_STATUS",
  "WORK_REJECT",
]);

const DOMAIN = "snn-mining-gossip-envelope-v1";
const HASH = /^[0-9a-f]{64}$/;
const SIGNATURE = /^[0-9a-f]{128}$/;
const verifiedMessages = new WeakSet();
const ENVELOPE_KEYS = Object.freeze([
  "version", "protocol", "chainId", "genesisHash", "type", "senderNodeId",
  "senderPublicKey", "sequence", "createdAt", "expiresAt", "body", "bodyHash",
  "messageId", "signature",
]);

export class MiningGossipError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningGossipError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new MiningGossipError(code, message); };

function snapshotJson(value, depth = 0, budget = { nodes: 0 }) {
  budget.nodes += 1;
  if (budget.nodes > 4096 || depth > 8) fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip body exceeds structural limits.");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip numbers must be safe integers.");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 2048) fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip array is too large.");
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== value.length + 1 || keys.some((key) => key !== "length" && (typeof key !== "string" || !/^(0|[1-9][0-9]*)$/.test(key)))) {
      fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip arrays must be dense and contain no extra properties.");
    }
    const out = [];
    for (let i = 0; i < value.length; i += 1) {
      const descriptor = descriptors[String(i)];
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
        fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip arrays cannot contain accessors or holes.");
      }
      out.push(snapshotJson(descriptor.value, depth + 1, budget));
    }
    return Object.freeze(out);
  }
  if (typeof value !== "object") fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip body must contain JSON values only.");
  let prototype;
  let descriptors;
  try {
    prototype = Object.getPrototypeOf(value);
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip body cannot be inspected safely.");
  }
  if (prototype !== Object.prototype && prototype !== null) {
    fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip objects must be plain data objects.");
  }
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length > 256 || keys.some((key) => typeof key !== "string")) {
    fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip object has too many or invalid keys.");
  }
  const out = Object.create(null);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip objects cannot contain accessors.");
    }
    Object.defineProperty(out, key, {
      value: snapshotJson(descriptor.value, depth + 1, budget),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

function unsignedFields(message) {
  return {
    version: message.version,
    protocol: message.protocol,
    chainId: message.chainId,
    genesisHash: message.genesisHash,
    type: message.type,
    senderNodeId: message.senderNodeId,
    senderPublicKey: message.senderPublicKey,
    sequence: message.sequence,
    createdAt: message.createdAt,
    expiresAt: message.expiresAt,
    body: message.body,
    bodyHash: message.bodyHash,
  };
}

function messageDigest(fields) {
  return sha256Hex(DOMAIN + "|" + canonicalJson(fields));
}

function signaturePayload(fields, messageId) {
  return DOMAIN + "|" + canonicalJson({ ...fields, messageId });
}

function validateContext({ chainId, genesisHash, sequence, now, ttlMs }) {
  if (typeof chainId !== "string" || chainId.length < 1 || chainId.length > 128 ||
      typeof genesisHash !== "string" || !HASH.test(genesisHash)) {
    fail("MINING_GOSSIP_CONTEXT_INVALID", "Mining gossip chain context is invalid.");
  }
  if (!Number.isSafeInteger(sequence) || sequence < 1 ||
      !Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > MINING_GOSSIP_MAX_TTL_MS ||
      !Number.isSafeInteger(now + ttlMs)) {
    fail("MINING_GOSSIP_TIME_INVALID", "Mining gossip sequence or time bounds are invalid.");
  }
}

export async function createMiningGossipMessage({
  identity, chainId, genesisHash, type, sequence, body, now = Date.now(), ttlMs = 30_000,
}) {
  validateContext({ chainId, genesisHash, sequence, now, ttlMs });
  if (!MINING_GOSSIP_TYPES.includes(type)) fail("MINING_GOSSIP_TYPE_INVALID", "Mining gossip message type is not supported.");
  if (identity === null || typeof identity !== "object" ||
      typeof identity.publicKey !== "string" || !/^[0-9a-f]{64}$/.test(identity.publicKey) ||
      typeof identity.privateKeyDer !== "string" || identity.nodeId !== nodeIdOf(identity.publicKey)) {
    fail("MINING_GOSSIP_IDENTITY_INVALID", "A matching node identity is required to sign mining gossip.");
  }
  const safeBody = snapshotJson(body);
  if (safeBody === null || Array.isArray(safeBody) || typeof safeBody !== "object") {
    fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip body must be an object.");
  }
  const bodyJson = canonicalJson(safeBody);
  if (Buffer.byteLength(bodyJson, "utf8") > MINING_GOSSIP_MAX_BODY_BYTES) {
    fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip body exceeds the byte limit.");
  }
  const fields = {
    version: 1,
    protocol: MINING_GOSSIP_PROTOCOL,
    chainId,
    genesisHash,
    type,
    senderNodeId: identity.nodeId,
    senderPublicKey: identity.publicKey,
    sequence,
    createdAt: now,
    expiresAt: now + ttlMs,
    body: safeBody,
    bodyHash: sha256Hex(bodyJson),
  };
  const messageId = messageDigest(fields);
  const signature = await signText(identity.privateKeyDer, signaturePayload(fields, messageId));
  return Object.freeze({ ...fields, messageId, signature });
}

export async function verifyMiningGossipMessage({
  message: rawMessage, expectedChainId, expectedGenesisHash, expectedSenderNodeId = null, now = Date.now(),
}) {
  if (rawMessage === null || typeof rawMessage !== "object" || Array.isArray(rawMessage)) {
    fail("MINING_GOSSIP_ENVELOPE_INVALID", "Mining gossip envelope must be an object.");
  }
  let descriptors;
  let prototype;
  try {
    prototype = Object.getPrototypeOf(rawMessage);
    descriptors = Object.getOwnPropertyDescriptors(rawMessage);
  } catch {
    fail("MINING_GOSSIP_ENVELOPE_INVALID", "Mining gossip envelope cannot be inspected safely.");
  }
  const keys = Reflect.ownKeys(descriptors);
  if ((prototype !== Object.prototype && prototype !== null) ||
      keys.length !== ENVELOPE_KEYS.length ||
      keys.some((key) => typeof key !== "string" || !ENVELOPE_KEYS.includes(key))) {
    fail("MINING_GOSSIP_ENVELOPE_INVALID", "Mining gossip envelope has missing or unexpected fields.");
  }
  const message = Object.create(null);
  for (const key of ENVELOPE_KEYS) {
    const descriptor = descriptors[key];
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
      fail("MINING_GOSSIP_ENVELOPE_INVALID", "Mining gossip envelope cannot contain accessors.");
    }
    message[key] = descriptor.value;
  }
  if (message.version !== 1 || message.protocol !== MINING_GOSSIP_PROTOCOL ||
      typeof message.chainId !== "string" || message.chainId !== expectedChainId ||
      typeof expectedGenesisHash !== "string" || !HASH.test(expectedGenesisHash) ||
      message.genesisHash !== expectedGenesisHash) {
    fail("MINING_GOSSIP_WRONG_CHAIN", "Mining gossip message belongs to another protocol, chain, or Genesis.");
  }
  if (!MINING_GOSSIP_TYPES.includes(message.type) ||
      typeof message.senderPublicKey !== "string" || !/^[0-9a-f]{64}$/.test(message.senderPublicKey) ||
      typeof message.senderNodeId !== "string" || !HASH.test(message.senderNodeId) ||
      nodeIdOf(message.senderPublicKey) !== message.senderNodeId ||
      (expectedSenderNodeId !== null && expectedSenderNodeId !== message.senderNodeId)) {
    fail("MINING_GOSSIP_IDENTITY_INVALID", "Mining gossip sender identity is invalid or unexpected.");
  }
  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(message.sequence) || message.sequence < 1 ||
      !Number.isSafeInteger(message.createdAt) || message.createdAt < 0 ||
      !Number.isSafeInteger(message.expiresAt) || message.expiresAt <= now ||
      message.createdAt > now + 30_000 ||
      message.expiresAt <= message.createdAt ||
      message.expiresAt - message.createdAt > MINING_GOSSIP_MAX_TTL_MS) {
    fail("MINING_GOSSIP_EXPIRED", "Mining gossip message is expired or outside the allowed time window.");
  }
  const body = snapshotJson(message.body);
  if (body === null || Array.isArray(body) || typeof body !== "object" ||
      Buffer.byteLength(canonicalJson(body), "utf8") > MINING_GOSSIP_MAX_BODY_BYTES) {
    fail("MINING_GOSSIP_BODY_INVALID", "Mining gossip body is malformed or too large.");
  }
  if (message.bodyHash !== sha256Hex(canonicalJson(body))) {
    fail("MINING_GOSSIP_BODY_HASH_INVALID", "Mining gossip body hash does not match.");
  }
  const fields = unsignedFields({ ...message, body });
  const expectedId = messageDigest(fields);
  if (message.messageId !== expectedId) {
    fail("MINING_GOSSIP_ID_INVALID", "Mining gossip message ID does not match its signed fields.");
  }
  if (typeof message.signature !== "string" || !SIGNATURE.test(message.signature) ||
      !(await verifyText(message.senderPublicKey, signaturePayload(fields, expectedId), message.signature))) {
    fail("MINING_GOSSIP_SIGNATURE_INVALID", "Mining gossip signature is invalid.");
  }
  const verified = Object.freeze({ ...fields, messageId: expectedId, signature: message.signature });
  verifiedMessages.add(verified);
  return verified;
}

// Process-local duplicate suppression only. Expiry bounds replay exposure, but this cache is
// not a durable anti-replay anchor and must not be used as one for validator/Witness signing.
export class MiningGossipReplayCache {
  constructor({ maxEntries = 10_000 } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100_000) {
      fail("MINING_GOSSIP_CACHE_LIMIT_INVALID", "Mining gossip replay-cache limit is invalid.");
    }
    this.maxEntries = maxEntries;
    this.seen = new Map();
    this.senders = new Map();
  }

  accept(verifiedMessage, { now = Date.now() } = {}) {
    if (verifiedMessage === null || typeof verifiedMessage !== "object" || !verifiedMessages.has(verifiedMessage) ||
        typeof verifiedMessage.messageId !== "string" || !HASH.test(verifiedMessage.messageId) ||
        !Number.isSafeInteger(verifiedMessage.expiresAt) || !Number.isSafeInteger(now) || now < 0) {
      fail("MINING_GOSSIP_CACHE_INPUT_INVALID", "Only a verified, well-formed message can enter the replay cache.");
    }
    for (const [id, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(id);
    }
    for (const [senderId, senderState] of this.senders) {
      for (const [sequence, record] of senderState.sequences) {
        if (record.expiresAt <= now) senderState.sequences.delete(sequence);
      }
      if (senderState.sequences.size === 0) this.senders.delete(senderId);
    }
    if (verifiedMessage.expiresAt <= now || this.seen.has(verifiedMessage.messageId)) return false;
    const senderId = verifiedMessage.senderNodeId;
    const sequence = verifiedMessage.sequence;
    if (typeof senderId !== "string" || !HASH.test(senderId) ||
        !Number.isSafeInteger(sequence) || sequence < 1) {
      fail("MINING_GOSSIP_CACHE_INPUT_INVALID", "Verified message sender sequence is invalid.");
    }
    let sender = this.senders.get(senderId);
    if (!sender) {
      if (this.senders.size >= this.maxEntries) {
        fail("MINING_GOSSIP_CACHE_FULL", "Mining gossip sender cache is full; backpressure is required.");
      }
      sender = { highWater: 0, sequences: new Map() };
      this.senders.set(senderId, sender);
    }
    const previous = sender.sequences.get(sequence);
    if (previous) {
      if (previous.messageId === verifiedMessage.messageId) return false;
      fail("MINING_GOSSIP_EQUIVOCATION", "A sender signed different mining gossip messages with the same sequence.");
    }
    if (sequence <= sender.highWater - MINING_GOSSIP_SEQUENCE_WINDOW) {
      fail("MINING_GOSSIP_SEQUENCE_STALE", "Mining gossip sequence is outside the accepted replay window.");
    }
    if (this.seen.size >= this.maxEntries) {
      fail("MINING_GOSSIP_CACHE_FULL", "Mining gossip replay cache is full; backpressure is required.");
    }
    sender.highWater = Math.max(sender.highWater, sequence);
    sender.sequences.set(sequence, { messageId: verifiedMessage.messageId, expiresAt: verifiedMessage.expiresAt });
    for (const oldSequence of sender.sequences.keys()) {
      if (oldSequence <= sender.highWater - MINING_GOSSIP_SEQUENCE_WINDOW) sender.sequences.delete(oldSequence);
    }
    this.seen.set(verifiedMessage.messageId, verifiedMessage.expiresAt);
    return true;
  }
}
