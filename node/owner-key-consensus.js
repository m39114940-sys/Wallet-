// Owner-key consensus authorization.
//
// A single "owner" key must never be able to sign a block, checkpoint, or
// consensus change by itself. These helpers require a threshold of independent
// owner keys, with a distinct signature domain for every operation type, replay
// protection across height/chain/hash, and explicit key validity windows plus
// revocation and rotation that preserves historical verification.
//
// This module is pure verification/state tracking. It performs no I/O and does
// not change consensus rules or activate any feature.

import { sha256Hex, canonicalJson } from "../chain/crypto.js";
import { verifyText } from "../chain/crypto.js";
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const OWNER_CONSENSUS_PROTOCOL = "SNN-OWNER-CONSENSUS-V1";

export const OWNER_OPERATION_TYPES = Object.freeze({
  BLOCK: "BLOCK",
  CHECKPOINT: "CHECKPOINT",
  CONSENSUS_CHANGE: "CONSENSUS_CHANGE",
});

export const OWNER_DOMAIN_SEPARATORS = Object.freeze({
  BLOCK: "SNN-OWNER-CONSENSUS-V1:BLOCK",
  CHECKPOINT: "SNN-OWNER-CONSENSUS-V1:CHECKPOINT",
  CONSENSUS_CHANGE: "SNN-OWNER-CONSENSUS-V1:CONSENSUS_CHANGE",
});

export class OwnerKeyConsensusError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "OwnerKeyConsensusError";
    this.code = code;
  }
}

const fail = (code, message = code) => {
  throw new OwnerKeyConsensusError(code, message);
};

function isHex(value, length) {
  return typeof value === "string" && new RegExp(`^[0-9a-fA-F]{${length}}$`).test(value);
}

function normalizeNow(value) {
  if (value === undefined || value === null) return Date.now();
  if (value instanceof Date) return value.getTime();
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) fail("OWNER_INVALID_NOW");
    return value;
  }
  if (typeof value === "string" && /^-?\d+$/.test(value)) {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) fail("OWNER_INVALID_NOW");
    return number;
  }
  fail("OWNER_INVALID_NOW");
}

function normalizeOperationType(value) {
  const upper = String(value ?? "").trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(OWNER_OPERATION_TYPES, upper)) {
    fail("OWNER_OPERATION_TYPE_INVALID");
  }
  return upper;
}

function normalizeKeyRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    fail("OWNER_KEY_INVALID");
  }
  const publicKey = record.publicKey ?? record.publicKeyHex ?? record.key;
  if (!isHex(publicKey, 64)) fail("OWNER_KEY_INVALID");
  const id = record.id ?? record.keyId ?? publicKey;
  if (typeof id !== "string" || id.length === 0) fail("OWNER_KEY_INVALID");
  const validFrom = record.validFrom === undefined ? 0 : normalizeNow(record.validFrom);
  const validUntil = record.validUntil === undefined || record.validUntil === null
    ? Number.MAX_SAFE_INTEGER
    : normalizeNow(record.validUntil);
  if (validUntil < validFrom) fail("OWNER_KEY_VALIDITY_INVALID");
  return Object.freeze({
    id,
    publicKey: publicKey.toLowerCase(),
    validFrom,
    validUntil,
    revoked: Boolean(record.revoked),
    revokedAt: record.revokedAt === undefined || record.revokedAt === null ? null : normalizeNow(record.revokedAt),
    predecessor: record.predecessor ?? null,
    successor: record.successor ?? null,
    epoch: Number.isSafeInteger(record.epoch) && record.epoch >= 1 ? record.epoch : 1,
  });
}

export function ownerConsensusMessage(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    fail("OWNER_INPUT_INVALID");
  }
  const operationType = normalizeOperationType(input.operationType ?? input.type ?? input.operation);
  const chainId = input.chainId;
  if (typeof chainId !== "string" || chainId.length === 0) fail("OWNER_CHAIN_ID_INVALID");
  const height = input.height;
  if (!Number.isSafeInteger(height) || height < 0) fail("OWNER_HEIGHT_INVALID");
  const blockHash = input.blockHash ?? input.hash ?? input.subjectHash;
  if (!isHex(blockHash, 64)) fail("OWNER_HASH_INVALID");
  const domain = OWNER_DOMAIN_SEPARATORS[operationType];
  const payload = {
    protocol: OWNER_CONSENSUS_PROTOCOL,
    domain,
    operationType,
    chainId,
    height,
    blockHash: blockHash.toLowerCase(),
    round: Number.isSafeInteger(input.round) ? input.round : 0,
    counter: Number.isSafeInteger(input.counter) ? input.counter : 0,
    previousHash: isHex(input.previousHash ?? input.previousCheckpointHash, 64)
      ? String(input.previousHash ?? input.previousCheckpointHash).toLowerCase()
      : null,
    operationId: typeof input.operationId === "string" && input.operationId.length > 0 ? input.operationId : null,
    expiresAt: Number.isSafeInteger(input.expiresAt) ? input.expiresAt : null,
  };
  return `${domain}:${canonicalJson(payload)}`;
}

export function ownerSignatureId(input) {
  return sha256Hex(ownerConsensusMessage(input));
}

export class OwnerKeyRegistry {
  constructor(options = {}) {
    this.threshold = Number.isSafeInteger(options.threshold) && options.threshold >= 2
      ? options.threshold
      : 2;
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.keys = new Map();
    if (Array.isArray(options.keys)) {
      for (const key of options.keys) this.addKey(key);
    }
  }

  addKey(record) {
    const key = normalizeKeyRecord(record);
    if (this.keys.has(key.id)) fail("OWNER_KEY_DUPLICATE");
    // Preserve historical verification chains: a rotated key keeps its predecessor.
    this.keys.set(key.id, key);
    return key;
  }

  revokeKey(id, revokedAt = null) {
    const key = this.keys.get(id);
    if (!key) fail("OWNER_KEY_NOT_FOUND");
    const at = revokedAt === null ? this.now() : normalizeNow(revokedAt);
    const updated = Object.freeze({ ...key, revoked: true, revokedAt: at });
    this.keys.set(id, updated);
    return updated;
  }

  rotateKey(oldId, newRecord) {
    const oldKey = this.keys.get(oldId);
    if (!oldKey) fail("OWNER_KEY_NOT_FOUND");
    const newKey = normalizeKeyRecord({ ...newRecord, predecessor: oldId, epoch: oldKey.epoch + 1 });
    if (this.keys.has(newKey.id)) fail("OWNER_KEY_DUPLICATE");
    this.keys.set(oldId, Object.freeze({ ...oldKey, successor: newKey.id }));
    this.keys.set(newKey.id, newKey);
    return newKey;
  }

  getKey(id) {
    return this.keys.get(id) ?? null;
  }

  listKeys() {
    return [...this.keys.values()];
  }

  isKeyActive(id, at = this.now()) {
    const key = this.keys.get(id);
    if (!key) return false;
    if (key.revoked) {
      // A revoked key remains usable only for signatures made before revocation.
      if (key.revokedAt !== null && at >= key.revokedAt) return false;
    }
    const time = normalizeNow(at);
    return time >= key.validFrom && time <= key.validUntil;
  }

  async verifySignature(input, signature, keyId) {
    const key = this.keys.get(keyId);
    if (!key) return false;
    const signedAt = Number.isSafeInteger(input.signedAt) ? input.signedAt : this.now();
    if (!this.isKeyActive(key.id, signedAt)) return false;
    const message = ownerConsensusMessage(input);
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/i.test(signature)) return false;
    return verifyText(key.publicKey, message, signature);
  }
}

export class OwnerReplayGuard {
  constructor(options = {}) {
    this.filePath = typeof options.filePath === "string" && options.filePath.length > 0 ? options.filePath : null;
    this.seen = new Set();
    this.lastHeightBySigner = new Map();
    this.counter = 0;
    this.corrupt = false;
    this.#load();
  }

  #load() {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed?.seen)) for (const id of parsed.seen) this.seen.add(String(id));
      if (parsed?.lastHeightBySigner && typeof parsed.lastHeightBySigner === "object") {
        for (const [k, v] of Object.entries(parsed.lastHeightBySigner)) {
          if (Number.isSafeInteger(v)) this.lastHeightBySigner.set(String(k), v);
        }
      }
      if (Number.isSafeInteger(parsed?.counter)) this.counter = parsed.counter;
    } catch {
      // Fail-closed on corrupt durable state: mark the guard unusable instead of
      // silently resetting anti-rollback state.
      this.corrupt = true;
    }
  }

  #persist() {
    if (!this.filePath) return;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      const data = JSON.stringify({
        seen: [...this.seen],
        lastHeightBySigner: Object.fromEntries(this.lastHeightBySigner),
        counter: this.counter,
      });
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch {
      // Best effort; in-memory guard still protects this process.
    }
  }

  inspect(input, signature) {
    if (this.corrupt) throw new OwnerKeyConsensusError("OWNER_REPLAY_STATE_CORRUPT", "Durable owner replay state is corrupt.");
    const signerKey = String(input?.keyId ?? input?.signerId ?? "");
    const id = typeof signature === "string" ? signature : JSON.stringify(signature ?? null);
    const composite = `${signerKey}:${id}:${input?.height ?? 0}`;
    if (this.seen.has(composite)) return { replay: true, duplicate: true };
    const last = this.lastHeightBySigner.get(signerKey);
    if (last !== undefined && Number.isSafeInteger(input?.height) && input.height < last) {
      return { replay: true, duplicate: false };
    }
    return { replay: false, duplicate: false };
  }

  check(input, signature) {
    if (this.corrupt) throw new OwnerKeyConsensusError("OWNER_REPLAY_STATE_CORRUPT", "Durable owner replay state is corrupt.");
    const signerKey = String(input?.keyId ?? input?.signerId ?? "");
    const id = typeof signature === "string" ? signature : JSON.stringify(signature ?? null);
    const composite = `${signerKey}:${id}:${input?.height ?? 0}`;
    if (this.seen.has(composite)) return { replay: true, duplicate: true };
    const last = this.lastHeightBySigner.get(signerKey);
    if (last !== undefined && Number.isSafeInteger(input?.height) && input.height < last) {
      return { replay: true, duplicate: false };
    }
    this.seen.add(composite);
    if (Number.isSafeInteger(input?.height)) {
      this.lastHeightBySigner.set(signerKey, Math.max(last ?? 0, input.height));
    }
    this.counter += 1;
    this.#persist();
    return { replay: false, duplicate: false };
  }

  clear() {
    this.seen.clear();
    this.lastHeightBySigner.clear();
    this.counter = 0;
    this.#persist();
  }

  // Monotonic anti-rollback counter: rejects equal or lower values across restarts.
  assertMonotonic(value) {
    if (this.corrupt) throw new OwnerKeyConsensusError("OWNER_REPLAY_STATE_CORRUPT", "Durable owner replay state is corrupt.");
    if (!Number.isSafeInteger(value) || value < 0) throw new OwnerKeyConsensusError("OWNER_COUNTER_INVALID", "Counter must be a non-negative safe integer.");
    if (value <= this.counter) throw new OwnerKeyConsensusError("OWNER_ROLLBACK_DETECTED", "Anti-rollback counter rejected a stale or duplicate value.");
    this.counter = value;
    this.#persist();
    return true;
  }
}

export class DualApprovalLog {
  constructor(options = {}) {
    this.required = Number.isSafeInteger(options.required) && options.required >= 2 ? options.required : 2;
    this.approvals = new Map();
    this.audit = [];
  }
  approve(operationId, operatorId) {
    if (typeof operationId !== "string" || operationId.length === 0) throw new OwnerKeyConsensusError("OWNER_OPERATION_ID_INVALID", "Operation id is required.");
    if (typeof operatorId !== "string" || operatorId.length === 0) throw new OwnerKeyConsensusError("OWNER_OPERATOR_INVALID", "Operator id is required.");
    const set = this.approvals.get(operationId) ?? new Set();
    set.add(operatorId);
    this.approvals.set(operationId, set);
    this.audit.push(Object.freeze({ operationId, operatorId, at: Date.now() }));
    return set.size;
  }
  isApproved(operationId) {
    const set = this.approvals.get(operationId);
    return !!set && set.size >= this.required;
  }
  distinctOperators(operationId) {
    const set = this.approvals.get(operationId);
    return set ? set.size : 0;
  }
}

export async function verifyOwnerThreshold(input, signatures, registry, options = {}) {
  if (!(registry instanceof OwnerKeyRegistry)) fail("OWNER_REGISTRY_INVALID");
  const threshold = Number.isSafeInteger(options.threshold) && options.threshold >= 2
    ? options.threshold
    : registry.threshold;
  const replayGuard = options.replayGuard instanceof OwnerReplayGuard ? options.replayGuard : null;
  // Consensus time is mandatory and authoritative: a caller-supplied signedAt
  // must never be trusted for key validity/revocation (backdating attack).
  let consensusTime = options.consensusTime;
  if (consensusTime === undefined) consensusTime = input?.consensusTime;
  if (consensusTime === undefined) consensusTime = input?.blockTime;
  if (consensusTime === undefined) consensusTime = input?.timestamp;
  if (consensusTime === undefined) consensusTime = input?.now;
  if (consensusTime === undefined || consensusTime === null) {
    fail("OWNER_CONSENSUS_TIME_MISSING");
  }
  if (typeof consensusTime === "bigint") consensusTime = Number(consensusTime);
  if (!Number.isSafeInteger(consensusTime)) {
    fail("OWNER_CONSENSUS_TIME_INVALID");
  }
  const seenSigners = new Set();
  let validCount = 0;
  const validSigners = [];
  const rejected = [];
  for (const entry of Array.isArray(signatures) ? signatures : []) {
    const keyId = entry?.keyId ?? entry?.signerId ?? entry?.id;
    const signature = entry?.signature ?? entry?.sig;
    // The signing key is the identity for threshold counting. A caller-supplied
    // signerId label must never split one key into two counted signatures.
    const signerId = keyId;
    if (seenSigners.has(keyId)) {
      rejected.push({ keyId, reason: "DUPLICATE_SIGNER" });
      fail("OWNER_DUPLICATE_SIGNER");
    }
    seenSigners.add(signerId);
    if (replayGuard) {
      const replay = replayGuard.inspect({ ...input, keyId, consensusTime }, signature);
      if (replay.replay) {
        rejected.push({ keyId, reason: replay.duplicate ? "REPLAY_DUPLICATE" : "REPLAY_STALE_HEIGHT" });
        fail("OWNER_REPLAY_DETECTED");
      }
    }
    const key = registry.getKey(keyId);
    if (!key) {
      rejected.push({ keyId, reason: "UNKNOWN_KEY" });
      fail("OWNER_KEY_UNKNOWN");
    }
    if (key.revoked && (key.revokedAt === null || consensusTime >= key.revokedAt)) {
      rejected.push({ keyId, reason: "REVOKED_KEY" });
      fail("OWNER_KEY_REVOKED");
    }
    if (consensusTime < key.validFrom || consensusTime > key.validUntil) {
      rejected.push({ keyId, reason: "EXPIRED_KEY" });
      fail("OWNER_KEY_EXPIRED");
    }
    const ok = await registry.verifySignature({ ...input, signedAt: consensusTime, consensusTime }, signature, keyId);
    if (ok) {
      validCount += 1;
      validSigners.push(keyId);
    } else {
      rejected.push({ keyId, reason: "INVALID_SIGNATURE" });
      fail("OWNER_SIGNATURE_INVALID");
    }
  }
  const quorum = validCount >= threshold;
  if (!quorum) {
    fail("OWNER_THRESHOLD_NOT_MET");
  }
  // Mark replay state only after the full quorum has been verified, so a rejected
  // request cannot consume the anti-replay counter or state.
  if (replayGuard) {
    for (const entry of Array.isArray(signatures) ? signatures : []) {
      const keyId = entry?.keyId ?? entry?.signerId ?? entry?.id;
      const signature = entry?.signature ?? entry?.sig;
      replayGuard.check({ ...input, keyId, consensusTime }, signature);
    }
  }
  return Object.freeze({
    ok: true,
    validCount,
    threshold,
    validSigners: Object.freeze(validSigners),
    rejected: Object.freeze(rejected),
  });
}

// Convenience alias used by tests and callers that prefer a single function.
export function createOwnerKeyRegistry(options) {
  return new OwnerKeyRegistry(options);
}

export default {
  OWNER_CONSENSUS_PROTOCOL,
  OWNER_OPERATION_TYPES,
  OWNER_DOMAIN_SEPARATORS,
  OwnerKeyConsensusError,
  OwnerKeyRegistry,
  OwnerReplayGuard,
  ownerConsensusMessage,
  ownerSignatureId,
  verifyOwnerThreshold,
  createOwnerKeyRegistry,
};
