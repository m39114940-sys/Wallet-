// Hybrid-encrypted peer/mining transport built on node/hybrid-message-channel.js.
// Adds handshake/key-rotation, downgrade rejection, size/rate/concurrency limits and counters.
import { sealChannelMessage, openChannelMessage, channelPacketToBase64, channelPacketFromBase64, HYBRID_CHANNEL_SUITE, HYBRID_CHANNEL_VERSION } from "./hybrid-message-channel.js";
import { HybridChannelError } from "./hybrid-message-channel.js";
import { consumeToken } from "./p2p-abuse-limits.js";

export const HYBRID_TRANSPORT_SUITE = HYBRID_CHANNEL_SUITE;
export const HYBRID_TRANSPORT_VERSION = HYBRID_CHANNEL_VERSION;

export class HybridTransportError extends Error {
  constructor(code, message) { super(message); this.name = "HybridTransportError"; this.code = code; }
}

function nowMs(now) { return typeof now === "function" ? now() : Date.now(); }

export class HybridPeerTransport {
  constructor(options = {}) {
    const o = options ?? {};
    if (typeof o.localSecret !== "object" || o.localSecret === null) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_SECRET", "localSecret required");
    if (typeof o.localKeys !== "object" || o.localKeys === null) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_KEYS", "localKeys required");
    this.localSecret = o.localSecret;
    this.localKeys = o.localKeys;
    this.suite = o.suite ?? HYBRID_TRANSPORT_SUITE;
    this.maxEnvelopeBytes = Number.isSafeInteger(o.maxEnvelopeBytes) && o.maxEnvelopeBytes > 0 ? o.maxEnvelopeBytes : 65536;
    this.ratePerSec = Number.isSafeInteger(o.ratePerSec) && o.ratePerSec > 0 ? o.ratePerSec : 20;
    this.rateBurst = Number.isSafeInteger(o.rateBurst) && o.rateBurst > 0 ? o.rateBurst : 40;
    this.maxConcurrentJobsPerMiner = Number.isSafeInteger(o.maxConcurrentJobsPerMiner) && o.maxConcurrentJobsPerMiner > 0 ? o.maxConcurrentJobsPerMiner : 4;
    this.now = typeof o.now === "function" ? o.now : () => Date.now();
    this.peers = new Map();
    this.minerJobs = new Map(); // minerId -> Set of active jobIds
    this.jobs = new Map(); // jobId -> { minerId, expiresAt, used }
    this.buckets = new Map(); // peerId -> token bucket
    this.counters = {
      handshakes: 0,
      keyRotations: 0,
      rejectedSuite: 0,
      rejectedVersion: 0,
      oversizedEnvelope: 0,
      rateLimited: 0,
      replayedShare: 0,
      expiredLease: 0,
      downgradeRejected: 0,
      unknownSuite: 0,
      jobsIssued: 0,
      sharesAccepted: 0,
      sharesRejected: 0,
    };
  }

  // Handshake: store peer public keys; rotate if changed.
  handshake(peerId, peerKeys) {
    if (typeof peerId !== "string" || peerId.length === 0) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_PEER", "bad peer id");
    if (!peerKeys || typeof peerKeys !== "object") throw new HybridTransportError("HYBRID_TRANSPORT_BAD_KEYS", "bad peer keys");
    if (peerKeys.suite && peerKeys.suite !== this.suite) {
      this.counters.unknownSuite += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_SUITE_MISMATCH", "unknown suite");
    }
    const existing = this.peers.get(peerId);
    const keys = { x25519PublicKey: peerKeys.x25519PublicKey, mlkemPublicKey: peerKeys.mlkemPublicKey };
    if (existing && (existing.keys.x25519PublicKey !== keys.x25519PublicKey || existing.keys.mlkemPublicKey !== keys.mlkemPublicKey)) {
      this.counters.keyRotations += 1;
    }
    this.peers.set(peerId, { keys, since: nowMs(this.now) });
    this.counters.handshakes += 1;
    return { ok: true, rotated: !!existing };
  }

  #rateOk(peerId) {
    const bucket = this.buckets.get(peerId);
    const res = consumeToken(bucket, this.ratePerSec, this.rateBurst, nowMs(this.now));
    this.buckets.set(peerId, res.bucket);
    if (!res.allowed) { this.counters.rateLimited += 1; return false; }
    return true;
  }

  #sizeOk(packet) {
    const bytes = Buffer.byteLength(JSON.stringify(packet ?? {}), "utf8");
    if (bytes > this.maxEnvelopeBytes) { this.counters.oversizedEnvelope += 1; return false; }
    return true;
  }

  seal(peerId, plaintext, aad = {}) {
    const peer = this.peers.get(peerId);
    if (!peer) throw new HybridTransportError("HYBRID_TRANSPORT_UNKNOWN_PEER", "peer not handshaked");
    const packet = sealChannelMessage(peer.keys, plaintext, { ...aad, suite: this.suite });
    if (packet.suite !== this.suite) { this.counters.downgradeRejected += 1; throw new HybridTransportError("HYBRID_TRANSPORT_DOWNGRADE", "downgrade rejected"); }
    if (!this.#sizeOk(packet)) throw new HybridTransportError("HYBRID_TRANSPORT_TOO_LARGE", "envelope too large");
    if (!this.#rateOk(peerId)) throw new HybridTransportError("HYBRID_TRANSPORT_RATE_LIMITED", "rate limited");
    return packet;
  }

  open(peerId, packet, aad = {}) {
    if (!packet || typeof packet !== "object") throw new HybridTransportError("HYBRID_TRANSPORT_BAD_PACKET", "bad packet");
    if (packet.suite && packet.suite !== this.suite) {
      // downgrade or unknown suite
      if (packet.suite === "plain" || packet.suite === "none") this.counters.downgradeRejected += 1;
      else this.counters.unknownSuite += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_SUITE_MISMATCH", "suite mismatch");
    }
    if (packet.version && packet.version !== HYBRID_TRANSPORT_VERSION) {
      this.counters.rejectedVersion += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_VERSION_MISMATCH", "version mismatch");
    }
    if (!this.#sizeOk(packet)) throw new HybridTransportError("HYBRID_TRANSPORT_TOO_LARGE", "envelope too large");
    if (!this.#rateOk(peerId ?? "unknown")) throw new HybridTransportError("HYBRID_TRANSPORT_RATE_LIMITED", "rate limited");
    try {
      const pt = openChannelMessage(this.localSecret, packet, { ...aad, suite: this.suite });
      return pt;
    } catch (e) {
      if (e && e.code === "HYBRID_CHANNEL_SUITE_MISMATCH") { this.counters.rejectedSuite += 1; }
      throw e;
    }
  }

  // Mining job protocol
  issueJob(minerId, jobSpec) {
    if (typeof minerId !== "string" || minerId.length === 0) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_MINER", "bad miner");
    const active = this.minerJobs.get(minerId) ?? new Set();
    if (active.size >= this.maxConcurrentJobsPerMiner) {
      throw new HybridTransportError("HYBRID_TRANSPORT_TOO_MANY_JOBS", "too many concurrent jobs");
    }
    const jobId = (jobSpec && jobSpec.jobId) || (Math.random().toString(16).slice(2) + Date.now().toString(16));
    const expiresAt = (jobSpec && Number.isFinite(jobSpec.expiresAt)) ? jobSpec.expiresAt : (nowMs(this.now) + 30000);
    const job = { jobId, minerId, issuedAt: nowMs(this.now), expiresAt, used: false, ...jobSpec, jobId };
    this.jobs.set(jobId, job);
    active.add(jobId);
    this.minerJobs.set(minerId, active);
    this.counters.jobsIssued += 1;
    return job;
  }

  submitShare(minerId, jobId, nonce) {
    const job = this.jobs.get(jobId);
    if (!job || job.minerId !== minerId) {
      this.counters.sharesRejected += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_UNKNOWN_JOB", "unknown job");
    }
    if (job.used) {
      this.counters.replayedShare += 1;
      this.counters.sharesRejected += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_REPLAYED_SHARE", "replayed share");
    }
    if (nowMs(this.now) > job.expiresAt) {
      this.counters.expiredLease += 1;
      this.counters.sharesRejected += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_EXPIRED_LEASE", "expired lease");
    }
    job.used = true;
    const active = this.minerJobs.get(minerId);
    if (active) active.delete(jobId);
    this.counters.sharesAccepted += 1;
    return { accepted: true, jobId, nonce };
  }

  stats() { return { peers: this.peers.size, jobs: this.jobs.size, counters: { ...this.counters } }; }
}

// Alias name for peer transport
export class HybridTransport extends HybridPeerTransport {}

// Re-export channel helpers
export { sealChannelMessage, openChannelMessage, channelPacketToBase64, channelPacketFromBase64 };