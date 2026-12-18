// Bounded, per-peer broker between a peer transport and the mining job registry.
//
// The transport itself (a P2P message, an HTTP endpoint, a local provider) is deliberately not
// defined here. This module is the layer any such transport must sit behind, because it is where
// the abuse controls live: every job is bound to the peer it was issued to, in-flight work is
// bounded per peer and overall, submissions are rate limited per peer, and an unknown or foreign
// peer is refused instead of being queued. Proof-of-work validation, stale rejection and durable
// single-use acceptance stay in the registry, which the broker calls after its own checks.
//
// A miner reaching this broker still holds no validator identity: nothing here returns a key,
// a vote, a proposal or a signature, and the broker never decides which miner wins.
import { MiningJobError } from "./mining-job-contract.js";

export const MINING_BROKER_LIMITS = Object.freeze({
  maxPeers: 64,
  maxJobsPerPeer: 8,
  maxJobsTotal: 256,
  maxSubmissionsPerWindow: 30,
  windowMs: 10_000,
});

const PEER_ID = /^[A-Za-z0-9:._-]{1,128}$/;
const HASH = /^[0-9a-f]{64}$/;

function refuse(code, message) {
  throw new MiningJobError(code, message);
}

function boundedInteger(value, maximum) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    refuse("MINING_BROKER_LIMIT_INVALID", "Mining broker limit is outside the allowed bounds.");
  }
  return value;
}

export class MiningJobBroker {
  constructor({
    registry,
    maxPeers = MINING_BROKER_LIMITS.maxPeers,
    maxJobsPerPeer = MINING_BROKER_LIMITS.maxJobsPerPeer,
    maxJobsTotal = MINING_BROKER_LIMITS.maxJobsTotal,
    maxSubmissionsPerWindow = MINING_BROKER_LIMITS.maxSubmissionsPerWindow,
    windowMs = MINING_BROKER_LIMITS.windowMs,
  } = {}) {
    if (registry === null || typeof registry !== "object" ||
        typeof registry.register !== "function" ||
        typeof registry.accept !== "function" ||
        typeof registry.prune !== "function" ||
        typeof registry.hasActiveJob !== "function") {
      refuse("MINING_BROKER_REGISTRY_INVALID", "Mining broker requires the job registry contract.");
    }
    this.registry = registry;
    this.maxPeers = boundedInteger(maxPeers, MINING_BROKER_LIMITS.maxPeers);
    this.maxJobsPerPeer = boundedInteger(maxJobsPerPeer, MINING_BROKER_LIMITS.maxJobsPerPeer);
    this.maxJobsTotal = boundedInteger(maxJobsTotal, MINING_BROKER_LIMITS.maxJobsTotal);
    this.maxSubmissionsPerWindow = boundedInteger(maxSubmissionsPerWindow, MINING_BROKER_LIMITS.maxSubmissionsPerWindow);
    this.windowMs = boundedInteger(windowMs, MINING_BROKER_LIMITS.windowMs);
    this.peers = new Map();
    this.owners = new Map();
  }

  assertPeer(peerId) {
    if (typeof peerId !== "string" || !PEER_ID.test(peerId)) {
      refuse("MINING_BROKER_PEER_INVALID", "Mining peer identity is malformed.");
    }
    return peerId;
  }

  entry(peerId, now) {
    let peer = this.peers.get(peerId);
    if (peer) return peer;
    if (this.peers.size >= this.maxPeers) {
      refuse("MINING_BROKER_BACKPRESSURE", "Mining broker is serving the maximum number of peers.");
    }
    peer = { jobs: new Set(), windowStart: now, submissions: 0 };
    this.peers.set(peerId, peer);
    return peer;
  }

  // Fixed window, spent before validation, so a flood of invalid submissions is limited too.
  spendSubmission(peer, now) {
    if (now - peer.windowStart >= this.windowMs) {
      peer.windowStart = now;
      peer.submissions = 0;
    }
    if (peer.submissions >= this.maxSubmissionsPerWindow) {
      refuse("MINING_BROKER_RATE_LIMITED", "Mining submission rate limit reached for this peer.");
    }
    peer.submissions += 1;
  }

  prune({ now = Date.now(), currentTip = null } = {}) {
    if (!Number.isSafeInteger(now) || now < 0) {
      refuse("MINING_BROKER_CLOCK_INVALID", "Mining broker clock is invalid.");
    }
    this.registry.prune({ now, currentTip });
    for (const [jobId, owner] of this.owners) {
      // Registry pruning also removes jobs made stale by a tip change. Release the
      // matching broker reservation immediately rather than pinning peer/global
      // capacity until the original expiry time.
      if (owner.expiresAt <= now || !this.registry.hasActiveJob(jobId)) {
        this.owners.delete(jobId);
        this.peers.get(owner.peerId)?.jobs.delete(jobId);
      }
    }
    for (const [peerId, peer] of this.peers) {
      if (peer.jobs.size === 0 && now - peer.windowStart >= this.windowMs) this.peers.delete(peerId);
    }
  }

  // Registers a job on behalf of one peer and returns the frozen job the registry produced.
  issue(peerId, job, { now = Date.now() } = {}) {
    this.assertPeer(peerId);
    if (!Number.isSafeInteger(now) || now < 0) {
      refuse("MINING_BROKER_CLOCK_INVALID", "Mining broker clock is invalid.");
    }
    this.prune({ now });
    const peer = this.entry(peerId, now);
    if (peer.jobs.size >= this.maxJobsPerPeer) {
      refuse("MINING_BROKER_BACKPRESSURE", "This peer already holds the maximum number of mining jobs.");
    }
    if (this.owners.size >= this.maxJobsTotal) {
      refuse("MINING_BROKER_BACKPRESSURE", "Mining broker holds the maximum number of jobs.");
    }
    const registered = this.registry.register(job, { now });
    peer.jobs.add(registered.jobId);
    this.owners.set(registered.jobId, { peerId, expiresAt: registered.expiresAt });
    return registered;
  }

  // An unknown job and a job issued to a different peer return the same error, so the broker
  // never confirms to one peer that another peer holds a job.
  submit(peerId, { jobId, nonce, config, currentTip, expectedTarget, now = Date.now() } = {}) {
    this.assertPeer(peerId);
    if (typeof jobId !== "string" || !HASH.test(jobId) ||
        !Number.isSafeInteger(nonce) || nonce < 0 ||
        !Number.isSafeInteger(now) || now < 0) {
      refuse("MINING_BROKER_SUBMISSION_INVALID", "Mining submission envelope is malformed.");
    }
    this.prune({ now, currentTip });
    const owner = this.owners.get(jobId);
    if (!owner || owner.peerId !== peerId) {
      refuse("MINING_BROKER_JOB_UNKNOWN", "Mining job is not active for this peer.");
    }
    const peer = this.peers.get(peerId);
    if (!peer) refuse("MINING_BROKER_JOB_UNKNOWN", "Mining job is not active for this peer.");
    this.spendSubmission(peer, now);
    const result = this.registry.accept({ jobId, nonce, config, currentTip, expectedTarget, now });
    this.release(jobId);
    return result;
  }

  release(jobId) {
    const owner = this.owners.get(jobId);
    if (!owner) return;
    this.owners.delete(jobId);
    this.peers.get(owner.peerId)?.jobs.delete(jobId);
  }

  stats() {
    return Object.freeze({
      peers: this.peers.size,
      jobs: this.owners.size,
      limits: Object.freeze({
        maxPeers: this.maxPeers,
        maxJobsPerPeer: this.maxJobsPerPeer,
        maxJobsTotal: this.maxJobsTotal,
        maxSubmissionsPerWindow: this.maxSubmissionsPerWindow,
        windowMs: this.windowMs,
      }),
    });
  }
}
