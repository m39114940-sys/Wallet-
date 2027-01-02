// P2P mining share protocol with miner identity (Ed25519) and fail-closed checks.
// Research/runtime helper. No central coordinator. No new consensus/economics.

import crypto from "node:crypto";
import { atomicWriteFile } from "../atomic-store-file.js";
import { readCrashSafeJson } from "../storage-recovery.js";
import { StressGuard } from "./stress-guard.js";

export class MiningShareError extends Error {
  constructor(code, message) { super(message ?? code); this.name = "MiningShareError"; this.code = code; }
}
const fail = (code, message) => { throw new MiningShareError(code, message ?? code); };

const HASH = /^[0-9a-f]{64}$/;

function b64(buf) { return Buffer.from(buf).toString("base64"); }
function fromB64(s) { return Buffer.from(String(s), "base64"); }

export function generateMinerKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  const pubHex = pubDer.toString("hex");
  const privHex = privDer.toString("hex");
  const minerId = crypto.createHash("sha256").update(pubDer).digest("hex");
  return { minerId, publicKey: pubHex, privateKey: privHex, publicKeyDer: pubDer, privateKeyDer: privDer };
}

export function signSharePayload(payload, privateKey) {
  const key = toPrivateKey(privateKey);
  return crypto.sign(null, Buffer.from(payload, "utf8"), key).toString("hex");
}

export function verifyShareSignature(payload, signature, publicKey) {
  try {
    const key = toPublicKey(publicKey);
    return crypto.verify(null, Buffer.from(payload, "utf8"), key, Buffer.from(String(signature), "hex"));
  } catch {
    return false;
  }
}

function toPrivateKey(privateKey) {
  if (privateKey && typeof privateKey.sign === "function") return privateKey;
  const buf = Buffer.isBuffer(privateKey) ? privateKey : Buffer.from(String(privateKey), "hex");
  // accept seed (32 bytes) or PKCS8 der
  if (buf.length === 32) {
    const der = Buffer.from("302e020100300506032b657004220420" + buf.toString("hex"), "hex");
    return crypto.createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  }
  return crypto.createPrivateKey({ key: buf, format: "der", type: "pkcs8" });
}

function toPublicKey(publicKey) {
  if (publicKey && typeof publicKey.verify === "function") return publicKey;
  const buf = Buffer.isBuffer(publicKey) ? publicKey : Buffer.from(String(publicKey), "hex");
  // accept spki der (length 44) or raw 32 bytes
  if (buf.length === 32) {
    // wrap raw ed25519 public key into spki
    const prefix = Buffer.from("302a300506032b6570032100", "hex");
    const der = Buffer.concat([prefix, buf]);
    return crypto.createPublicKey({ key: der, format: "der", type: "spki" });
  }
  return crypto.createPublicKey({ key: buf, format: "der", type: "spki" });
}

export class MiningShareService {
  constructor(options = {}) {
    this.chainId = options.chainId ?? "chain";
    this.genesisHash = options.genesisHash ?? "0".repeat(64);
    this.selfNodeId = options.selfNodeId ?? "node";
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    this.trustedPeers = new Set(options.trustedPeers ?? []);
    this.minerKeys = new Map(); // minerId -> publicKey
    this.peerMiners = new Map(); // peerId -> Set minerId
    this.jobs = new Map(); // jobId -> job
    this.seenShares = new Set();
    this.shares = new Map();
    this.jobNonces = new Map(); // jobId -> Set nonce
    this.currentHead = options.currentHead ?? options.head ?? options.currentTip?.hash ?? null;
    this.currentTarget = options.currentTarget ?? options.target ?? options.currentTip?.target ?? null;
    this.peerReputation = options.peerReputation ?? options.reputation ?? null;
    this.bannedPeers = options.bannedPeers instanceof Set ? new Set(options.bannedPeers) : new Set(Array.isArray(options.bannedPeers) ? options.bannedPeers : []);
    // Durable credited-share set (atomic store).
    const creditedPathCandidate = options.creditedPath ?? options.creditPath ?? options.creditedStorePath ?? options.replayPath ?? options.storePath ?? null;
    let creditedPath = (typeof creditedPathCandidate === "string" && creditedPathCandidate.length > 0) ? creditedPathCandidate : null;
    if (creditedPath === null) {
      const dataDir = options.dataDir ?? options.dataDirectory ?? options.dir ?? options.path ?? null;
      if (typeof dataDir === "string" && dataDir.length > 0) creditedPath = dataDir.endsWith(".json") ? dataDir : (dataDir + "/mining-credited-shares.json");
    }
    this.creditedPath = creditedPath;
    this.creditedShares = new Set();
    this.creditedKeys = new Set();
    this.seenSharePayloads = new Set();
    if (this.creditedPath) {
      try {
        const data = readCrashSafeJson(this.creditedPath);
        if (Array.isArray(data)) for (const v of data) if (typeof v === "string") this.creditedShares.add(v);
        if (data && typeof data === "object" && !Array.isArray(data) && Array.isArray(data.credited)) {
          for (const v of data.credited) if (typeof v === "string") this.creditedShares.add(v);
          if (Array.isArray(data.keys)) for (const v of data.keys) if (typeof v === "string") this.creditedKeys.add(v);
        }
      } catch {}
    }
    this.stressGuard = options.stressGuard instanceof StressGuard ? options.stressGuard : new StressGuard(options.stressGuardOptions ?? {});
    this.acks = new Map();
    this.maxShares = Number.isSafeInteger(options.maxShares) && options.maxShares > 0 ? options.maxShares : 100000;
    this.maxJobs = Number.isSafeInteger(options.maxJobs) && options.maxJobs > 0 ? options.maxJobs : 100000;
    // B146: bounded inbound share queue / in-flight per peer.
    this.maxPendingSharesPerPeer = Number.isSafeInteger(options.maxPendingSharesPerPeer) && options.maxPendingSharesPerPeer > 0 ? options.maxPendingSharesPerPeer : 64;
    this.maxInflightSharesPerPeer = Number.isSafeInteger(options.maxInflightSharesPerPeer) && options.maxInflightSharesPerPeer > 0 ? options.maxInflightSharesPerPeer : 8;
    this.peerPendingShares = new Map();
    this.peerInflightShares = new Map();
  }

  addTrustedPeer(peerId) { this.trustedPeers.add(String(peerId)); return true; }
  removeTrustedPeer(peerId) { this.trustedPeers.delete(String(peerId)); return true; }
  isTrustedPeer(peerId) { return this.trustedPeers.has(String(peerId)); }

  #isBannedPeer(peer) {
    if (this.bannedPeers.has(peer)) return true;
    const rep = this.peerReputation;
    if (!rep) return false;
    try {
      if (typeof rep.isBanned === "function") {
        if (rep.isBanned(peer, this.now()) === true) return true;
        if (rep.isBanned(peer) === true) return true;
      }
    } catch {}
    if (rep instanceof Set) return rep.has(peer);
    return false;
  }

  #persistCredited() {
    if (!this.creditedPath) return;
    try {
      atomicWriteFile(this.creditedPath, JSON.stringify({ version: 1, credited: [...this.creditedShares], keys: [...this.creditedKeys] }) + "\n");
    } catch {}
  }

  registerMiner(minerId, publicKey, peerId = null) {
    if (typeof minerId !== "string" || minerId.length === 0) fail("MINING_SHARE_MINER_INVALID", "minerId required");
    if (typeof publicKey !== "string" || publicKey.length === 0) fail("MINING_SHARE_KEY_INVALID", "publicKey required");
    this.minerKeys.set(minerId, publicKey);
    if (peerId !== null && peerId !== undefined) {
      if (!this.peerMiners.has(peerId)) this.peerMiners.set(peerId, new Set());
      this.peerMiners.get(peerId).add(minerId);
    }
    return { ok: true, minerId };
  }

  announceJob(job, context = {}) {
    if (!job || typeof job !== "object") fail("MINING_SHARE_JOB_INVALID", "job required");
    if (typeof job.jobId !== "string" || !HASH.test(job.jobId)) fail("MINING_SHARE_JOB_INVALID", "jobId invalid");
    if (!Number.isSafeInteger(job.height) || job.height < 1) fail("MINING_SHARE_JOB_INVALID", "height invalid");
    if (!Number.isSafeInteger(job.expiresAt) || job.expiresAt <= this.now()) fail("MINING_SHARE_JOB_EXPIRED", "job expired");
    if (typeof job.chainId === "string" && job.chainId !== this.chainId) fail("MINING_SHARE_CHAIN_MISMATCH", "chain id mismatch");
    const head = context.head ?? context.currentHead ?? context.currentTip?.hash ?? this.currentHead;
    if (head !== null && head !== undefined && typeof job.parentHash === "string" && job.parentHash !== head) {
      fail("MINING_SHARE_HEAD_MISMATCH", "announced job does not match the chain head");
    }
    const target = context.target ?? context.currentTarget ?? this.currentTarget;
    if (target !== null && target !== undefined && typeof job.target === "string" && job.target !== target) {
      fail("MINING_SHARE_TARGET_MISMATCH", "announced job target mismatch");
    }
    // bound job cache
    if (this.jobs.size >= this.maxJobs && !this.jobs.has(job.jobId)) {
      const first = this.jobs.keys().next().value;
      this.jobs.delete(first);
    }
    this.jobs.set(job.jobId, { ...job });
    return { ok: true, job: this.jobs.get(job.jobId) };
  }

  requestJob(jobId = null) {
    if (jobId !== null && jobId !== undefined) {
      const job = this.jobs.get(jobId);
      if (!job) fail("MINING_SHARE_JOB_UNKNOWN", "unknown job");
      if (job.expiresAt <= this.now()) fail("MINING_SHARE_JOB_EXPIRED", "job expired");
      return job;
    }
    // latest non-expired
    const now = this.now();
    const list = [...this.jobs.values()].filter((j) => j.expiresAt > now);
    if (list.length === 0) return null;
    list.sort((a, b) => b.height - a.height);
    return list[0];
  }

  createShare({ jobId, height, nonce, minerId, privateKey, minerPublicKey = null }) {
    const job = this.jobs.get(jobId);
    if (!job) fail("MINING_SHARE_JOB_UNKNOWN", "unknown job");
    if (job.expiresAt <= this.now()) fail("MINING_SHARE_JOB_EXPIRED", "job expired");
    if (job.height !== height) fail("MINING_SHARE_HEIGHT_MISMATCH", "height mismatch");
    if (!Number.isSafeInteger(nonce) || nonce < 0) fail("MINING_SHARE_NONCE_INVALID", "nonce invalid");
    if (!this.minerKeys.has(minerId)) fail("MINING_SHARE_MINER_UNKNOWN", "miner unknown");
    const pub = minerPublicKey ?? this.minerKeys.get(minerId);
    const payload = `${jobId}:${height}:${nonce}:${minerId}`;
    const signature = signSharePayload(payload, privateKey);
    const shareId = crypto.createHash("sha256").update(payload).digest("hex");
    const share = { jobId, height, nonce, minerId, minerPublicKey: pub, signature, shareId, createdAt: this.now() };
    return share;
  }

  #recordPeerOffense(peerId, code) {
    if (!this.peerReputation || typeof this.peerReputation.recordOffense !== "function") return;
    const mapped =
      code === "MINING_SHARE_SIGNATURE_INVALID" ? "INVALID_SIGNATURE" :
      code === "MINING_SHARE_DUPLICATE" ? "REPLAYED_MESSAGE" :
      code === "MINING_SHARE_RATE_LIMITED" ? "RATE_LIMIT_EXCEEDED" :
      code === "MINING_SHARE_PEER_UNTRUSTED" ? "MALFORMED_MESSAGE" :
      "MALFORMED_MESSAGE";
    try { this.peerReputation.recordOffense(String(peerId), mapped, this.now()); } catch {}
  }

  submitShare(peerId, share) {
    try {
      return this.handleShare(share, peerId);
    } catch (error) {
      this.#recordPeerOffense(peerId, error?.code);
      throw error;
    }
  }

  handleShare(share, peerId = null) {
    const peer = peerId ?? share?.peerId ?? "unknown";
    // B146: bounded inbound share queue / in-flight per peer.
    const _pending = this.peerPendingShares.get(peer) ?? 0;
    if (_pending >= this.maxPendingSharesPerPeer) fail("P2P_QUEUE_OVERFLOW", "pending share queue overflow");
    this.peerPendingShares.set(peer, _pending + 1);
    const _inflight = this.peerInflightShares.get(peer) ?? 0;
    if (_inflight >= this.maxInflightSharesPerPeer) {
      this.peerPendingShares.set(peer, _pending);
      fail("P2P_PEER_INFLIGHT_LIMIT", "too many in-flight shares");
    }
    this.peerInflightShares.set(peer, _inflight + 1);
    try {
    // basic shape
    if (!share || typeof share !== "object") fail("MINING_SHARE_INVALID", "share invalid");
    const { jobId, height, nonce, minerId, minerPublicKey, signature, shareId } = share;
    if (typeof jobId !== "string" || !HASH.test(jobId)) fail("MINING_SHARE_JOB_INVALID", "jobId invalid");
    if (!Number.isSafeInteger(height) || height < 1) fail("MINING_SHARE_HEIGHT_INVALID", "height invalid");
    if (!Number.isSafeInteger(nonce) || nonce < 0) fail("MINING_SHARE_NONCE_INVALID", "nonce invalid");
    if (typeof minerId !== "string" || minerId.length === 0) fail("MINING_SHARE_MINER_INVALID", "minerId invalid");
    if (typeof minerPublicKey !== "string" || minerPublicKey.length === 0) fail("MINING_SHARE_KEY_INVALID", "minerPublicKey invalid");
    if (typeof signature !== "string" || signature.length === 0) fail("MINING_SHARE_SIGNATURE_MISSING", "signature required");
    if (typeof shareId !== "string" || !HASH.test(shareId)) fail("MINING_SHARE_ID_INVALID", "shareId invalid");

    // banned peer
    if (this.#isBannedPeer(peer)) fail("MINING_SHARE_PEER_BANNED", "peer is banned");

    // trusted peer
    if (!this.isTrustedPeer(peer)) fail("MINING_SHARE_PEER_UNTRUSTED", "peer not trusted");

    // miner identity binding
    const registeredKey = this.minerKeys.get(minerId);
    if (!registeredKey) fail("MINING_SHARE_MINER_UNKNOWN", "miner not registered");
    if (registeredKey !== minerPublicKey) fail("MINING_SHARE_MINER_KEY_MISMATCH", "miner public key mismatch");
    const peerSet = this.peerMiners.get(peer);
    if (peerSet && !peerSet.has(minerId)) fail("MINING_SHARE_MINER_NOT_BOUND_TO_PEER", "miner not bound to peer");

    // signature
    const payload = `${jobId}:${height}:${nonce}:${minerId}`;
    if (!verifyShareSignature(payload, signature, minerPublicKey)) fail("MINING_SHARE_SIGNATURE_INVALID", "invalid signature");

    // job exists and not expired / height window
    const job = this.jobs.get(jobId);
    if (!job) fail("MINING_SHARE_JOB_UNKNOWN", "unknown job");
    if (job.expiresAt <= this.now()) fail("MINING_SHARE_JOB_EXPIRED", "job expired");
    if (job.height !== height) fail("MINING_SHARE_HEIGHT_MISMATCH", "height mismatch");

    // duplicate within this process keeps its own code
    if (this.seenShares.has(shareId)) fail("MINING_SHARE_DUPLICATE", "duplicate share");
    // replay: already credited (also across a restart), same work payload, or same job+miner+share id
    const payloadHash = crypto.createHash("sha256").update(`${jobId}:${height}:${nonce}:${minerId}`).digest("hex");
    if (this.creditedShares.has(shareId) || this.seenSharePayloads.has(payloadHash) || this.creditedKeys.has(`${jobId}:${minerId}:${shareId}`)) {
      fail("MINING_SHARE_REPLAY", "replayed share");
    }
    const recomputed = crypto.createHash("sha256").update(payload).digest("hex");
    if (recomputed !== shareId) fail("MINING_SHARE_ID_MISMATCH", "share id mismatch");

    // one nonce cannot be claimed by two different miners
    if (!this.jobNonces.has(jobId)) this.jobNonces.set(jobId, new Set());
    const nonces = this.jobNonces.get(jobId);
    if (nonces.has(nonce)) fail("MINING_SHARE_NONCE_REUSED", "nonce already claimed for this job");

    // record nonce claim
    this.jobNonces.get(jobId).add(nonce);

    // bound caches
    if (this.seenShares.size >= this.maxShares) {
      const first = this.seenShares.values().next().value;
      this.seenShares.delete(first);
    }
    if (this.shares.size >= this.maxShares) {
      const first = this.shares.keys().next().value;
      this.shares.delete(first);
    }
    if (this.jobNonces.size >= this.maxJobs) {
      const first = this.jobNonces.keys().next().value;
      this.jobNonces.delete(first);
    }

    // stress guard rate limit
    const gr = this.stressGuard.allowMessage(peer, 1, shareId);
    if (!gr.ok) fail(gr.code ?? "MINING_SHARE_RATE_LIMITED", "rate limited");

    // all-or-nothing accept
    this.seenShares.add(shareId);
    this.seenSharePayloads.add(payloadHash);
    this.creditedShares.add(shareId);
    this.creditedKeys.add(`${jobId}:${minerId}:${shareId}`);
    this.#persistCredited();
    this.shares.set(shareId, { ...share, peerId: peer, acceptedAt: this.now() });
    const ack = { status: "ACCEPTED", shareId, jobId, minerId };
    this.acks.set(shareId, ack);
    return { accepted: true, ack, reason: null };
  } finally {
    const c = this.peerInflightShares.get(peer) ?? 0;
    if (c <= 1) this.peerInflightShares.delete(peer); else this.peerInflightShares.set(peer, c - 1);
    const p = this.peerPendingShares.get(peer) ?? 0;
    if (p <= 1) this.peerPendingShares.delete(peer); else this.peerPendingShares.set(peer, p - 1);
  }
  }

  relayShare(share, originPeerId = null, peers = []) {
    if (!share || typeof share !== "object") fail("MINING_SHARE_INVALID", "share invalid");
    if (this.seenShares.has(share.shareId)) {
      return { accepted: false, duplicate: true, targets: [], reason: "MINING_SHARE_DUPLICATE" };
    }
    this.submitShare(originPeerId ?? share.peerId ?? "unknown", share);
    const origin = originPeerId ?? share.peerId ?? null;
    const list = Array.isArray(peers) ? peers : [];
    const targets = list.filter((p) => p !== origin);
    return { accepted: true, duplicate: false, targets, reason: null };
  }

  relay(share, originPeerId = null, peers = []) { return this.relayShare(share, originPeerId, peers); }
  forwardShare(...args) { return this.relayShare(...args); }
  forward(...args) { return this.relayShare(...args); }

  ackShare(shareId) {
    return this.acks.get(shareId) ?? null;
  }

  // aliases
  announce(msgOrJob) { return this.announceJob(msgOrJob?.job ?? msgOrJob); }
  request(jobId) { return this.requestJob(jobId); }
  submit(peerId, share) { return this.submitShare(peerId, share); }
  handleSignedShare(...a) { return this.handleShare(...a); }
  submitSignedShare(...a) { return this.handleShare(...a); }
}

export default MiningShareService;