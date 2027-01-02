// Peer reputation ledger (B130): a bounded, deterministic per-peer offence score.
//
// Points accumulate from a fixed offence catalogue and decay exponentially with
// an injected clock (never Date.now() inside the pure logic). Score thresholds
// raise a warning, a temporary ban and a permanent hard ban. State is bounded
// by maxTrackedPeers: when full, the lowest-scoring oldest entry is evicted.
// Optional persistence is one atomic JSON file written through
// node/atomic-store-file.js; a corrupt or invalid file fails closed.
// Only peer id, offence counts, score and timestamps are stored, never
// message bodies, addresses or payloads.

import { atomicWriteFile, readRegularFileText } from "./atomic-store-file.js";
import { recordGeneration } from "./store-generations.js";
import { parseJsonWithoutDuplicateKeys } from "./strict-json.js";

export class PeerReputationError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "PeerReputationError";
    this.code = code;
  }
}

function fail(code, message = undefined) {
  throw new PeerReputationError(code, message);
}

// Fixed penalty points per offence code. Every weight is a positive safe
// integer, validated below at module load.
const OFFENCE_TABLE = Object.freeze({
  MALFORMED_MESSAGE: 5,
  INVALID_SIGNATURE: 15,
  REPLAYED_MESSAGE: 10,
  RATE_LIMIT_EXCEEDED: 2,
  OVERSIZE_MESSAGE: 10,
  STALE_TRANSACTION_FLOOD: 10,
  DOUBLE_SIGNED_VOTE: 50,
  INVALID_BLOCK_HEADER: 20,
  SYBIL_ADMISSION_FAILURE: 20,
});

const CODE_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;

function validateCatalogue(table) {
  const keys = Object.keys(table);
  if (keys.length === 0) fail("PEER_REPUTATION_CONFIG_INVALID", "Offence catalogue is empty.");
  for (const code of keys) {
    const weight = table[code];
    if (!CODE_PATTERN.test(code) || !Number.isSafeInteger(weight) || weight < 1 || weight > 1_000_000) {
      fail("PEER_REPUTATION_CONFIG_INVALID", `Invalid offence definition: ${code}`);
    }
  }
}

validateCatalogue(OFFENCE_TABLE);

export const PEER_OFFENSE_CODES = OFFENCE_TABLE;

export const PEER_REPUTATION_DEFAULTS = Object.freeze({
  halfLifeMs: 24 * 60 * 60 * 1000,
  maxScore: 1000,
  warnThreshold: 20,
  tempBanThreshold: 50,
  tempBanMs: 60 * 60 * 1000,
  hardBanThreshold: 100,
  maxTrackedPeers: 4096,
  pruneBelow: 0.5,
});

const LIMIT_KEYS = Object.keys(PEER_REPUTATION_DEFAULTS);
const PEER_ID_PATTERN = /^(?:[0-9a-fA-F]{32,128}|[A-Za-z][A-Za-z0-9._:-]{1,127})$/;
const SCHEMA = "snn-peer-reputation-v1";
const STORE_VERSION = 1;
const MAX_STORE_BYTES = 2 * 1024 * 1024;
const ENTRY_KEYS = "bannedUntil|offences|peerId|permanent|score|updatedAt";
const DOCUMENT_KEYS = "entries|schema|updatedAt|version";

function validInteger(value, min, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function normalizeLimits(input = {}) {
  if (input === null || input === undefined) input = {};
  if (typeof input !== "object" || Array.isArray(input)) fail("PEER_REPUTATION_CONFIG_INVALID", "Limits must be an object.");
  const result = { ...PEER_REPUTATION_DEFAULTS };
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !Object.hasOwn(PEER_REPUTATION_DEFAULTS, key)) {
      fail("PEER_REPUTATION_CONFIG_INVALID", `Unknown reputation limit: ${String(key)}`);
    }
    const value = input[key];
    if (!Number.isSafeInteger(value) || value < 0) {
      fail("PEER_REPUTATION_CONFIG_INVALID", `Reputation limit ${key} must be a non-negative integer.`);
    }
    result[key] = value;
  }
  if (!validInteger(result.halfLifeMs, 1)) fail("PEER_REPUTATION_CONFIG_INVALID", "halfLifeMs must be positive.");
  if (!validInteger(result.maxScore, 1)) fail("PEER_REPUTATION_CONFIG_INVALID", "maxScore must be positive.");
  if (!validInteger(result.warnThreshold, 1) || !validInteger(result.tempBanThreshold, 1) ||
      !validInteger(result.hardBanThreshold, 1)) {
    fail("PEER_REPUTATION_CONFIG_INVALID", "Thresholds must be positive integers.");
  }
  if (!(result.warnThreshold <= result.tempBanThreshold && result.tempBanThreshold <= result.hardBanThreshold)) {
    fail("PEER_REPUTATION_CONFIG_INVALID", "Thresholds must be ordered warn <= temporary ban <= hard ban.");
  }
  if (result.hardBanThreshold > result.maxScore) {
    fail("PEER_REPUTATION_CONFIG_INVALID", "hardBanThreshold must not exceed maxScore.");
  }
  if (!validInteger(result.tempBanMs, 1)) fail("PEER_REPUTATION_CONFIG_INVALID", "tempBanMs must be positive.");
  if (!validInteger(result.maxTrackedPeers, 1, 1_000_000)) {
    fail("PEER_REPUTATION_CONFIG_INVALID", "maxTrackedPeers is out of range.");
  }
  if (!Number.isFinite(result.pruneBelow) || result.pruneBelow < 0) {
    fail("PEER_REPUTATION_CONFIG_INVALID", "pruneBelow must be a non-negative finite number.");
  }
  return Object.freeze(result);
}

function normalizePeerId(peerId) {
  if (typeof peerId !== "string" || !PEER_ID_PATTERN.test(peerId)) return null;
  return peerId.toLowerCase();
}

function roundScore(value) {
  return Math.round(value * 10_000) / 10_000;
}

function decay(score, elapsedMs, halfLifeMs) {
  if (!Number.isFinite(score) || score <= 0) return 0;
  const elapsed = Math.max(0, elapsedMs);
  if (elapsed === 0) return score;
  const factor = Math.pow(0.5, elapsed / halfLifeMs);
  return roundScore(score * factor);
}

function copyOffences(offences) {
  const out = {};
  for (const code of Object.keys(offences).sort()) out[code] = offences[code];
  return out;
}

// Maps an existing ingress rejection code to a reputation offence code.
export function offenseCodeForViolation(reasonCode) {
  if (typeof reasonCode !== "string") return null;
  if (Object.hasOwn(PEER_OFFENSE_CODES, reasonCode)) return reasonCode;
  switch (reasonCode) {
    case "TOO_LARGE":
    case "P2P_MESSAGE_TOO_LARGE":
      return "OVERSIZE_MESSAGE";
    case "RATE_LIMITED":
    case "P2P_PUBKEY_RATE_LIMITED":
    case "P2P_CONNECTION_RATE_LIMITED":
    case "P2P_ROUTE_RATE_LIMITED":
    case "P2P_PEER_QUEUE_FULL":
    case "P2P_QUEUE_FULL":
    case "P2P_PEER_OUTSTANDING_LIMIT":
    case "P2P_GLOBAL_OUTSTANDING_LIMIT":
    case "P2P_QUEUE_OVERFLOW":
    case "P2P_PEER_INFLIGHT_LIMIT":
      return "RATE_LIMIT_EXCEEDED";
    case "BAD_JSON":
    case "P2P_BAD_CONTENT_LENGTH":
      return "MALFORMED_MESSAGE";
    case "ENVELOPE_SEQ_REPLAY":
    case "ENVELOPE_REPLAY_WINDOW":
    case "NONCE_ALREADY_USED":
    case "REWARD_CLAIM_REPLAY":
      return "REPLAYED_MESSAGE";
    case "BAD_SIGNATURE":
    case "MINING_PEER_SIGNATURE_INVALID":
    case "SHARE_SIGNATURE_INVALID":
      return "INVALID_SIGNATURE";
    case "BAD_BLOCK_HEADER":
    case "BAD_HASH":
    case "BAD_STATE_ROOT":
      return "INVALID_BLOCK_HEADER";
    default:
      return null;
  }
}

export class PeerReputationLedger {
  #now;
  #limits;
  #storePath;
  #persistOnRecord;
  #generations;
  #entries = new Map();
  #evicted = 0;
  #saves = 0;
  #loads = 0;
  #lastSaveError = null;

  constructor({ now = () => Date.now(), store = null, limits = {}, persistOnRecord = true, generations = null } = {}) {
    if (typeof now !== "function") fail("PEER_REPUTATION_CONFIG_INVALID", "now must be a function.");
    this.#now = now;
    this.#limits = normalizeLimits(limits);
    if (typeof persistOnRecord !== "boolean") fail("PEER_REPUTATION_CONFIG_INVALID", "persistOnRecord must be a boolean.");
    this.#persistOnRecord = persistOnRecord;
    if (generations === null || generations === undefined) {
      this.#generations = null;
    } else if (typeof generations === "object" && !Array.isArray(generations) &&
               typeof generations.schema === "string" && generations.schema.length > 0 &&
               Number.isSafeInteger(generations.version) && generations.version >= 0) {
      this.#generations = {
        schema: generations.schema,
        version: generations.version,
        maxGenerations: generations.maxGenerations,
      };
    } else {
      fail("PEER_REPUTATION_CONFIG_INVALID", "generations config is invalid.");
    }
    if (store === null || store === undefined) {
      this.#storePath = null;
    } else if (typeof store === "string" && store.length > 0) {
      this.#storePath = store;
    } else if (typeof store === "object" && !Array.isArray(store) && typeof store.path === "string" && store.path.length > 0) {
      this.#storePath = store.path;
    } else {
      fail("PEER_REPUTATION_CONFIG_INVALID", "store must be a path string or { path }.");
    }
  }

  get limits() { return this.#limits; }
  get storePath() { return this.#storePath; }

  #clock(now) {
    const t = now === undefined || now === null ? this.#now() : now;
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0) return null;
    return t;
  }

  #effective(entry, now) {
    const elapsed = now - entry.updatedAt;
    const value = decay(entry.score, elapsed, this.#limits.halfLifeMs);
    return Math.min(this.#limits.maxScore, value);
  }

  #level(entry, now) {
    if (entry.permanent) return "hard";
    if (entry.bannedUntil !== null && entry.bannedUntil > now) return "temporary";
    return null;
  }

  #banInfo(entry, now) {
    const level = this.#level(entry, now);
    if (level === null) return null;
    const score = this.#effective(entry, now);
    if (level === "hard") {
      return {
        peerId: entry.peerId,
        level: "hard",
        permanent: true,
        bannedUntil: null,
        expiresAt: null,
        remainingMs: null,
        score,
      };
    }
    return {
      peerId: entry.peerId,
      level: "temporary",
      permanent: false,
      bannedUntil: entry.bannedUntil,
      expiresAt: entry.bannedUntil,
      remainingMs: entry.bannedUntil - now,
      score,
    };
  }

  #evictOne(now) {
    let victim = null;
    let victimScore = Infinity;
    let victimUpdated = Infinity;
    for (const entry of this.#entries.values()) {
      const score = this.#effective(entry, now);
      if (score < victimScore ||
          (score === victimScore && entry.updatedAt < victimUpdated) ||
          (score === victimScore && entry.updatedAt === victimUpdated && entry.peerId < victim.peerId)) {
        victim = entry;
        victimScore = score;
        victimUpdated = entry.updatedAt;
      }
    }
    if (victim === null) return false;
    this.#entries.delete(victim.peerId);
    this.#evicted += 1;
    return true;
  }

  #apply(peerId, additions, now) {
    const limits = this.#limits;
    let entry = this.#entries.get(peerId);
    if (!entry && this.#entries.size >= limits.maxTrackedPeers) {
      this.#evictOne(now);
      entry = this.#entries.get(peerId) ?? null;
    }
    let base = 0;
    let offences = {};
    let bannedUntil = null;
    let permanent = false;
    let updatedAt = now;
    if (entry) {
      base = this.#effective(entry, now);
      offences = { ...entry.offences };
      bannedUntil = entry.bannedUntil;
      permanent = entry.permanent;
      updatedAt = entry.updatedAt;
    }
    let points = 0;
    for (const { code, count } of additions) {
      offences[code] = (offences[code] ?? 0) + count;
      points += PEER_OFFENSE_CODES[code] * count;
    }
    const score = Math.min(limits.maxScore, roundScore(base + points));
    if (score >= limits.hardBanThreshold) {
      permanent = true;
      bannedUntil = null;
    } else if (!permanent && score >= limits.tempBanThreshold) {
      const candidate = now + limits.tempBanMs;
      bannedUntil = bannedUntil === null ? candidate : Math.max(bannedUntil, candidate);
    }
    const next = { peerId, score, updatedAt: now, offences, bannedUntil, permanent };
    this.#entries.set(peerId, next);
    const info = this.#banInfo(next, now);
    if (this.#storePath !== null && this.#persistOnRecord) {
      try { this.save(); } catch (error) { this.#lastSaveError = error?.code ?? "PEER_REPUTATION_STORE_WRITE_FAILED"; }
    }
    return {
      accepted: true,
      peerId,
      points,
      score,
      warned: score >= limits.warnThreshold,
      banned: info !== null,
      ban: info,
    };
  }

  #normalizeAdditions(input) {
    const additions = [];
    if (Array.isArray(input)) {
      const counts = new Map();
      for (const code of input) {
        if (typeof code !== "string" || !Object.hasOwn(PEER_OFFENSE_CODES, code)) return null;
        counts.set(code, (counts.get(code) ?? 0) + 1);
      }
      for (const [code, count] of counts) additions.push({ code, count });
      return additions;
    }
    if (input !== null && typeof input === "object") {
      for (const key of Reflect.ownKeys(input)) {
        if (typeof key !== "string" || !Object.hasOwn(PEER_OFFENSE_CODES, key)) return null;
        const count = input[key];
        if (!validInteger(count, 1, 1_000_000)) return null;
        additions.push({ code: key, count });
      }
      return additions;
    }
    return null;
  }

  recordOffense(peerId, code, now = undefined) {
    const normalized = normalizePeerId(peerId);
    if (normalized === null) return { accepted: false, code: "PEER_ID_INVALID" };
    const t = this.#clock(now);
    if (t === null) return { accepted: false, code: "PEER_REPUTATION_TIME_INVALID" };
    if (typeof code !== "string" || !Object.hasOwn(PEER_OFFENSE_CODES, code)) {
      return { accepted: false, code: "PEER_OFFENSE_UNKNOWN" };
    }
    return this.#apply(normalized, [{ code, count: 1 }], t);
  }

  recordOffenses(peerId, offenses, now = undefined) {
    const normalized = normalizePeerId(peerId);
    if (normalized === null) return { accepted: false, code: "PEER_ID_INVALID" };
    const t = this.#clock(now);
    if (t === null) return { accepted: false, code: "PEER_REPUTATION_TIME_INVALID" };
    const additions = this.#normalizeAdditions(offenses);
    if (additions === null || additions.length === 0) {
      return { accepted: false, code: "PEER_OFFENSE_UNKNOWN" };
    }
    return this.#apply(normalized, additions, t);
  }

  getScore(peerId, now = undefined) {
    const normalized = normalizePeerId(peerId);
    if (normalized === null) return 0;
    const t = this.#clock(now);
    if (t === null) return 0;
    const entry = this.#entries.get(normalized);
    if (!entry) return 0;
    return this.#effective(entry, t);
  }

  isBanned(peerId, now = undefined) {
    return this.banInfo(peerId, now) !== null;
  }

  banInfo(peerId, now = undefined) {
    const normalized = normalizePeerId(peerId);
    if (normalized === null) return null;
    const t = this.#clock(now);
    if (t === null) return null;
    const entry = this.#entries.get(normalized);
    if (!entry) return null;
    return this.#banInfo(entry, t);
  }

  unban(peerId, now = undefined) {
    const normalized = normalizePeerId(peerId);
    if (normalized === null) return { ok: false, code: "PEER_ID_INVALID" };
    const t = this.#clock(now);
    if (t === null) return { ok: false, code: "PEER_REPUTATION_TIME_INVALID" };
    const removed = this.#entries.delete(normalized);
    if (removed && this.#storePath !== null) {
      try { this.save(); } catch (error) {
        return { ok: false, code: error?.code ?? "PEER_REPUTATION_STORE_WRITE_FAILED" };
      }
    }
    return { ok: true, peerId: normalized, removed };
  }

  prune(now = undefined) {
    const t = this.#clock(now);
    if (t === null) fail("PEER_REPUTATION_TIME_INVALID", "Invalid prune time.");
    let removed = 0;
    let changed = false;
    for (const [peerId, entry] of [...this.#entries]) {
      const score = this.#effective(entry, t);
      if (entry.bannedUntil !== null && entry.bannedUntil <= t) {
        entry.bannedUntil = null;
        changed = true;
      }
      if (score !== entry.score || entry.updatedAt !== t) {
        entry.score = score;
        entry.updatedAt = t;
        changed = true;
      }
      const stillBanned = entry.permanent || entry.bannedUntil !== null;
      if (!stillBanned && score < this.#limits.pruneBelow) {
        this.#entries.delete(peerId);
        removed += 1;
        changed = true;
      }
    }
    while (this.#entries.size > this.#limits.maxTrackedPeers) {
      if (!this.#evictOne(t)) break;
      removed += 1;
      changed = true;
    }
    if (changed && this.#storePath !== null) this.save();
    return { removed, remaining: this.#entries.size };
  }

  snapshot(now = undefined) {
    const t = this.#clock(now);
    if (t === null) return [];
    const rows = [];
    for (const entry of this.#entries.values()) {
      const score = this.#effective(entry, t);
      const info = this.#banInfo(entry, t);
      rows.push({
        peerId: entry.peerId,
        score,
        offences: copyOffences(entry.offences),
        updatedAt: entry.updatedAt,
        warned: score >= this.#limits.warnThreshold,
        banned: info !== null,
        banLevel: info?.level ?? null,
        bannedUntil: entry.bannedUntil,
        permanent: entry.permanent,
      });
    }
    rows.sort((a, b) => (b.score - a.score) || a.peerId.localeCompare(b.peerId));
    return rows.slice(0, this.#limits.maxTrackedPeers);
  }

  bans(now = undefined) {
    const t = this.#clock(now);
    if (t === null) return [];
    const out = [];
    for (const entry of this.#entries.values()) {
      const info = this.#banInfo(entry, t);
      if (info === null) continue;
      out.push({
        peerId: info.peerId,
        level: info.level,
        permanent: info.permanent,
        bannedUntil: info.bannedUntil,
        score: info.score,
      });
    }
    out.sort((a, b) => a.peerId.localeCompare(b.peerId));
    return out;
  }

  stats(now = undefined) {
    const t = this.#clock(now);
    let warned = 0;
    let temporaryBans = 0;
    let hardBans = 0;
    let totalOffenses = 0;
    if (t !== null) {
      for (const entry of this.#entries.values()) {
        const score = this.#effective(entry, t);
        if (score >= this.#limits.warnThreshold) warned += 1;
        const level = this.#level(entry, t);
        if (level === "temporary") temporaryBans += 1;
        else if (level === "hard") hardBans += 1;
        for (const count of Object.values(entry.offences)) totalOffenses += count;
      }
    }
    return {
      tracked: this.#entries.size,
      warned,
      temporaryBans,
      hardBans,
      banned: temporaryBans + hardBans,
      totalOffenses,
      evicted: this.#evicted,
      saves: this.#saves,
      loads: this.#loads,
      lastSaveError: this.#lastSaveError,
      limits: this.#limits,
    };
  }

  // Writes the bounded ledger as one atomic JSON document. Only peer ids,
  // offence counts, scores, ban state and timestamps are stored.
  save() {
    if (this.#storePath === null) return { saved: false, entries: 0 };
    const entries = [];
    for (const entry of [...this.#entries.values()].sort((a, b) => a.peerId.localeCompare(b.peerId))) {
      entries.push({
        peerId: entry.peerId,
        score: entry.score,
        updatedAt: entry.updatedAt,
        offences: copyOffences(entry.offences),
        bannedUntil: entry.bannedUntil,
        permanent: entry.permanent,
      });
    }
    const document = {
      version: STORE_VERSION,
      schema: SCHEMA,
      updatedAt: this.#clock(undefined),
      entries,
    };
    let previousText = null;
    if (this.#generations !== null) {
      try {
        previousText = readRegularFileText(this.#storePath, {
          maxBytes: MAX_STORE_BYTES,
          tooLargeCode: "PEER_REPUTATION_STORE_TOO_LARGE",
          unsafeCode: "PEER_REPUTATION_STORE_UNSAFE",
          readCode: "PEER_REPUTATION_STORE_READ_FAILED",
        });
      } catch {
        previousText = null;
      }
    }
    try {
      atomicWriteFile(this.#storePath, `${JSON.stringify(document)}\n`, { mode: 0o600 });
    } catch (error) {
      const wrapped = new PeerReputationError("PEER_REPUTATION_STORE_WRITE_FAILED", "Peer reputation store write failed.");
      wrapped.cause = error;
      throw wrapped;
    }
    let generationError = null;
    if (this.#generations !== null && previousText !== null) {
      try {
        recordGeneration(this.#storePath, previousText, {
          schema: this.#generations.schema,
          version: this.#generations.version,
          now: this.#now,
          ...(this.#generations.maxGenerations !== undefined
            ? { maxGenerations: this.#generations.maxGenerations }
            : {}),
        });
      } catch (error) {
        generationError = error?.code ?? "PEER_REPUTATION_GENERATION_FAILED";
      }
    }
    this.#saves += 1;
    this.#lastSaveError = generationError;
    return { saved: true, entries: entries.length };
  }

  // Loads the store and validates every field. A missing file is an empty
  // ledger. A malformed, oversized, unsafe or inconsistent file fails closed.
  load() {
    if (this.#storePath === null) return { loaded: false, entries: 0 };
    let text;
    try {
      text = readRegularFileText(this.#storePath, {
        maxBytes: MAX_STORE_BYTES,
        tooLargeCode: "PEER_REPUTATION_STORE_TOO_LARGE",
        unsafeCode: "PEER_REPUTATION_STORE_UNSAFE",
        readCode: "PEER_REPUTATION_STORE_READ_FAILED",
        symlinkCode: "PEER_REPUTATION_STORE_UNSAFE",
      });
    } catch (error) {
      if (typeof error?.code === "string" && error.code.startsWith("PEER_REPUTATION_")) throw error;
      const wrapped = new PeerReputationError("PEER_REPUTATION_STORE_READ_FAILED", "Peer reputation store read failed.");
      wrapped.cause = error;
      throw wrapped;
    }
    if (text === null) {
      this.#entries.clear();
      this.#loads += 1;
      return { loaded: false, entries: 0 };
    }
    const corrupt = (cause = undefined) => {
      const error = new PeerReputationError("PEER_REPUTATION_STORE_CORRUPT", "Peer reputation store is corrupt.");
      if (cause !== undefined) error.cause = cause;
      return error;
    };
    let document;
    try {
      document = parseJsonWithoutDuplicateKeys(text);
    } catch (error) {
      throw corrupt(error);
    }
    if (document === null || typeof document !== "object" || Array.isArray(document) ||
        Object.keys(document).sort().join("|") !== DOCUMENT_KEYS ||
        document.version !== STORE_VERSION || document.schema !== SCHEMA ||
        typeof document.updatedAt !== "number" || !Number.isFinite(document.updatedAt) || document.updatedAt < 0 ||
        !Array.isArray(document.entries) || document.entries.length > this.#limits.maxTrackedPeers) {
      throw corrupt();
    }
    const next = new Map();
    for (const raw of document.entries) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw) ||
          Object.keys(raw).sort().join("|") !== ENTRY_KEYS) {
        throw corrupt();
      }
      const peerId = normalizePeerId(raw.peerId);
      if (peerId === null || raw.peerId !== peerId || next.has(peerId)) throw corrupt();
      if (typeof raw.score !== "number" || !Number.isFinite(raw.score) ||
          raw.score < 0 || raw.score > this.#limits.maxScore) {
        throw corrupt();
      }
      if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt) || raw.updatedAt < 0) {
        throw corrupt();
      }
      if (typeof raw.permanent !== "boolean") throw corrupt();
      if (raw.bannedUntil !== null &&
          (typeof raw.bannedUntil !== "number" || !Number.isFinite(raw.bannedUntil) || raw.bannedUntil < 0)) {
        throw corrupt();
      }
      if (raw.permanent && raw.bannedUntil !== null) throw corrupt();
      if (raw.offences === null || typeof raw.offences !== "object" || Array.isArray(raw.offences)) throw corrupt();
      const offences = {};
      for (const key of Reflect.ownKeys(raw.offences)) {
        if (typeof key !== "string" || !Object.hasOwn(PEER_OFFENSE_CODES, key)) throw corrupt();
        const count = raw.offences[key];
        if (!validInteger(count, 1, 1_000_000)) throw corrupt();
        offences[key] = count;
      }
      next.set(peerId, {
        peerId,
        score: raw.score,
        updatedAt: raw.updatedAt,
        offences,
        bannedUntil: raw.permanent ? null : raw.bannedUntil,
        permanent: raw.permanent,
      });
    }
    this.#entries = next;
    this.#loads += 1;
    return { loaded: true, entries: next.size };
  }

  // Small operator summary without peer addresses. Hash formatting of peer ids
  // is left to the caller that publishes the surface.
  statusSummary(now = undefined) {
    return {
      stats: this.stats(now),
      bans: this.bans(now).slice(0, 100).map((entry) => ({
        level: entry.level,
        permanent: entry.permanent,
        bannedUntil: entry.bannedUntil,
      })),
    };
  }
}

export function createPeerReputationLedger(options = {}) {
  return new PeerReputationLedger(options);
}
