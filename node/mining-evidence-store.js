import { createHash } from "node:crypto";

export class MiningEvidenceStoreError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "MiningEvidenceStoreError"; this.code = code; }
}
const fail = (code, message) => { throw new MiningEvidenceStoreError(code, message); };

export class MiningEvidenceStore {
  constructor({ maxEntries = 100_000, evictionPolicy = "oldest-first", now = Date.now } = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) fail("MINING_EVIDENCE_STORE_CONFIG_INVALID", "maxEntries must be a positive safe integer");
    if (evictionPolicy !== "oldest-first" && evictionPolicy !== "none") fail("MINING_EVIDENCE_STORE_CONFIG_INVALID", "evictionPolicy must be 'oldest-first' or 'none'");
    this.maxEntries = maxEntries;
    this.evictionPolicy = evictionPolicy;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.entries = new Map(); // insertion-ordered
    this.evictions = 0;
    this.additions = 0;
    this.duplicates = 0;
  }

  static evidenceKey({ solutionHash, jobId, minerKey, nonceStart = 0, nonceCount = 1 } = {}) {
    if (typeof solutionHash !== "string" || solutionHash.length === 0) fail("MINING_EVIDENCE_INVALID", "solutionHash is required");
    if (typeof minerKey !== "string" || minerKey.length === 0) fail("MINING_EVIDENCE_INVALID", "minerKey is required");
    if (typeof nonceStart !== "number" || nonceStart < 0) fail("MINING_EVIDENCE_INVALID", "nonceStart invalid");
    if (!Number.isSafeInteger(nonceCount) || nonceCount <= 0) fail("MINING_EVIDENCE_INVALID", "nonceCount invalid");
    const base = `${solutionHash}:${jobId ?? ""}:${minerKey}:${nonceStart}:${nonceCount}`;
    return createHash("sha256").update(base, "utf8").digest("hex");
  }

  has(key) { return this.entries.has(key); }
  get(key) { return this.entries.get(key) ?? null; }
  size() { return this.entries.size; }

  add(key, record = {}) {
    if (typeof key !== "string" || key.length === 0) fail("MINING_EVIDENCE_KEY_INVALID", "evidence key is required");
    if (this.entries.has(key)) { this.duplicates += 1; return { added: false, evicted: null, duplicate: true }; }
    let evicted = null;
    if (this.entries.size >= this.maxEntries) {
      if (this.evictionPolicy === "none") fail("MINING_EVIDENCE_STORE_FULL", "evidence store is full");
      // oldest-first eviction
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) { this.entries.delete(oldest); evicted = oldest; this.evictions += 1; }
    }
    this.entries.set(key, Object.freeze({ key, record, addedAt: this.now() }));
    this.additions += 1;
    return { added: true, evicted, duplicate: false };
  }

  remove(key) { return this.entries.delete(key); }
  clear() { this.entries.clear(); }
  keys() { return [...this.entries.keys()]; }
  values() { return [...this.entries.values()]; }

  stats() {
    return {
      size: this.entries.size,
      capacity: this.maxEntries,
      evictions: this.evictions,
      additions: this.additions,
      duplicates: this.duplicates,
      evictionPolicy: this.evictionPolicy,
    };
  }
  oldestEntry() {
    const first = this.entries.values().next().value;
    return first ?? null;
  }
  oldestAgeMs(now = this.now()) {
    const first = this.oldestEntry();
    if (!first) return null;
    return Math.max(0, now - first.addedAt);
  }
}

export class MiningMetrics {
  constructor() {
    this.acceptedShares = 0;
    this.rejectedShares = 0;
    this.rejectedByReason = new Map();
    this.duplicates = 0;
    this.peerIdentities = new Map();
    this.peerWeights = new Map();
  }
  recordAccepted() { this.acceptedShares += 1; }
  recordRejected(reason) {
    this.rejectedShares += 1;
    const code = typeof reason === "string" ? reason : String(reason);
    this.rejectedByReason.set(code, (this.rejectedByReason.get(code) ?? 0) + 1);
  }
  recordDuplicate() { this.duplicates += 1; }
  setPeerIdentities(peerId, count) { this.peerIdentities.set(peerId, count); }
  setPeerWeight(peerId, weight) { this.peerWeights.set(peerId, weight); }
  topPeerWeight() {
    let top = null; let max = -Infinity;
    for (const [p, w] of this.peerWeights) if (w > max) { max = w; top = p; }
    return top === null ? 0 : max;
  }
  topPeer() {
    let top = null; let max = -Infinity;
    for (const [p, w] of this.peerWeights) if (w > max) { max = w; top = p; }
    return top;
  }
  snapshot() {
    return {
      acceptedShares: this.acceptedShares,
      rejectedShares: this.rejectedShares,
      rejectedByReason: Object.fromEntries(this.rejectedByReason),
      duplicates: this.duplicates,
      peerIdentities: Object.fromEntries(this.peerIdentities),
      peerWeights: Object.fromEntries(this.peerWeights),
      topPeerWeight: this.topPeerWeight(),
      topPeer: this.topPeer(),
    };
  }
}
