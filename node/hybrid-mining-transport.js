// Hybrid-encrypted peer/mining transport built on node/hybrid-message-channel.js.
// Adds handshake/key-rotation, downgrade rejection, size/rate/concurrency limits and counters.
import { sealChannelMessage, openChannelMessage, channelPacketToBase64, channelPacketFromBase64, HYBRID_CHANNEL_SUITE, HYBRID_CHANNEL_VERSION } from "./hybrid-message-channel.js";
import { HybridChannelError } from "./hybrid-message-channel.js";
import { consumeToken } from "./p2p-abuse-limits.js";
import { createPublicKey, verify as verifyEd25519 } from "node:crypto";

export const HYBRID_TRANSPORT_SUITE = HYBRID_CHANNEL_SUITE;
export const HYBRID_TRANSPORT_VERSION = HYBRID_CHANNEL_VERSION;

export class HybridTransportError extends Error {
  constructor(code, message) { super(message); this.name = "HybridTransportError"; this.code = code; }
}

function nowMs(now) { return typeof now === "function" ? now() : Date.now(); }

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function toHex(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return /^[0-9a-f]+$/i.test(value.trim()) ? value.trim() : null;
  if (Buffer.isBuffer(value)) return value.toString("hex");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (typeof value === "object" && typeof value.toString === "function" && value.type === "Buffer") {
    try { return Buffer.from(value.data ?? value).toString("hex"); } catch { return null; }
  }
  return null;
}

function publicKeyHexOf(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (typeof value === "object") {
    if (typeof value.publicKey === "string") return value.publicKey.trim();
    if (value.publicKey && (Buffer.isBuffer(value.publicKey) || value.publicKey instanceof Uint8Array)) return Buffer.from(value.publicKey).toString("hex");
    if (typeof value.minerPublicKey === "string") return value.minerPublicKey.trim();
    if (value.minerKey) return publicKeyHexOf(value.minerKey);
    if (value.key && typeof value.key === "string") return value.key.trim();
  }
  return null;
}

function verifyEd25519Hex(publicKeyHex, message, signatureHex) {
  try {
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]), format: "der", type: "spki" });
    return verifyEd25519(null, Buffer.from(message, "utf8"), key, Buffer.from(signatureHex, "hex"));
  } catch {
    return false;
  }
}

function candidateShareMessages(minerId, jobId, nonce) {
  const n = String(nonce);
  return [
    `${minerId}:${jobId}:${n}`,
    `${jobId}:${n}`,
    JSON.stringify({ minerId, jobId, nonce }),
    JSON.stringify({ jobId, nonce, minerId }),
    JSON.stringify({ minerId, jobId, nonce: n }),
  ];
}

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
    this.jobs = new Map(); // jobId -> job record
    this.minerKeys = new Map(); // minerId -> public key hex
    this.buckets = new Map(); // peerId -> token bucket
    this.requireSignedShares = o.requireSignedShares === true;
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
      badSignature: 0,
      wrongKey: 0,
    };
    if (o.minerKeys && typeof o.minerKeys === "object") {
      for (const [k, v] of (o.minerKeys instanceof Map ? o.minerKeys.entries() : Object.entries(o.minerKeys))) {
        const pk = publicKeyHexOf(v);
        if (pk) this.minerKeys.set(k, pk);
      }
    }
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

  registerMiner(minerId, publicKey) {
    if (typeof minerId !== "string" || minerId.length === 0) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_MINER", "bad miner");
    const pk = publicKeyHexOf(publicKey);
    if (!pk) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_KEYS", "bad miner key");
    this.minerKeys.set(minerId, pk);
    return { ok: true, minerId };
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
  issueJob(minerId, jobSpec, minerKey) {
    if (typeof minerId !== "string" || minerId.length === 0) throw new HybridTransportError("HYBRID_TRANSPORT_BAD_MINER", "bad miner");
    const active = this.minerJobs.get(minerId) ?? new Set();
    if (active.size >= this.maxConcurrentJobsPerMiner) {
      throw new HybridTransportError("HYBRID_TRANSPORT_TOO_MANY_JOBS", "too many concurrent jobs");
    }
    const spec = jobSpec ?? {};
    const pk = publicKeyHexOf(minerKey) ?? publicKeyHexOf(spec);
    if (pk) this.minerKeys.set(minerId, pk);
    const jobId = (spec && spec.jobId) || (Math.random().toString(16).slice(2) + Date.now().toString(16));
    const expiresAt = (spec && Number.isFinite(spec.expiresAt)) ? spec.expiresAt : (nowMs(this.now) + 30000);
    const job = { jobId, minerId, issuedAt: nowMs(this.now), expiresAt, used: false, minerPublicKey: this.minerKeys.get(minerId) ?? null, ...spec, jobId };
    this.jobs.set(jobId, job);
    active.add(jobId);
    this.minerJobs.set(minerId, active);
    this.counters.jobsIssued += 1;
    return job;
  }

  requestJob(minerId, jobSpec, minerKey) { return this.issueJob(minerId, jobSpec, minerKey); }

  submitShare(minerId, jobId, nonce, signature) {
    let sig = signature;
    let publicKeyOverride = null;
    let options = null;
    if (signature && typeof signature === "object" && !Buffer.isBuffer(signature) && !(signature instanceof Uint8Array)) {
      options = signature;
      sig = options.signature ?? options.sig ?? options.s ?? undefined;
      publicKeyOverride = publicKeyHexOf(options);
      if (options.minerKey) publicKeyOverride = publicKeyHexOf(options.minerKey) ?? publicKeyOverride;
      if (options.publicKey) publicKeyOverride = publicKeyHexOf(options.publicKey) ?? publicKeyOverride;
    }
    const job = this.jobs.get(jobId);
    if (!job || job.minerId !== minerId) {
      this.counters.sharesRejected += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_UNKNOWN_JOB", "unknown job");
    }
    // Signature verification (when a signature or a registered key is present).
    const registeredKey = this.minerKeys.get(minerId) ?? job.minerPublicKey ?? null;
    const keyToUse = publicKeyOverride ?? registeredKey;
    const hasSignature = sig !== undefined && sig !== null;
    if (this.requireSignedShares && !hasSignature) {
      this.counters.sharesRejected += 1;
      throw new HybridTransportError("HYBRID_TRANSPORT_SIGNATURE_REQUIRED", "signature required");
    }
    if (hasSignature) {
      const pk = keyToUse;
      if (!pk) {
        this.counters.badSignature += 1;
        this.counters.sharesRejected += 1;
        throw new HybridTransportError("HYBRID_TRANSPORT_WRONG_KEY", "wrong miner key");
      }
      const sigHex = toHex(sig);
      if (!sigHex || !/^[0-9a-f]{128}$/i.test(sigHex)) {
        this.counters.badSignature += 1;
        this.counters.sharesRejected += 1;
        throw new HybridTransportError("HYBRID_TRANSPORT_WRONG_KEY", "wrong miner key");
      }
      const messages = candidateShareMessages(minerId, jobId, nonce);
      let ok = false;
      for (const msg of messages) {
        if (verifyEd25519Hex(pk, msg, sigHex)) { ok = true; break; }
      }
      if (!ok) {
        this.counters.badSignature += 1;
        this.counters.wrongKey += 1;
        this.counters.sharesRejected += 1;
        throw new HybridTransportError("HYBRID_TRANSPORT_WRONG_KEY", "wrong miner key");
      }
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
