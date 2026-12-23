// Work distribution for P2P mining. Relays validated announcements to a bounded
// rotating peer subset. Idempotent delivery. Stale jobs rejected. No coordinator.

import * as msgs from "./p2p-mining-messages.js";

export class MiningDistributionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningDistributionError";
    this.code = code;
  }
}
const fail = (code, message) => { throw new MiningDistributionError(code, message); };

export const DEFAULT_FANOUT = 4;
export const DEFAULT_PEER_POOL = 64;

export class MiningDistributor {
  constructor({ fanout = DEFAULT_FANOUT, peerPoolSize = DEFAULT_PEER_POOL } = {}) {
    if (!Number.isSafeInteger(fanout) || fanout < 1 || fanout > 64) fail("MINING_DIST_CONFIG_INVALID", "Invalid fanout.");
    if (!Number.isSafeInteger(peerPoolSize) || peerPoolSize < 1) fail("MINING_DIST_CONFIG_INVALID", "Invalid peer pool size.");
    this.fanout = fanout;
    this.peerPoolSize = peerPoolSize;
    this.peers = new Set();
    this.rotationIndex = 0;
    this.delivered = new Map();
    this.jobs = new Map();
  }

  addPeer(peerId) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_DIST_PEER_INVALID", "Invalid peer.");
    if (this.peers.size >= this.peerPoolSize) {
      const first = this.peers.values().next().value;
      this.peers.delete(first);
    }
    this.peers.add(peerId);
    return true;
  }

  removePeer(peerId) {
    this.peers.delete(peerId);
    return true;
  }

  selectTargets(exclude = new Set()) {
    const list = [...this.peers].filter((p) => !exclude.has(p));
    if (list.length === 0) return [];
    const start = this.rotationIndex % list.length;
    const out = [];
    for (let i = 0; i < Math.min(this.fanout, list.length); i++) {
      out.push(list[(start + i) % list.length]);
    }
    this.rotationIndex = (this.rotationIndex + this.fanout) % Math.max(1, list.length);
    return out;
  }

  announce(msg, { originPeerId = null } = {}) {
    if (!msg || typeof msg !== "object") fail("MINING_DIST_MSG_INVALID", "Invalid message.");
    if (msg.type !== "WORK_ANNOUNCE") fail("MINING_DIST_MSG_TYPE_INVALID", "Expected WORK_ANNOUNCE.");
    if (msg.hopCount > msgs.MAX_HOP_COUNT) fail("MINING_DIST_HOP_EXCEEDED", "Hop count exceeded.");
    const deliveredSet = this.delivered.get(msg.messageId);
    if (deliveredSet && deliveredSet.size > 0) {
      return { targets: [], duplicate: true };
    }
    this.jobs.set(msg.jobId, msg);
    const exclude = new Set();
    if (originPeerId) exclude.add(originPeerId);
    const targets = this.selectTargets(exclude);
    const s = new Set(targets);
    this.delivered.set(msg.messageId, s);
    return { targets, duplicate: false };
  }

  relay(msg, originPeerId) {
    if (msg.hopCount >= msgs.MAX_HOP_COUNT) {
      return { targets: [], stopped: true };
    }
    const next = msgs.incrementHop(msg);
    return this.announce(next, { originPeerId });
  }

  isStaleJob(jobId, currentTipHeight, currentParentHash) {
    const msg = this.jobs.get(jobId);
    if (!msg) return true;
    if (msg.height < currentTipHeight) return true;
    if (msg.height === currentTipHeight && msg.parentHash !== currentParentHash) return true;
    return false;
  }

  recordSolution(submissionId) {
    if (typeof submissionId !== "string") fail("MINING_DIST_SUBMISSION_INVALID", "Invalid submission ID.");
    if (this.delivered.has(`sol:${submissionId}`)) return false;
    this.delivered.set(`sol:${submissionId}`, new Set());
    return true;
  }

  stats() {
    return Object.freeze({
      peers: this.peers.size,
      jobs: this.jobs.size,
      deliveredMessages: this.delivered.size,
    });
  }
}