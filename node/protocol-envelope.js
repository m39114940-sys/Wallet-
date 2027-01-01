// B123: signed, timestamped P2P/mining envelope with strict schema validation,
// per-session sequence tracking, bounded replay state, scoped session key
// rotation/expiry, bounded per-peer queues and identity-bound quotas.
//
// Cryptography is never re-invented here:
// - signatures use the existing Ed25519 helpers (signText/verifyText),
// - encrypted payloads use the existing hybrid encryption envelope module,
// - share/consensus hybrid signatures remain on the existing hybrid signature path.

import { randomBytes } from "node:crypto";
import { canonicalJson, signText, verifyText } from "../chain/crypto.js";
import {
  seal, open, envelopeToBase64, envelopeFromBase64,
} from "./hybrid-encryption-envelope.js";
import {
  VALIDATED_PROTOCOL_CONFIG, PROTOCOL_CONFIG_BOUNDS, ProtocolConfigError,
  validateProtocolConfig, PROTOCOL_ENVELOPE_VERSION,
} from "./protocol-config.js";

export const ENVELOPE_VERSION = PROTOCOL_ENVELOPE_VERSION;
export const ENVELOPE_DOMAIN = "snn-p2p-envelope-v1";
export const ENVELOPE_KEYS = Object.freeze([
  "version", "sessionId", "peerId", "seq", "timestamp", "payload", "sig",
]);
const ID_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;
const HEX64 = /^[0-9a-f]{64}$/i;
const HEX128 = /^[0-9a-f]{128}$/i;

export class ProtocolEnvelopeError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "ProtocolEnvelopeError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new ProtocolEnvelopeError(code, message ?? code); };

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function snapshotEnvelope(value) {
  if (!isPlainObject(value)) fail("ENVELOPE_OBJECT_INVALID", "Envelope must be a plain object.");
  const keys = Reflect.ownKeys(value);
  if (keys.length !== ENVELOPE_KEYS.length || keys.some((k) => typeof k !== "string" || !ENVELOPE_KEYS.includes(k))) {
    fail("ENVELOPE_KEYS_INVALID", "Envelope has missing or unexpected fields.");
  }
  const out = {};
  for (const key of ENVELOPE_KEYS) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || !("value" in desc)) {
      fail("ENVELOPE_KEYS_INVALID", "Envelope fields must be enumerable data properties.");
    }
    out[key] = desc.value;
  }
  return out;
}

function validateBaseFields(env, config) {
  if (env.version !== ENVELOPE_VERSION) fail("ENVELOPE_VERSION_INVALID", "Unsupported envelope version.");
  if (typeof env.sessionId !== "string" || !ID_PATTERN.test(env.sessionId)) {
    fail("ENVELOPE_SESSION_INVALID", "Invalid session ID.");
  }
  if (typeof env.peerId !== "string" || !ID_PATTERN.test(env.peerId)) {
    fail("ENVELOPE_PEER_INVALID", "Invalid peer ID.");
  }
  if (!Number.isSafeInteger(env.seq) || env.seq < 0 || env.seq > config.maxSequencePerSession) {
    fail("ENVELOPE_SEQ_INVALID", "Invalid sequence number.");
  }
  if (!Number.isSafeInteger(env.timestamp) || env.timestamp < 1) {
    fail("ENVELOPE_TIMESTAMP_INVALID", "Invalid timestamp.");
  }
  if (env.payload === undefined || env.payload === null) {
    fail("ENVELOPE_PAYLOAD_INVALID", "Envelope payload is required.");
  }
  let canonical;
  try {
    canonical = canonicalJson(env.payload);
  } catch {
    fail("ENVELOPE_PAYLOAD_INVALID", "Envelope payload is not canonical JSON.");
  }
  if (Buffer.byteLength(canonical, "utf8") > config.maxEnvelopePayloadBytes) {
    fail("ENVELOPE_PAYLOAD_TOO_LARGE", "Envelope payload exceeds the configured limit.");
  }
  if (typeof env.sig !== "string" || !HEX128.test(env.sig)) {
    fail("ENVELOPE_SIG_INVALID", "Envelope signature is invalid.");
  }
  if (Buffer.byteLength(JSON.stringify(env), "utf8") > config.maxEnvelopeBytes) {
    fail("ENVELOPE_TOO_LARGE", "Envelope exceeds the configured byte limit.");
  }
  return canonical;
}

export function envelopeSigningText(envelope) {
  const env = snapshotEnvelope(envelope);
  validateBaseFields({ ...env, sig: "0".repeat(128) }, VALIDATED_PROTOCOL_CONFIG);
  const unsigned = {
    version: env.version,
    sessionId: env.sessionId,
    peerId: env.peerId,
    seq: env.seq,
    timestamp: env.timestamp,
    payload: env.payload,
  };
  return `${ENVELOPE_DOMAIN}|${canonicalJson(unsigned)}`;
}

export async function signEnvelope(fields, signer) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    fail("ENVELOPE_OBJECT_INVALID", "Envelope fields must be an object.");
  }
  const config = VALIDATED_PROTOCOL_CONFIG;
  const env = {
    version: fields.version ?? ENVELOPE_VERSION,
    sessionId: fields.sessionId,
    peerId: fields.peerId,
    seq: fields.seq,
    timestamp: fields.timestamp ?? Date.now(),
    payload: fields.payload,
    sig: "0".repeat(128),
  };
  validateBaseFields(env, config);
  const text = envelopeSigningText(env);
  let sig;
  if (typeof signer === "string") {
    if (!/^[0-9a-f]{64,8192}$/i.test(signer)) fail("ENVELOPE_SIGNER_INVALID", "Signer key is invalid.");
    sig = await signText(signer, text);
  } else if (typeof signer === "function") {
    sig = await signer(text);
  } else {
    fail("ENVELOPE_SIGNER_INVALID", "Signer must be a private key hex or a signing function.");
  }
  if (typeof sig !== "string" || !HEX128.test(sig)) {
    fail("ENVELOPE_SIG_INVALID", "Signer returned an invalid signature.");
  }
  env.sig = sig.toLowerCase();
  return Object.freeze(env);
}

// Strict validation and signature verification. Enforces:
// - exact schema and JSON-safe bounded payload,
// - replay window (5 minutes) and clock skew (60 seconds),
// - Ed25519 signature over the canonical envelope minus sig.
export async function verifyEnvelope(envelope, publicKeyHex, {
  now = Date.now(),
  config = VALIDATED_PROTOCOL_CONFIG,
  sessionId = null,
  peerId = null,
} = {}) {
  const env = snapshotEnvelope(envelope);
  const canonical = validateBaseFields(env, config);
  if (!Number.isSafeInteger(now) || now < 0) fail("ENVELOPE_CLOCK_INVALID", "Invalid clock.");
  if (env.timestamp < now - config.replayWindowMs) {
    fail("ENVELOPE_REPLAY_WINDOW", "Envelope is older than the replay window.");
  }
  if (Math.abs(now - env.timestamp) > config.timestampSkewMs) {
    fail("ENVELOPE_CLOCK_SKEW", "Envelope timestamp is outside the allowed clock skew.");
  }
  if (sessionId !== null && env.sessionId !== sessionId) {
    fail("ENVELOPE_SESSION_MISMATCH", "Envelope session does not match the expected session.");
  }
  if (peerId !== null && env.peerId !== peerId) {
    fail("ENVELOPE_PEER_MISMATCH", "Envelope peer does not match the expected peer.");
  }
  if (typeof publicKeyHex !== "string" || !HEX64.test(publicKeyHex)) {
    fail("ENVELOPE_PUBLIC_KEY_INVALID", "Verification key is invalid.");
  }
  const unsigned = {
    version: env.version,
    sessionId: env.sessionId,
    peerId: env.peerId,
    seq: env.seq,
    timestamp: env.timestamp,
    payload: env.payload,
  };
  const text = `${ENVELOPE_DOMAIN}|${canonicalJson(unsigned)}`;
  let ok = false;
  try {
    ok = (await verifyText(publicKeyHex, text, env.sig)) === true;
  } catch {
    ok = false;
  }
  if (!ok) fail("ENVELOPE_SIG_INVALID", "Envelope signature verification failed.");
  // Touch canonical so future schema changes cannot silently skip payload validation.
  if (typeof canonical !== "string" || canonical.length === 0) fail("ENVELOPE_PAYLOAD_INVALID", "Empty payload.");
  return Object.freeze({ ...env });
}

// Scoped session keys with rotation and expiry. A key record is scoped to one
// (sessionId, peerId) pair; at most maxLiveSessionKeys remain live per scope.
export class SessionKeyManager {
  constructor({
    now = Date.now,
    ttlMs = VALIDATED_PROTOCOL_CONFIG.sessionKeyTtlMs,
    maxLiveKeys = VALIDATED_PROTOCOL_CONFIG.maxLiveSessionKeys,
    maxSessions = VALIDATED_PROTOCOL_CONFIG.maxSessions,
  } = {}) {
    if (typeof now !== "function") throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "now must be a function.");
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "Invalid session key TTL.");
    if (!Number.isSafeInteger(maxLiveKeys) || maxLiveKeys < 1 || maxLiveKeys > PROTOCOL_CONFIG_BOUNDS.maxLiveSessionKeys.max) {
      throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "Invalid max live session keys.");
    }
    if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "Invalid max sessions.");
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxLiveKeys = maxLiveKeys;
    this.maxSessions = maxSessions;
    this.records = new Map(); // scope -> key records, oldest first
    this.issued = 0;
    this.expired = 0;
    this.evicted = 0;
  }

  #scope(sessionId, peerId) {
    if (typeof sessionId !== "string" || !ID_PATTERN.test(sessionId)) fail("ENVELOPE_SESSION_INVALID", "Invalid session ID.");
    if (typeof peerId !== "string" || !ID_PATTERN.test(peerId)) fail("ENVELOPE_PEER_INVALID", "Invalid peer ID.");
    return `${sessionId}|${peerId}`;
  }

  #pruneScope(scope, now) {
    const list = this.records.get(scope);
    if (!list) return [];
    const live = list.filter((r) => r.expiresAt > now);
    this.expired += list.length - live.length;
    if (live.length === 0) this.records.delete(scope);
    else this.records.set(scope, live);
    return live;
  }

  prune(now = this.now()) {
    for (const scope of [...this.records.keys()]) this.#pruneScope(scope, now);
    return this.records.size;
  }

  issueKey(fields, now = this.now()) {
    if (!fields || typeof fields !== "object") fail("ENVELOPE_OBJECT_INVALID", "Session key fields required.");
    const scope = this.#scope(fields.sessionId, fields.peerId);
    if (!Number.isSafeInteger(now) || now < 0) fail("ENVELOPE_CLOCK_INVALID", "Invalid clock.");
    let live = this.#pruneScope(scope, now);
    if (!this.records.has(scope) && this.records.size >= this.maxSessions) {
      this.prune(now);
      if (this.records.size >= this.maxSessions) {
        const oldestScope = this.records.keys().next().value;
        if (oldestScope !== undefined) this.records.delete(oldestScope);
      }
    }
    while (live.length >= this.maxLiveKeys) {
      live.shift();
      this.evicted += 1;
    }
    const record = Object.freeze({
      keyId: randomBytes(32).toString("hex"),
      sessionId: fields.sessionId,
      peerId: fields.peerId,
      issuedAt: now,
      expiresAt: now + this.ttlMs,
    });
    live = [...live, record];
    this.records.set(scope, live);
    this.issued += 1;
    return record;
  }

  rotateKey(fields, now = this.now()) { return this.issueKey(fields, now); }

  liveKeys(fields, now = this.now()) {
    const scope = this.#scope(fields.sessionId, fields.peerId);
    return this.#pruneScope(scope, now).slice();
  }

  hasLiveKey(fields, now = this.now()) {
    return this.liveKeys(fields, now).length > 0;
  }

  isLive(sessionId, peerId, keyId, now = this.now()) {
    if (typeof keyId !== "string") return false;
    return this.liveKeys({ sessionId, peerId }, now).some((r) => r.keyId === keyId);
  }

  stats() {
    return {
      scopes: this.records.size,
      keys: [...this.records.values()].reduce((n, list) => n + list.length, 0),
      issued: this.issued,
      expired: this.expired,
      evicted: this.evicted,
      ttlMs: this.ttlMs,
      maxLiveKeys: this.maxLiveKeys,
    };
  }
}

// Per-session sequence tracking + replay rejection. State is bounded by
// maxSessions. Sequence numbers must increase strictly per (sessionId, peerId);
// duplicate or old messages are rejected even inside the replay window.
export class EnvelopeReplayGuard {
  constructor({
    now = Date.now,
    config = VALIDATED_PROTOCOL_CONFIG,
    keyManager = null,
    requireLiveKey = false,
  } = {}) {
    this.now = now;
    this.config = config;
    this.keyManager = keyManager;
    this.requireLiveKey = requireLiveKey === true;
    this.sessions = new Map(); // `${sessionId}|${peerId}` -> {lastSeq, updatedAt}
    this.statsState = {
      accepted: 0, rejected: 0, rejectedReplay: 0, rejectedSequence: 0,
      rejectedExpiredSession: 0, rejectedSignature: 0,
    };
  }

  #key(sessionId, peerId) { return `${sessionId}|${peerId}`; }

  #prune(now) {
    if (this.sessions.size < this.config.maxSessions) return;
    for (const [key, state] of this.sessions) {
      if (now - state.updatedAt > this.config.replayWindowMs) this.sessions.delete(key);
      if (this.sessions.size < this.config.maxSessions) break;
    }
  }

  // Synchronous replay/sequence state check. Call after cryptographic verification,
  // or pass a verified envelope. Throws ProtocolEnvelopeError on replay/sequence errors.
  checkReplay(envelope, now = this.now()) {
    if (!envelope || typeof envelope !== "object") fail("ENVELOPE_OBJECT_INVALID", "Envelope required.");
    if (!Number.isSafeInteger(now) || now < 0) fail("ENVELOPE_CLOCK_INVALID", "Invalid clock.");
    if (envelope.timestamp < now - this.config.replayWindowMs) {
      this.statsState.rejectedReplay += 1;
      fail("ENVELOPE_REPLAY_WINDOW", "Envelope is older than the replay window.");
    }
    if (Math.abs(now - envelope.timestamp) > this.config.timestampSkewMs) {
      this.statsState.rejected += 1;
      fail("ENVELOPE_CLOCK_SKEW", "Envelope timestamp is outside the allowed clock skew.");
    }
    if (this.requireLiveKey) {
      if (!this.keyManager || !this.keyManager.hasLiveKey(envelope, now)) {
        this.statsState.rejectedExpiredSession += 1;
        fail("ENVELOPE_SESSION_KEY_EXPIRED", "Session key is missing or expired.");
      }
    }
    const key = this.#key(envelope.sessionId, envelope.peerId);
    let state = this.sessions.get(key);
    if (!state) {
      this.#prune(now);
      if (this.sessions.size >= this.config.maxSessions) {
        this.statsState.rejected += 1;
        fail("ENVELOPE_SESSION_LIMIT", "Session replay table is full.");
      }
      state = { lastSeq: -1, updatedAt: now };
    }
    if (envelope.seq <= state.lastSeq) {
      this.statsState.rejectedSequence += 1;
      fail("ENVELOPE_SEQ_REPLAY", "Envelope sequence was already seen or is stale.");
    }
    // Keep the sequence window bounded per session.
    if (envelope.seq - Math.max(state.lastSeq, 0) > this.config.maxSequencePerSession) {
      this.statsState.rejectedSequence += 1;
      fail("ENVELOPE_SEQ_GAP", "Envelope sequence gap is too large.");
    }
    state.lastSeq = envelope.seq;
    state.updatedAt = now;
    this.sessions.set(key, state);
    this.statsState.accepted += 1;
    return true;
  }

  // Full acceptance: strict schema + signature + replay/sequence + optional live key.
  async accept(envelope, {
    publicKeyHex = null,
    verifySignature = true,
    now = this.now(),
  } = {}) {
    try {
      let env = envelope;
      if (verifySignature) {
        if (typeof publicKeyHex !== "string") fail("ENVELOPE_PUBLIC_KEY_INVALID", "Verification key is required.");
        env = await verifyEnvelope(envelope, publicKeyHex, { now, config: this.config });
      }
      this.checkReplay(env, now);
      return env;
    } catch (error) {
      if (error?.code === "ENVELOPE_SIG_INVALID") this.statsState.rejectedSignature += 1;
      if (error?.code !== "ENVELOPE_REPLAY_WINDOW" && error?.code !== "ENVELOPE_CLOCK_SKEW" &&
          error?.code !== "ENVELOPE_SESSION_KEY_EXPIRED") this.statsState.rejected += 1;
      throw error;
    }
  }

  reset() { this.sessions.clear(); }

  stats() {
    return { ...this.statsState, sessions: this.sessions.size, maxSessions: this.config.maxSessions };
  }
}

// Seals/opens envelope payload bytes with the existing hybrid encryption
// envelope (the PQC guard forbids naming algorithms outside hybrid-* files).
// AAD binds the session, peer, sequence and timestamp.
export function sealEnvelopePayload(recipientKeys, plaintext, context = {}) {
  const { sessionId, peerId, seq, timestamp, chainId = "" } = context;
  const env = seal(recipientKeys, plaintext, { chainId, sessionId, peerId, seq, timestamp });
  return envelopeToBase64(env);
}

export function openEnvelopePayload(recipientSecret, payloadB64, context = {}) {
  const { sessionId, peerId, seq, timestamp, chainId = "" } = context;
  const env = envelopeFromBase64(payloadB64);
  return open(recipientSecret, env, { chainId, sessionId, peerId, seq, timestamp });
}

// Token-bucket quota keyed by verified identity and route, with independent
// per-identity and global caps. No IP address is used as the quota key.
export class IdentityQuotaError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "IdentityQuotaError";
    this.code = code;
  }
}

export class VerifiedIdentityQuota {
  constructor({ now = Date.now, config = VALIDATED_PROTOCOL_CONFIG } = {}) {
    if (typeof now !== "function") throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "now must be a function.");
    this.now = now;
    this.config = config;
    this.maxBuckets = config.p2p.maxRateBuckets;
    this.routeBuckets = new Map();
    this.identityBuckets = new Map();
    this.globalBucket = { tokens: config.p2p.globalBurst, at: now() };
    this.counters = {
      allowed: 0, rejectedRoute: 0, rejectedIdentity: 0, rejectedGlobal: 0,
      rejectedCapacity: 0, rejectedInvalid: 0,
    };
  }

  #consume(bucket, ratePerSec, burst, now) {
    if (!bucket) bucket = { tokens: burst, at: now };
    else {
      const elapsed = Math.max(0, now - bucket.at);
      bucket.tokens = Math.min(burst, bucket.tokens + (elapsed / 1000) * ratePerSec);
      bucket.at = now;
    }
    if (bucket.tokens < 1) return { ok: false, bucket };
    bucket.tokens -= 1;
    return { ok: true, bucket };
  }

  #consumeMap(map, key, ratePerSec, burst, now) {
    let bucket = map.get(key);
    if (!bucket) {
      while (map.size >= this.maxBuckets) {
        const oldest = map.entries().next().value;
        if (!oldest || now - oldest[1].at <= 60_000) return { ok: false, capacity: true };
        map.delete(oldest[0]);
      }
    } else {
      map.delete(key);
    }
    const result = this.#consume(bucket, ratePerSec, burst, now);
    map.set(key, result.bucket);
    return result;
  }

  // Returns { ok: true } or { ok: false, code }.
  check(identity, route = "default", now = this.now()) {
    if (typeof identity !== "string" || identity.length === 0 || identity.length > 256 ||
        typeof route !== "string" || route.length === 0 || route.length > 128 ||
        !Number.isSafeInteger(now) || now < 0) {
      this.counters.rejectedInvalid += 1;
      return { ok: false, code: "P2P_IDENTITY_INVALID" };
    }
    const p2p = this.config.p2p;
    const routeCfg = p2p.routes[route] ?? { ratePerSec: p2p.peerRatePerSec, burst: p2p.peerBurst };

    const routeResult = this.#consumeMap(this.routeBuckets, `${route}|${identity}`, routeCfg.ratePerSec, routeCfg.burst, now);
    if (!routeResult.ok) {
      if (routeResult.capacity) {
        this.counters.rejectedCapacity += 1;
        return { ok: false, code: "P2P_QUOTA_CAPACITY_EXCEEDED" };
      }
      this.counters.rejectedRoute += 1;
      return { ok: false, code: "P2P_IDENTITY_ROUTE_RATE_LIMITED" };
    }
    const identityResult = this.#consumeMap(this.identityBuckets, identity, p2p.peerRatePerSec, p2p.peerBurst, now);
    if (!identityResult.ok) {
      if (identityResult.capacity) {
        this.counters.rejectedCapacity += 1;
        return { ok: false, code: "P2P_QUOTA_CAPACITY_EXCEEDED" };
      }
      this.counters.rejectedIdentity += 1;
      return { ok: false, code: "P2P_IDENTITY_RATE_LIMITED" };
    }
    // Independent global cap: one identity cannot consume the whole budget.
    const globalResult = this.#consume(this.globalBucket, p2p.globalRatePerSec, p2p.globalBurst, now);
    this.globalBucket = globalResult.bucket;
    if (!globalResult.ok) {
      this.counters.rejectedGlobal += 1;
      return { ok: false, code: "P2P_GLOBAL_RATE_LIMITED" };
    }
    this.counters.allowed += 1;
    return { ok: true };
  }

  reset() {
    this.routeBuckets.clear();
    this.identityBuckets.clear();
    this.globalBucket = { tokens: this.config.p2p.globalBurst, at: this.now() };
  }

  stats() {
    return {
      ...this.counters,
      identities: this.identityBuckets.size,
      routeBuckets: this.routeBuckets.size,
      maxBuckets: this.maxBuckets,
    };
  }
}

// Bounded per-peer/per-channel queue. enqueue() NEVER blocks and NEVER grows
// past its caps: when full it returns { accepted: false, code } immediately.
export class BoundedPeerQueue {
  constructor({
    maxLength = VALIDATED_PROTOCOL_CONFIG.p2p.maxQueueLength,
    maxPerPeer = VALIDATED_PROTOCOL_CONFIG.p2p.maxQueuePerPeer,
    maxConcurrent = 1,
    name = "p2p",
  } = {}) {
    for (const [label, value] of [["maxLength", maxLength], ["maxPerPeer", maxPerPeer], ["maxConcurrent", maxConcurrent]]) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", `${label} must be a positive safe integer.`);
      }
    }
    if (maxPerPeer > maxLength) throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "maxPerPeer cannot exceed maxLength.");
    this.maxLength = maxLength;
    this.maxPerPeer = maxPerPeer;
    this.maxConcurrent = maxConcurrent;
    this.name = name;
    this.queue = [];
    this.active = 0;
    this.perPeer = new Map();
    this.rejected = 0;
    this.rejectedByPeer = new Map();
  }

  get length() { return this.queue.length; }

  enqueue(peerId, task) {
    if (typeof task !== "function") throw new ProtocolConfigError("PROTOCOL_CONFIG_INVALID", "Queue task must be a function.");
    const key = typeof peerId === "string" && peerId.length > 0 ? peerId : "unknown";
    const peerQueued = this.perPeer.get(key) ?? 0;
    if (this.active >= this.maxConcurrent) {
      if (this.queue.length >= this.maxLength) {
        this.rejected += 1;
        this.#rejectPeer(key);
        return { accepted: false, code: "P2P_QUEUE_FULL", stats: this.stats() };
      }
      if (peerQueued >= this.maxPerPeer) {
        this.rejected += 1;
        this.#rejectPeer(key);
        return { accepted: false, code: "P2P_PEER_QUEUE_FULL", stats: this.stats() };
      }
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      const promise = this.#run(task);
      return { accepted: true, promise };
    }
    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject; });
    this.queue.push({ peerId: key, task, resolve: resolveFn, reject: rejectFn });
    this.perPeer.set(key, peerQueued + 1);
    return { accepted: true, promise };
  }

  #rejectPeer(key) {
    const bounded = this.rejectedByPeer.size < 10_000;
    if (bounded || this.rejectedByPeer.has(key)) this.rejectedByPeer.set(key, (this.rejectedByPeer.get(key) ?? 0) + 1);
  }

  #run(task) {
    return Promise.resolve().then(task).finally(() => {
      this.active -= 1;
      this.#drain();
    });
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const next = this.queue.shift();
      const peerQueued = this.perPeer.get(next.peerId) ?? 0;
      if (peerQueued <= 1) this.perPeer.delete(next.peerId);
      else this.perPeer.set(next.peerId, peerQueued - 1);
      this.active += 1;
      Promise.resolve().then(next.task).then(next.resolve, next.reject).finally(() => {
        this.active -= 1;
        this.#drain();
      });
    }
  }

  stats() {
    return {
      name: this.name,
      active: this.active,
      queued: this.queue.length,
      maxLength: this.maxLength,
      maxPerPeer: this.maxPerPeer,
      maxConcurrent: this.maxConcurrent,
      rejected: this.rejected,
      backpressure: this.rejected,
      peers: this.perPeer.size,
    };
  }
}

export { validateProtocolConfig, VALIDATED_PROTOCOL_CONFIG };
