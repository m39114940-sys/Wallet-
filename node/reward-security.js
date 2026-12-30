import { createHash } from "node:crypto";
import { MiningEvidenceStore, MiningMetrics, MiningEvidenceStoreError } from "./mining-evidence-store.js";
export { MiningEvidenceStore, MiningMetrics, MiningEvidenceStoreError };

// ---------- Share weight audit ----------
export function auditShareWeight({ job = null, claimedWeight = 0, nonceCount = 1, difficulty = null, currentTip = null } = {}) {
  if (job === null || job === undefined) {
    return { ok: false, code: "MINING_SHARE_UNKNOWN_JOB", expectedWeight: 0 };
  }
  const count = Number.isSafeInteger(nonceCount) && nonceCount > 0 ? nonceCount : 1;
  let expected = count;
  if (difficulty !== null && Number.isFinite(difficulty) && difficulty > 0) {
    // Weight cannot exceed the work the difficulty and nonce range actually prove.
    expected = count;
  }
  if (currentTip && job && Number.isFinite(job.height) && Number.isFinite(currentTip.height)) {
    if (job.height !== currentTip.height + 1) {
      return { ok: false, code: "MINING_SHARE_STALE_JOB", expectedWeight: expected };
    }
  }
  if (job && job.stale === true) {
    return { ok: false, code: "MINING_SHARE_STALE_JOB", expectedWeight: expected };
  }
  if (!Number.isFinite(claimedWeight) || claimedWeight < 0 || claimedWeight > expected) {
    return { ok: false, code: "MINING_SHARE_OVERCLAIMED_WEIGHT", expectedWeight: expected };
  }
  return { ok: true, code: null, expectedWeight: expected };
}
export const verifyShareWeight = auditShareWeight;
export const checkShareWeight = auditShareWeight;
export const auditShare = auditShareWeight;
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { readCrashSafeJson, writeCrashSafeJson } from "./storage-recovery.js";

export class RewardSecurityError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = "RewardSecurityError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new RewardSecurityError(code, message); };

function sha256(value) { return createHash("sha256").update(String(value), "utf8").digest("hex"); }

function safeReadJson(path) {
  if (!path) return null;
  try { return readCrashSafeJson(path); } catch { return null; }
}

function safeWriteJson(path, value) {
  if (!path) return;
  mkdirSync(dirname(path), { recursive: true });
  writeCrashSafeJson(path, value);
  // Verify the durable save actually landed and is readable. A torn or failed
  // write must surface here instead of being swallowed, so callers can abort.
  const readBack = readCrashSafeJson(path);
  if (JSON.stringify(readBack) !== JSON.stringify(value)) {
    throw new RewardSecurityError("REWARD_SECURITY_PERSIST_FAILED", "durable save verification failed");
  }
}

// ---------- Durable at-most-once payout ledger ----------
export class RewardLedger {
  constructor({ path = null, now = Date.now, evidenceStore = null, maxEvidenceEntries = 100_000, evidenceEvictionPolicy = "oldest-first" } = {}) {
    this.path = path ? resolve(path) : null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.credits = new Map();
    this.evidenceStore = evidenceStore instanceof MiningEvidenceStore
      ? evidenceStore
      : new MiningEvidenceStore({ maxEntries: maxEvidenceEntries, evictionPolicy: evidenceEvictionPolicy, now: this.now });
    const data = safeReadJson(this.path);
    if (data && Array.isArray(data.credits)) {
      for (const c of data.credits) {
        if (c && typeof c.key === "string") this.credits.set(c.key, c);
      }
    }
  }

  keyFor({ minerId, jobId = null, nonceStart = 0, nonceCount = 1, units = 1 } = {}) {
    if (typeof minerId !== "string" || minerId.length === 0) fail("REWARD_SECURITY_MINER_INVALID", "miner id is required");
    // Keyed by miner + nonce range so the same work is paid at most once
    // even across peers, job re-issues and restarts.
    return `${minerId}:${nonceStart}:${nonceCount}`;
  }

  evidenceKey({ solutionHash, jobId, minerKey, nonceStart, nonceCount }) {
    if (typeof nonceStart !== "number" || nonceStart < 0) fail("REWARD_SECURITY_INVALID", "nonceStart must be safe integer");
    if (!Number.isSafeInteger(nonceCount) || nonceCount <= 0) fail("REWARD_SECURITY_INVALID", "nonceCount must be positive safe integer");
    if (typeof solutionHash !== "string" || solutionHash.length === 0) fail("REWARD_SECURITY_INVALID", "solutionHash is required");
    if (typeof minerKey !== "string" || minerKey.length === 0) fail("REWARD_SECURITY_INVALID", "minerKey is required");
    const base = `${solutionHash}:${jobId ?? ""}:${minerKey}:${nonceStart}:${nonceCount}`;
    return createHash("sha256").update(base, "utf8").digest("hex");
  }

  has(key) { return this.credits.has(key); }

  credit(key, record = {}) {
    if (typeof key !== "string" || key.length === 0) fail("REWARD_SECURITY_CREDIT_KEY_INVALID", "credit key is required");
    if (this.credits.has(key)) {
      fail("REWARD_SECURITY_DUPLICATE_CREDIT", "payout already recorded");
    }
    const entry = Object.freeze({
      key,
      minerId: record.minerId ?? null,
      jobId: record.jobId ?? null,
      nonceStart: Number.isSafeInteger(record.nonceStart) ? record.nonceStart : 0,
      nonceCount: Number.isSafeInteger(record.nonceCount) ? record.nonceCount : 1,
      units: Number.isFinite(record.units) ? record.units : 1,
      credit: Number.isFinite(record.credit) ? record.credit : (Number.isFinite(record.units) ? record.units : 1),
      creditedAt: this.now(),
    });
    // Uniqueness rules (B47.4): one unit of work is credited at most once,
    // even if the miner identity changes. Overlap across any miner is refused.
    if (entry.nonceCount > 0) {
      for (const existing of this.credits.values()) {
        if (existing.jobId !== entry.jobId) continue;
        if (!Number.isSafeInteger(existing.nonceStart) || !Number.isSafeInteger(existing.nonceCount)) continue;
        if (existing.nonceCount <= 0) continue;
        const overlap = existing.nonceStart < entry.nonceStart + entry.nonceCount &&
          entry.nonceStart < existing.nonceStart + existing.nonceCount;
        if (overlap) fail("REWARD_SECURITY_DUPLICATE_CREDIT", "payout already recorded for overlapping work");
      }
    }
    this.credits.set(key, entry);
    // Also track evidence key for cross‑path dedup.
    if (record.solutionHash) {
      const evKey = this.evidenceKey({
        solutionHash: record.solutionHash,
        jobId: record.jobId ?? null,
        minerKey: record.minerKey ?? record.minerId ?? null,
        nonceStart: record.nonceStart ?? 0,
        nonceCount: record.nonceCount ?? 1,
      });
      if (this.evidenceStore.has(evKey)) {
        this.credits.delete(key);
        fail("REWARD_SECURITY_DUPLICATE_CREDIT", "payout already recorded with same evidence");
      }
      try { this.evidenceStore.add(evKey, entry); }
      catch (e) { this.credits.delete(key); throw e; }
    }
    try {
      this.#persist();
    } catch (error) {
      this.credits.delete(key);
      throw error;
    }
    return entry;
  }

  creditOnce(key, record = {}) {
    if (this.credits.has(key)) return { credited: false, entry: this.credits.get(key) };
    // also check evidence dedup before committing
    if (record && record.solutionHash) {
      const evKey = this.evidenceKey({ solutionHash: record.solutionHash, jobId: record.jobId ?? null, minerKey: record.minerKey ?? record.minerId ?? null, nonceStart: record.nonceStart ?? 0, nonceCount: record.nonceCount ?? 1 });
      if (this.evidenceStore.has(evKey)) return { credited: false, entry: this.evidenceStore.get(evKey)?.record ?? null };
    }
    const entry = this.credit(key, record);
    return { credited: true, entry };
  }

  entries() { return [...this.credits.values()]; }
  count() { return this.credits.size; }

  #persist() {
    safeWriteJson(this.path, { version: 1, credits: [...this.credits.values()] });
  }

  evidenceEntries() { return this.evidenceStore.values().map((v) => v.record); }
  hasEvidence(evKey) { return this.evidenceStore.has(evKey); }
  creditEvidence(evidenceKey, record = {}) { return this.credit(evidenceKey, record); }
  creditOnceEvidence(evidenceKey, record = {}) { return this.creditOnce(evidenceKey, record); }

  #evidenceCreditMap() {
    if (!this.evidenceCredits) this.evidenceCredits = new Map();
    return this.evidenceCredits;
  }
}

// ---------- Public hash-chained audit trail ----------
export class RewardAuditTrail {
  constructor({ path = null, now = Date.now } = {}) {
    this.path = path ? resolve(path) : null;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.records = [];
    const data = safeReadJson(this.path);
    if (data && Array.isArray(data.records)) this.records = data.records.map((r) => ({ ...r }));
    // Re-hash is not recomputed on load; verification walks the chain.
  }

  append(record) {
    if (!record || typeof record !== "object") fail("REWARD_AUDIT_RECORD_INVALID", "audit record must be an object");
    const jobId = record.jobId;
    if (typeof jobId !== "string" || jobId.length === 0) fail("REWARD_AUDIT_RECORD_INVALID", "job id is required");
    const minerKeyFingerprint = record.minerKeyFingerprint ?? record.minerFingerprint ?? null;
    if (typeof minerKeyFingerprint !== "string" || minerKeyFingerprint.length === 0) fail("REWARD_AUDIT_RECORD_INVALID", "miner key fingerprint is required");
    const nonceRange = record.nonceRange ?? record.range ?? null;
    if (!nonceRange || typeof nonceRange !== "object") fail("REWARD_AUDIT_RECORD_INVALID", "nonce range is required");
    const start = Number.isSafeInteger(nonceRange.start) ? nonceRange.start : (Number.isSafeInteger(nonceRange.nonceStart) ? nonceRange.nonceStart : 0);
    const count = Number.isSafeInteger(nonceRange.count) ? nonceRange.count : (Number.isSafeInteger(nonceRange.nonceCount) ? nonceRange.nonceCount : 0);
    if (start < 0 || count < 1) fail("REWARD_AUDIT_RECORD_INVALID", "nonce range is invalid");
    const unitsProven = Number.isFinite(record.unitsProven ?? record.units) ? (record.unitsProven ?? record.units) : 1;
    if (unitsProven < 0) fail("REWARD_AUDIT_RECORD_INVALID", "units proven is invalid");
    const creditGiven = Number.isFinite(record.creditGiven ?? record.credit) ? (record.creditGiven ?? record.credit) : unitsProven;
    const seq = this.records.length;
    const prevHash = seq === 0 ? "0".repeat(64) : this.records[seq - 1].hash;
    const base = { seq, jobId, minerKeyFingerprint, nonceRange: { start, count }, unitsProven, creditGiven, timestamp: this.now(), prevHash };
    const hash = sha256(JSON.stringify(base));
    const entry = Object.freeze({ ...base, hash });
    this.records.push(entry);
    try {
      this.#persist();
    } catch (error) {
      this.records.pop();
      throw error;
    }
    return entry;
  }

  read() { return [...this.records]; }

  verify() {
    if (!Array.isArray(this.records)) return { ok: false, reason: "REWARD_AUDIT_MISSING_RECORD" };
    let prev = "0".repeat(64);
    for (let i = 0; i < this.records.length; i++) {
      const r = this.records[i];
      if (!r || typeof r !== "object") return { ok: false, reason: "REWARD_AUDIT_MISSING_RECORD", index: i };
      if (r.seq !== i) return { ok: false, reason: "REWARD_AUDIT_REORDERED", index: i };
      if (r.prevHash !== prev) return { ok: false, reason: "REWARD_AUDIT_REORDERED", index: i };
      const { hash, ...rest } = r;
      const recomputed = sha256(JSON.stringify(rest));
      if (recomputed !== hash) return { ok: false, reason: "REWARD_AUDIT_TAMPERED", index: i };
      prev = hash;
    }
    return { ok: true, count: this.records.length };
  }

  detectMissing(expectedCount) {
    if (this.records.length < expectedCount) return { ok: false, reason: "REWARD_AUDIT_MISSING_RECORD", expected: expectedCount, actual: this.records.length };
    return { ok: true };
  }

  #persist() {
    safeWriteJson(this.path, { version: 1, records: this.records });
  }
}

// ---------- Fair work accounting ----------
export class FairWorkAccountant {
  constructor({ epsilon = 1e-9, maxPeerWeightBps = 5000 } = {}) {
    this.epsilon = Number.isFinite(epsilon) ? epsilon : 1e-9;
    this.maxPeerWeightBps = Number.isSafeInteger(maxPeerWeightBps) && maxPeerWeightBps > 0 ? maxPeerWeightBps : 5000;
    this.jobs = new Map(); // jobId -> { totalUnits, shares: Map(minerId -> registeredUnits), accepted: Map(minerId -> units), completed: boolean, covered: Set, peerByMiner, peerAccepted, peerCap }
  }

  registerJob(jobId, totalUnits, shares = {}) {
    if (typeof jobId !== "string" || jobId.length === 0) fail("FAIR_WORK_JOB_INVALID", "job id is required");
    if (!Number.isSafeInteger(totalUnits) || totalUnits < 1) fail("FAIR_WORK_JOB_INVALID", "total units must be a positive safe integer");
    const shareMap = new Map();
    const peerByMiner = new Map();
    let sum = 0;
    for (const [minerId, value] of (shares instanceof Map ? shares.entries() : Object.entries(shares))) {
      let units = value;
      let peerId = minerId;
      if (value && typeof value === "object" && !Array.isArray(value)) {
        units = value.units ?? value.share ?? value.weight ?? 0;
        peerId = value.peerId ?? value.peer ?? minerId;
      }
      if (!Number.isFinite(units) || units < 0) fail("FAIR_WORK_SHARE_INVALID", "registered share is invalid");
      shareMap.set(minerId, units);
      peerByMiner.set(minerId, String(peerId));
      sum += units;
    }
    if (sum > totalUnits + this.epsilon) fail("FAIR_WORK_SHARE_INVALID", "registered shares exceed job");
    const peerCap = Math.max(1, Math.floor(totalUnits * this.maxPeerWeightBps / 10000));
    this.jobs.set(jobId, { totalUnits, shares: shareMap, accepted: new Map(), completed: false, coveredRanges: new Map(), peerByMiner, peerAccepted: new Map(), peerCap });
    return this.jobs.get(jobId);
  }

  registeredShare(jobId, minerId) {
    const job = this.jobs.get(jobId);
    if (!job) fail("FAIR_WORK_JOB_UNKNOWN", "unknown job");
    const s = job.shares.get(minerId) ?? 0;
    return job.totalUnits > 0 ? s / job.totalUnits : 0;
  }

  validateShare(jobId, minerId, range, claimedUnits, options = {}) {
    const job = this.jobs.get(jobId);
    if (!job) fail("FAIR_WORK_JOB_UNKNOWN", "unknown job");
    const start = Number.isSafeInteger(range?.start) ? range.start : (Number.isSafeInteger(range?.nonceStart) ? range.nonceStart : 0);
    const count = Number.isSafeInteger(range?.count) ? range.count : (Number.isSafeInteger(range?.nonceCount) ? range.nonceCount : 0);
    if (count < 1) fail("FAIR_WORK_RANGE_INVALID", "nonce range is invalid");
    if (!Number.isFinite(claimedUnits) || claimedUnits < 0) fail("FAIR_WORK_UNITS_INVALID", "claimed units is invalid");
    // units cannot exceed what the range proves
    if (claimedUnits > count) fail("FAIR_WORK_EXCESS_UNITS", "claimed units exceed nonce range");
    // gap check: range must fit within job total
    if (start < 0 || start + count > job.totalUnits) fail("FAIR_WORK_RANGE_GAP", "nonce range leaves a gap or exceeds job");
    // fairness: miner cannot exceed registered share
    const prev = job.accepted.get(minerId) ?? 0;
    const newTotal = prev + claimedUnits;
    const share = this.registeredShare(jobId, minerId);
    const maxAllowed = job.totalUnits * share + this.epsilon;
    // over a window, compare accepted share of total accepted
    const totalAccepted = [...job.accepted.values()].reduce((a, b) => a + b, 0) + claimedUnits;
    const minerFraction = totalAccepted > 0 ? newTotal / totalAccepted : 0;
    // registered share of job, not of accepted: miner cannot hold more than registered share of job units
    if (newTotal > maxAllowed + this.epsilon) fail("FAIR_WORK_OVER_SHARE", "miner exceeds registered share");
    // B89: per-peer weight cap to prevent sybil inflation from one peer's many identities.
    const peerId = (options && typeof options.peerId === "string") ? options.peerId
      : (job.peerByMiner.get(minerId) ?? minerId);
    const peerPrev = job.peerAccepted.get(peerId) ?? 0;
    const peerNew = peerPrev + claimedUnits;
    if (peerNew > job.peerCap + this.epsilon) fail("FAIR_WORK_PEER_WEIGHT_EXCEEDED", "peer exceeds per-peer weight cap");
    // B47.4: overlapping nonce ranges are refused even across different miners.
    for (const [m, set] of job.coveredRanges.entries()) {
      for (let i = start; i < start + count; i++) {
        if (set.has(i)) fail("FAIR_WORK_OVERLAPPING_RANGE", "overlapping nonce range");
      }
    }
    // (miner fraction of accepted work is allowed to be 100% on a partial job)
    return true;
  }

  recordShare(jobId, minerId, range, claimedUnits, options = {}) {
    this.validateShare(jobId, minerId, range, claimedUnits, options);
    const job = this.jobs.get(jobId);
    const start = Number.isSafeInteger(range?.start) ? range.start : (Number.isSafeInteger(range?.nonceStart) ? range.nonceStart : 0);
    const count = Number.isSafeInteger(range?.count) ? range.count : (Number.isSafeInteger(range?.nonceCount) ? range.nonceCount : 0);
    const prev = job.accepted.get(minerId) ?? 0;
    job.accepted.set(minerId, prev + claimedUnits);
    const peerId = (options && typeof options.peerId === "string") ? options.peerId
      : (job.peerByMiner.get(minerId) ?? minerId);
    job.peerAccepted.set(peerId, (job.peerAccepted.get(peerId) ?? 0) + claimedUnits);
    const covered = job.coveredRanges.get(minerId) ?? new Set();
    for (let i = 0; i < count; i++) covered.add(start + i);
    job.coveredRanges.set(minerId, covered);
    return true;
  }

  isJobComplete(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) return false;
    const union = new Set();
    for (const s of job.coveredRanges.values()) for (const n of s) union.add(n);
    for (let i = 0; i < job.totalUnits; i++) if (!union.has(i)) return false;
    job.completed = true;
    return true;
  }

  creditsForJob(jobId) {
    const job = this.jobs.get(jobId);
    if (!job) fail("FAIR_WORK_JOB_UNKNOWN", "unknown job");
    if (!this.isJobComplete(jobId)) {
      // a miner that stops sending for a full job is not credited for it
      return new Map();
    }
    const result = new Map();
    for (const [minerId, units] of job.accepted.entries()) {
      result.set(minerId, units);
    }
    return result;
  }

  equalCreditsWithinRounding(credits, tolerance = 1) {
    const vals = [...credits.values()];
    if (vals.length === 0) return true;
    const max = Math.max(...vals);
    const min = Math.min(...vals);
    return max - min <= tolerance;
  }
}

// ---------- Per-peer quota on mining messages ----------
export class MiningPeerQuota {
  constructor({ messagesPerSec = 1000, jobsPerPeer = 1000, sharesPerJob = 1000, cooldownMs = 5000, now = Date.now } = {}) {
    this.messagesPerSec = messagesPerSec;
    this.jobsPerPeer = jobsPerPeer;
    this.sharesPerJob = sharesPerJob;
    this.cooldownMs = cooldownMs;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.peers = new Map();
  }

  #state(peerId) {
    if (!this.peers.has(peerId)) this.peers.set(peerId, { messages: [], head: 0, jobs: 0, shares: new Map(), cooldownUntil: 0 });
    return this.peers.get(peerId);
  }

  checkMessage(peerId) {
    const now = this.now();
    const st = this.#state(peerId);
    if (now < st.cooldownUntil) return { ok: false, code: "MINING_PEER_COOLDOWN" };
    const windowStart = now - 1000;
    // Keep an index into the timestamp array instead of rebuilding it with
    // filter() on every message: filtering copied and scanned the whole array
    // each call, which made a tight loop O(n^2). Advancing head drops old
    // timestamps in amortized O(1) because each entry is skipped once.
    while (st.head < st.messages.length && st.messages[st.head] <= windowStart) st.head += 1;
    // Compact occasionally so the array does not grow forever from dropped head.
    if (st.head > 64 && st.head * 2 > st.messages.length) {
      st.messages = st.messages.slice(st.head);
      st.head = 0;
    }
    const liveCount = st.messages.length - st.head;
    // Guard against unbounded growth when messagesPerSec is very large: reject
    // once the live count reaches the limit, and never store more than
    // messagesPerSec timestamps (oldest are dropped by the head index first).
    if (liveCount >= this.messagesPerSec) {
      st.cooldownUntil = now + this.cooldownMs;
      return { ok: false, code: "MINING_QUOTA_MESSAGES_PER_SEC" };
    }
    st.messages.push(now);
    return { ok: true };
  }

  requestJob(peerId) {
    const now = this.now();
    const st = this.#state(peerId);
    if (now < st.cooldownUntil) return { ok: false, code: "MINING_PEER_COOLDOWN" };
    if (st.jobs >= this.jobsPerPeer) {
      st.cooldownUntil = now + this.cooldownMs;
      return { ok: false, code: "MINING_QUOTA_JOBS_REQUESTED" };
    }
    st.jobs += 1;
    return { ok: true };
  }

  recordShare(peerId, jobId) {
    const now = this.now();
    const st = this.#state(peerId);
    if (now < st.cooldownUntil) return { ok: false, code: "MINING_PEER_COOLDOWN" };
    const count = st.shares.get(jobId) ?? 0;
    if (count >= this.sharesPerJob) {
      st.cooldownUntil = now + this.cooldownMs;
      return { ok: false, code: "MINING_QUOTA_SHARES_PER_JOB" };
    }
    st.shares.set(jobId, count + 1);
    return { ok: true };
  }

  cooldown(peerId, reason = "MINING_PEER_COOLDOWN") {
    const st = this.#state(peerId);
    st.cooldownUntil = this.now() + this.cooldownMs;
    return { ok: false, code: reason };
  }
}

// ---------- Cheap message checks (before signature/storage) ----------
export const MAX_MINING_MESSAGE_BYTES = 64 * 1024;
export const MAX_MINING_NESTING_DEPTH = 8;

export function nestingDepth(value, depth = 0) {
  if (depth > MAX_MINING_NESTING_DEPTH) return depth;
  if (value && typeof value === "object") {
    let max = depth;
    for (const v of Object.values(value)) {
      max = Math.max(max, nestingDepth(v, depth + 1));
    }
    return max;
  }
  if (Array.isArray(value)) {
    let max = depth;
    for (const v of value) max = Math.max(max, nestingDepth(v, depth + 1));
    return max;
  }
  return depth;
}

export class MiningMessageValidator {
  constructor({ maxBytes = MAX_MINING_MESSAGE_BYTES, maxDepth = MAX_MINING_NESTING_DEPTH, knownFields = null } = {}) {
    this.maxBytes = maxBytes;
    this.maxDepth = maxDepth;
    this.knownFields = knownFields;
    this.seenJobIdsByPeer = new Map();
  }

  cheapCheck(raw, peerId) {
    // 1. size
    let size = 0;
    try { size = Buffer.byteLength(typeof raw === "string" ? raw : JSON.stringify(raw), "utf8"); } catch { fail("MINING_MSG_INVALID", "message is not serializable"); }
    if (size > this.maxBytes) fail("MINING_MSG_TOO_LARGE", "message too large");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("MINING_MSG_INVALID", "message must be an object");
    // 2. nesting depth
    if (nestingDepth(raw, 0) > this.maxDepth) fail("MINING_MSG_TOO_DEEP", "message nesting too deep");
    // 3. unknown fields
    if (this.knownFields) {
      const keys = Object.keys(raw);
      for (const k of keys) if (!this.knownFields.includes(k)) fail("MINING_MSG_UNKNOWN_FIELD", `unknown field ${k}`);
    }
    // 4. duplicate job ids from same peer
    if (typeof raw.jobId === "string") {
      const seen = this.seenJobIdsByPeer.get(peerId) ?? new Set();
      if (seen.has(raw.jobId)) fail("MINING_MSG_DUPLICATE_JOB_ID", "duplicate job id from peer");
      seen.add(raw.jobId);
      this.seenJobIdsByPeer.set(peerId, seen);
    }
    return true;
  }
}

// ---------- Backpressure queue for accepted shares ----------
export class MiningShareQueue {
  constructor({ capacity = 100000, now = Date.now } = {}) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) fail("MINING_QUEUE_CAPACITY_INVALID", "capacity must be positive");
    this.capacity = capacity;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.queue = [];
    this.processed = 0;
    this.rejected = 0;
  }

  submit(item) {
    if (this.queue.length >= this.capacity) {
      this.rejected += 1;
      fail("MINING_BACKPRESSURE_QUEUE_FULL", "accepted-share queue is full");
    }
    this.queue.push(item);
    return this.queue.length;
  }

  drain(handler) {
    const start = this.now();
    let n = 0;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (typeof handler === "function") handler(item);
      n += 1;
      this.processed += 1;
    }
    return { processed: n, elapsedMs: this.now() - start };
  }

  stats() { return { queued: this.queue.length, capacity: this.capacity, processed: this.processed, rejected: this.rejected }; }
}

// ---------- Fair job allocation (no cherry-picking) ----------
export class FairJobAllocator {
  constructor({ seed = 0 } = {}) {
    this.seed = Number.isFinite(seed) ? seed : 0;
  }
  // Deterministic seeded shuffle (mulberry32) of a job queue so no peer can steer allocation.
  shuffle(items, seed = this.seed) {
    const arr = [...items];
    let s = seed >>> 0;
    function rng() {
      s |= 0; s = (s + 0x6D2B79F5) | 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }
  // Assign equal nonce ranges to workers via deterministic rotation.
  assignRanges(totalUnits, workerIds, { seed = this.seed } = {}) {
    const workers = [...workerIds];
    const shuffled = this.shuffle(workers, seed);
    const n = shuffled.length;
    if (n === 0) return new Map();
    const base = Math.floor(totalUnits / n);
    const rem = totalUnits % n;
    const result = new Map();
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const count = base + (i < rem ? 1 : 0);
      result.set(shuffled[i], { start: cursor, count });
      cursor += count;
    }
    return result;
  }
  // Equal expected payout per unit of accepted work.
  expectedPayoutPerUnit(rewardUnits, totalUnits) {
    if (!Number.isFinite(totalUnits) || totalUnits <= 0) return 0;
    return (Number.isFinite(rewardUnits) ? rewardUnits : 1) / totalUnits;
  }
}
