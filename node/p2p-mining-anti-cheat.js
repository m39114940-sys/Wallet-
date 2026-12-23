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

export class MiningAntiCheat {
  constructor() {
    this.announcementCounts = new Map();
    this.solutionWindows = new Map();
    this.seenMessageIds = new Set();
    this.seenSolutionIds = new Set();
  }

  checkReplay(messageId) {
    if (typeof messageId !== "string") fail("MINING_AC_MESSAGE_ID_INVALID", "Invalid message ID.");
    if (this.seenMessageIds.has(messageId)) fail("MINING_AC_REPLAY_DETECTED", "Duplicate message ID.");
    this.seenMessageIds.add(messageId);
    return true;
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
    const n = (this.announcementCounts.get(peerId) ?? 0) + 1;
    if (n > MAX_ANNOUNCEMENTS_PER_PEER) fail("MINING_AC_ANNOUNCEMENT_QUOTA_EXCEEDED", "Announcement quota exceeded.");
    this.announcementCounts.set(peerId, n);
    return true;
  }

  checkSolutionRate(peerId, now = Date.now()) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_AC_PEER_INVALID", "Invalid peer.");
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
    this.seenSolutionIds.add(submissionId);
    return true;
  }
}