// Anti-cheat for P2P mining. Detects target tampering, parent mismatch,
// hop-count abuse, expired messages, sender spoofing, conflicting chain context.
// Fail-closed. No validator/proposer authority granted.

import * as msgs from "./p2p-mining-messages.js";

export class MiningAntiCheatError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningAntiCheatError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new MiningAntiCheatError(code, message); };

export const MAX_ANNOUNCEMENTS_PER_PEER = 16;
export const MAX_SOLUTIONS_PER_PEER_PER_WINDOW = 8;
export const SOLUTION_WINDOW_MS = 10_000;
// B122: bounded state so a flood cannot exhaust node memory, plus per-peer nonce/unit caps.
export const MAX_ANTICHEAT_TRACKED_ENTRIES = 100_000;
export const MAX_ANTICHEAT_PEERS = 10_000;
export const MAX_NONCES_PER_PEER_PER_JOB = 64;
export const MAX_UNITS_PER_PEER_PER_JOB = 64;

export class MiningAntiCheat {
  constructor({ maxTrackedEntries = MAX_ANTICHEAT_TRACKED_ENTRIES, maxPeers = MAX_ANTICHEAT_PEERS, maxNoncesPerPeerPerJob = MAX_NONCES_PER_PEER_PER_JOB, maxUnitsPerPeerPerJob = MAX_UNITS_PER_PEER_PER_JOB } = {}) {
    this.maxTrackedEntries = maxTrackedEntries;
    this.maxPeers = maxPeers;
    this.maxNoncesPerPeerPerJob = maxNoncesPerPeerPerJob;
    this.maxUnitsPerPeerPerJob = maxUnitsPerPeerPerJob;
    this.announcementCounts = new Map();
    this.solutionWindows = new Map();
    this.seenMessageIds = new Set();
    this.seenSolutionIds = new Set();
    this.noncesByPeerJob = new Map(); // `${peerId}:${jobId}` -> Set<nonce>
    this.unitsByPeerJob = new Map(); // `${peerId}:${jobId}` -> total proven units
  }

  #trackPeer(map, peerId) {
    if (!map.has(peerId) && map.size >= this.maxPeers) {
      fail("MINING_AC_PEER_LIMIT", "Anti-cheat peer table is full.");
    }
  }

  #trackSet(set, value, code) {
    if (!set.has(value) && set.size >= this.maxTrackedEntries) {
      fail(code, "Anti-cheat replay table is full.");
    }
  }

  checkReplay(messageId) {
    if (typeof messageId !== "string") fail("MINING_AC_MESSAGE_ID_INVALID", "Invalid message ID.");
    if (this.seenMessageIds.has(messageId)) fail("MINING_AC_REPLAY_DETECTED", "Duplicate message ID.");
    this.#trackSet(this.seenMessageIds, messageId, "MINING_AC_CAPACITY_EXCEEDED");
    this.seenMessageIds.add(messageId);
    return true;
  }

  // B122: a share must be signed by the expected peer key, not just by any key.
  checkShareKey(expectedPublicKey, sharePublicKey) {
    if (typeof expectedPublicKey !== "string" || !/^[0-9a-f]{64}$/i.test(expectedPublicKey)) {
      fail("MINING_AC_PEER_KEY_MISSING", "Expected peer key is unknown.");
    }
    if (typeof sharePublicKey !== "string" || sharePublicKey.toLowerCase() !== expectedPublicKey.toLowerCase()) {
      fail("MINING_AC_WRONG_KEY", "Share was signed by a key that is not the peer key.");
    }
    return true;
  }

  // B122: one nonce is counted once per peer and job, with a hard per-peer cap.
  checkNonce(peerId, jobId, nonce) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_AC_PEER_INVALID", "Invalid peer.");
    if (typeof jobId !== "string" || jobId.length === 0) fail("MINING_AC_JOB_INVALID", "Invalid job.");
    if (!Number.isSafeInteger(nonce) || nonce < 0) fail("MINING_AC_NONCE_INVALID", "Invalid nonce.");
    const key = `${peerId}:${jobId}`;
    this.#trackPeer(this.noncesByPeerJob, key);
    let set = this.noncesByPeerJob.get(key);
    if (!set) { set = new Set(); this.noncesByPeerJob.set(key, set); }
    if (set.has(nonce)) fail("MINING_AC_NONCE_REPLAY", "Nonce already submitted for this job.");
    if (set.size >= this.maxNoncesPerPeerPerJob) fail("MINING_AC_NONCE_LIMIT", "Peer nonce cap reached for this job.");
    set.add(nonce);
    return true;
  }

  // B122: credit cannot exceed the work proven by the share, and is capped per peer.
  checkUnitClaim(peerId, jobId, claimedUnits, provenUnits) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_AC_PEER_INVALID", "Invalid peer.");
    if (typeof jobId !== "string" || jobId.length === 0) fail("MINING_AC_JOB_INVALID", "Invalid job.");
    if (!Number.isSafeInteger(claimedUnits) || claimedUnits < 0) fail("MINING_AC_UNITS_INVALID", "Invalid claimed units.");
    if (!Number.isSafeInteger(provenUnits) || provenUnits < 0 || claimedUnits > provenUnits) {
      fail("MINING_AC_UNIT_CLAIM_EXCEEDED", "Claimed units exceed proven work.");
    }
    const key = `${peerId}:${jobId}`;
    this.#trackPeer(this.unitsByPeerJob, key);
    const total = (this.unitsByPeerJob.get(key) ?? 0) + provenUnits;
    if (total > this.maxUnitsPerPeerPerJob) fail("MINING_AC_UNIT_LIMIT", "Peer unit cap reached for this job.");
    this.unitsByPeerJob.set(key, total);
    return { ok: true, units: provenUnits };
  }

  verifyAnnouncement(msg, { chainId, genesisHash, height, parentHash, target, merkleRoot }) {
    if (msg.chainId !== chainId) fail("MINING_AC_WRONG_CHAIN", "Chain ID mismatch.");
    if (msg.genesisHash !== genesisHash) fail("MINING_AC_WRONG_GENESIS", "Genesis hash mismatch.");
    if (msg.height !== height) fail("MINING_AC_HEIGHT_MISMATCH", "Announced height mismatch.");
    if (msg.parentHash !== parentHash) fail("MINING_AC_PARENT_MISMATCH", "Announced parent mismatch.");
    if (msg.merkleRoot !== merkleRoot) fail("MINING_AC_MERKLE_MISMATCH", "Announced merkle root mismatch.");
    if (msg.target !== target) fail("MINING_AC_TARGET_TAMPERED", "Announced target tampered.");
    return true;
  }

  checkHopCount(msg) {
    if (typeof msg?.hopCount !== "number" || msg.hopCount < 0 || msg.hopCount > msgs.MAX_HOP_COUNT) {
      fail("MINING_AC_HOP_EXCEEDED", "Hop count out of bounds.");
    }
    return true;
  }

  checkAnnouncementQuota(peerId) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_AC_PEER_INVALID", "Invalid peer.");
    this.#trackPeer(this.announcementCounts, peerId);
    const n = (this.announcementCounts.get(peerId) ?? 0) + 1;
    if (n > MAX_ANNOUNCEMENTS_PER_PEER) fail("MINING_AC_ANNOUNCEMENT_QUOTA_EXCEEDED", "Announcement quota exceeded.");
    this.announcementCounts.set(peerId, n);
    return true;
  }

  checkSolutionRate(peerId, now = Date.now()) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_AC_PEER_INVALID", "Invalid peer.");
    this.#trackPeer(this.solutionWindows, peerId);
    let w = this.solutionWindows.get(peerId);
    if (!w || now - w.start >= SOLUTION_WINDOW_MS) {
      w = { start: now, count: 0 };
    }
    if (w.count >= MAX_SOLUTIONS_PER_PEER_PER_WINDOW) fail("MINING_AC_SOLUTION_RATE_EXCEEDED", "Solution rate exceeded.");
    w.count += 1;
    this.solutionWindows.set(peerId, w);
    return true;
  }

  detectConflict(local, remote) {
    if (!local || !remote) return false;
    if (local.chainId !== remote.chainId) return true;
    if (local.genesisHash !== remote.genesisHash) return true;
    if (local.height !== remote.height && Math.abs(local.height - remote.height) > 0) {
      if (local.parentHash !== remote.parentHash) return true;
    }
    if (local.target !== remote.target) return true;
    if (local.parentHash !== remote.parentHash) return true;
    return false;
  }

  checkSolutionDuplicate(submissionId) {
    if (typeof submissionId !== "string") fail("MINING_AC_SUBMISSION_ID_INVALID", "Invalid submission ID.");
    if (this.seenSolutionIds.has(submissionId)) fail("MINING_AC_DUPLICATE_SOLUTION", "Duplicate solution.");
    this.#trackSet(this.seenSolutionIds, submissionId, "MINING_AC_CAPACITY_EXCEEDED");
    this.seenSolutionIds.add(submissionId);
    return true;
  }
}
// Anti-Sybil identity binding (recorded, never a substitute for PoW).
export class MiningIdentityRegistry {
  constructor() {
    this.byMiner = new Map();
    this.byKey = new Map();
  }
  register(minerId, publicKey) {
    if (typeof minerId !== "string" || minerId.length === 0) throw new Error("MINING_IDENTITY_INVALID");
    if (typeof publicKey !== "string" || publicKey.length === 0) throw new Error("MINING_IDENTITY_KEY_INVALID");
    const owner = this.byKey.get(publicKey);
    if (owner && owner !== minerId) throw new Error("MINING_SYBIL_IDENTITY_REUSED");
    this.byMiner.set(minerId, publicKey);
    this.byKey.set(publicKey, minerId);
    return { ok: true };
  }
  minerForKey(publicKey) { return this.byKey.get(publicKey) ?? null; }
  keyForMiner(minerId) { return this.byMiner.get(minerId) ?? null; }
  isSybil(minerId, publicKey) {
    const owner = this.byKey.get(publicKey);
    return !!owner && owner !== minerId;
  }
}

export class SybilGuard extends MiningIdentityRegistry {}

export class ConnectionChurnLimiter {
  constructor({ maxConnectionsPerWindow = 10, windowMs = 60_000, now = Date.now } = {}) {
    this.max = maxConnectionsPerWindow;
    this.windowMs = windowMs;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.events = new Map();
  }
  record(peerId) {
    const now = this.now();
    if (!this.events.has(peerId)) this.events.set(peerId, []);
    const arr = this.events.get(peerId);
    const cutoff = now - this.windowMs;
    while (arr.length && arr[0] < cutoff) arr.shift();
    if (arr.length >= this.max) return { ok: false, code: "MINING_CONNECTION_CHURN_LIMIT" };
    arr.push(now);
    return { ok: true, count: arr.length };
  }
}

export class ReputationLedger {
  constructor() { this.scores = new Map(); }
  record(minerId, delta, reason = null) {
    if (!this.scores.has(minerId)) this.scores.set(minerId, { score: 0, events: [] });
    const r = this.scores.get(minerId);
    const d = Number.isFinite(delta) ? delta : 0;
    r.score += d;
    r.events.push({ delta: d, reason, at: Date.now() });
    this.scores.set(minerId, r);
    return { ...r };
  }
  score(minerId) { return this.scores.get(minerId)?.score ?? 0; }
  // Reputation never replaces PoW; this method is informational only.
  canBypassPoW() { return false; }
}
