// Peer-to-peer mining service: the transport layer that sits on top of the bounded
// MiningJobBroker and the versioned work messages.
//
// A proposer node registers one job per candidate block in the broker, announces it to a
// single trusted peer, and waits for that peer's solution. The solution is checked by the
// broker (peer ownership, per-peer quota) and then by the registry (proof of work, target,
// stale tip, durable single use) before the nonce is attached to the exact candidate block.
// Nothing here returns a key, a vote, a proposal or a signature, and the peer never chooses
// which block is proposed.
import { expectedTarget } from "../chain/core.js";
import {
  MiningJobBroker,
  MINING_BROKER_LIMITS,
} from "./mining-job-broker.js";
import {
  MiningJobError,
  createMiningJob,
  MAX_MINING_JOB_TTL_MS,
} from "./mining-job-contract.js";
import { attachAcceptedMiningWork } from "./mining-work-attachment.js";
import { mineAsync } from "../chain/pow.js";
import { sha256Hex } from "../chain/crypto.js";
import { MiningEvidenceStore, MiningMetrics } from "./mining-evidence-store.js";
import { samplePeers, verifyQuantumWalkSample } from "./hsp/quantum-walk-sampling.js";
import { createRoundBeacon } from "./round-beacon.js";
import { auditShareWeight, MiningPeerQuota, MiningShareQueue } from "./reward-security.js";
import { randomUUID } from "node:crypto";
import {
  MiningProtocolError,
  createWorkMessage,
  validateWorkMessage,
  validateBroadcastJob,
  isStaleMiningJob,
  MAX_HOP_COUNT,
  MAX_MESSAGE_BYTES,
  MAX_MINING_JOB_AGE_MS,
  MAX_MINING_JOB_HEIGHT_WINDOW,
  MiningMessageAdmission,
} from "./p2p-mining-messages.js";

const HASH = /^[0-9a-f]{64}$/;
const NODE_ID = /^[A-Za-z0-9:._-]{1,128}$/;
const ZERO_JOB = "0".repeat(64);
// Nonce range handed to a peer that asks for work instead of solving the whole space.
export const MINING_NONCE_RANGE = Object.freeze({
  rangeSize: 65_536,
  maxTotalPerJob: 1_048_576,
  maxLeasesPerJob: 16,
});

// B122: hard per-peer cap on distinct nonces submitted for one job, and a bounded
// replay table so a flood cannot grow node memory without limit.
export const MINING_PEER_NONCE_LIMITS = Object.freeze({
  maxNoncesPerPeerPerJob: 64,
  maxSeenSubmissions: 100_000,
});

export class MiningP2PServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MiningP2PServiceError";
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new MiningP2PServiceError(code, message);
};

// The job contract snapshots the tip with exactly three fields; passing a full block
// would be rejected as an unexpected-field record.
function tipRef(tip) {
  if (tip === null || typeof tip !== "object") fail("MINING_P2P_TIP_INVALID", "Mining tip is invalid.");
  return { height: tip.height, hash: tip.hash, timestamp: tip.timestamp };
}

function boundedInteger(value, maximum, code) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail(code, "Mining P2P limit is outside the allowed bounds.");
  return value;
}

export class MiningP2PService {
  constructor({
    registry,
    chainId,
    genesisHash,
    selfNodeId,
    send = null,
    transport = null,
    admission = null,
    admissionConfig = {},
    jobMaxAgeMs = MAX_MINING_JOB_AGE_MS,
    jobHeightWindow = MAX_MINING_JOB_HEIGHT_WINDOW,
    maxMinerIdentitiesPerPeer = 8,
    maxIdentitiesPerPeer = null,
    log = () => {},
    maxMessageBytes = MAX_MESSAGE_BYTES,
    messageTtlMs = 30_000,
    now = Date.now,
    signMessage = null,
  } = {}) {
    if (registry === null || typeof registry !== "object" ||
        typeof registry.register !== "function" ||
        typeof registry.accept !== "function" ||
        typeof registry.prune !== "function" ||
        typeof registry.hasActiveJob !== "function") {
      fail("MINING_P2P_REGISTRY_INVALID", "Mining P2P service requires the job registry contract.");
    }
    if (typeof chainId !== "string" || chainId.length < 1 || chainId.length > 128) {
      fail("MINING_P2P_CHAIN_INVALID", "Mining P2P chain ID is invalid.");
    }
    if (typeof genesisHash !== "string" || !HASH.test(genesisHash)) {
      fail("MINING_P2P_GENESIS_INVALID", "Mining P2P Genesis hash is invalid.");
    }
    if (typeof selfNodeId !== "string" || !NODE_ID.test(selfNodeId)) {
      fail("MINING_P2P_SELF_INVALID", "Mining P2P node identity is invalid.");
    }
    if (send !== null && typeof send !== "function") {
      fail("MINING_P2P_TRANSPORT_INVALID", "Mining P2P transport must be a function or null.");
    }
    if (typeof now !== "function") fail("MINING_P2P_CLOCK_INVALID", "Mining P2P clock must be a function.");
    this.registry = registry;
    this.broker = new MiningJobBroker({ registry });
    this.chainId = chainId;
    this.genesisHash = genesisHash;
    this.selfNodeId = selfNodeId;
    this.send = send;
    this.maxMessageBytes = boundedInteger(maxMessageBytes, MAX_MESSAGE_BYTES, "MINING_P2P_BYTES_INVALID");
    this.messageTtlMs = boundedInteger(messageTtlMs, MAX_MINING_JOB_TTL_MS, "MINING_P2P_TTL_INVALID");
    if (typeof log !== "function") fail("MINING_P2P_LOG_INVALID", "Mining P2P logger must be a function.");
    if (transport !== null && typeof transport !== "object") fail("MINING_P2P_TRANSPORT_INVALID", "Mining P2P transport must be an object or null.");
    if (!Number.isSafeInteger(jobMaxAgeMs) || jobMaxAgeMs < 1) fail("MINING_P2P_JOB_AGE_INVALID", "Mining job maximum age is invalid.");
    if (!Number.isSafeInteger(jobHeightWindow) || jobHeightWindow < 1) fail("MINING_P2P_JOB_WINDOW_INVALID", "Mining job height window is invalid.");
    const identityLimit = maxIdentitiesPerPeer ?? maxMinerIdentitiesPerPeer;
    if (!Number.isSafeInteger(identityLimit) || identityLimit < 1) fail("MINING_P2P_IDENTITY_LIMIT_INVALID", "Mining miner identity limit is invalid.");
    this.now = now;
    this.log = log;
    this.transport = transport;
    if (signMessage !== null && typeof signMessage !== "function") {
      fail("MINING_P2P_SIGNER_INVALID", "Mining P2P signer must be a function or null.");
    }
    this.signMessage = signMessage;
    this.seenSubmissionIds = new Set();
    this.maxSeenSubmissions = MINING_PEER_NONCE_LIMITS.maxSeenSubmissions;
    this.peerNonceUsage = new Map(); // `${peerId}:${jobId}` -> Set<nonce>
    this.maxNoncesPerPeerPerJob = MINING_PEER_NONCE_LIMITS.maxNoncesPerPeerPerJob;
    this.admission = admission instanceof MiningMessageAdmission
      ? admission
      : new MiningMessageAdmission({ ...admissionConfig, now: this.now });
    this.jobMaxAgeMs = jobMaxAgeMs;
    this.jobHeightWindow = jobHeightWindow;
    this.maxMinerIdentitiesPerPeer = identityLimit;
    this.maxIdentitiesPerPeer = identityLimit;
    this.minerIdentitiesByPeer = new Map();
    this.seenSolutionIds = new Set();
    this.broadcastJobs = new Map();
    this.relayedShares = new Set();
    this.maxRelayedShares = 100000;
    this.evidenceStore = new MiningEvidenceStore({ maxEntries: 100_000, evictionPolicy: "oldest-first", now: this.now });
    this.miningMetricsState = new MiningMetrics();
    this.broadcastAccepted = 0;
    this.broadcastRejected = 0;
    this.sequence = 0;
    this.pending = new Map(); // jobId -> { peerId, peerUrl, resolve, reject, timer, target }
    this.leases = new Map(); // jobId -> { next, allocated, byPeer: Map<peerId, count> }
    this.leaseStore = null;
    this.proposerEpoch = 0;
    this.counters = { announced: 0, accepted: 0, rejected: 0, backpressure: 0 };
    // B93: per-peer quota, global message budget, and bounded queue for load/flood resistance.
    this.peerQuota = new MiningPeerQuota({ messagesPerSec: 500, jobsPerPeer: 10000, sharesPerJob: 10000, cooldownMs: 5000, now: this.now });
    this.globalMessageBudget = { perSec: 5000, timestamps: [], head: 0, now: this.now };
    this.shareQueue = new MiningShareQueue({ capacity: 1000, now: this.now });
    this.queueFullCount = 0;
    this.rotation = 0;
    this.closed = false;
  }

  attachLeaseStore(leaseStore, { proposerEpoch = 0 } = {}) {
    if (leaseStore === null) {
      this.leaseStore = null;
      this.proposerEpoch = 0;
      return;
    }
    if (typeof leaseStore !== "object" ||
        typeof leaseStore.allocateLease !== "function" ||
        typeof leaseStore.leaseUsage !== "function") {
      fail("MINING_P2P_LEASE_STORE_INVALID", "Mining P2P service requires the durable lease store contract.");
    }
    if (!Number.isSafeInteger(proposerEpoch) || proposerEpoch < 0) {
      fail("MINING_P2P_EPOCH_INVALID", "Mining P2P proposer epoch is invalid.");
    }
    this.leaseStore = leaseStore;
    this.proposerEpoch = proposerEpoch;
  }

  #message(type, fields, now) {
    this.sequence += 1;
    return createWorkMessage(type, fields, {
      chainId: this.chainId,
      genesisHash: this.genesisHash,
      senderNodeId: this.selfNodeId,
      sequence: this.sequence,
      ttlMs: this.messageTtlMs,
      now,
    });
  }

  // B122: attach an Ed25519 node signature when a signer is configured. The
  // receiving node requires it on the real HTTP routes and binds it to the
  // authenticated peer key, so an unsigned or wrong-key share is refused.
  async #sign(message) {
    if (typeof this.signMessage !== "function") return null;
    let signature;
    try { signature = await this.signMessage(message); } catch (error) {
      fail("MINING_P2P_SIGN_FAILED", `Mining message could not be signed: ${error?.code ?? error?.message ?? String(error)}`);
    }
    if (typeof signature !== "string" || !/^[0-9a-f]{128}$/i.test(signature)) {
      fail("MINING_P2P_SIGN_FAILED", "Mining message signer returned an invalid signature.");
    }
    return signature;
  }

  rejectMessage(jobId, error) {
    const code = typeof error?.code === "string" && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code : "MINING_P2P_REJECTED";
    try {
      return this.#message("WORK_REJECT", {
        jobId: typeof jobId === "string" && HASH.test(jobId) ? jobId : ZERO_JOB,
        reason: code,
      }, this.now());
    } catch {
      return null;
    }
  }

  // Announce one registered job to one trusted peer and wait for that peer's solution.
  // Used by the proposer's block assembly path. Never called for a tip the node no longer holds.
  async mineWithPeers({
    config,
    parent,
    block,
    chain,
    peers,
    signal,
    timeoutMs = 15_000,
  } = {}) {
    if (this.closed) fail("MINING_P2P_CLOSED", "Mining P2P service is closed.");
    if (this.send === null) fail("MINING_P2P_NO_TRANSPORT", "Mining P2P service has no peer transport.");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_MINING_JOB_TTL_MS) {
      fail("MINING_P2P_TIMEOUT_INVALID", "Mining P2P timeout is outside the bounded job lifetime.");
    }
    if (!Array.isArray(peers) || peers.length === 0) fail("MINING_P2P_NO_PEERS", "No trusted mining peer is available.");
    for (const peer of peers) {
      if (peer === null || typeof peer !== "object" ||
          typeof peer.peerId !== "string" || !NODE_ID.test(peer.peerId) ||
          typeof peer.url !== "string" || !/^https?:\/\//.test(peer.url)) {
        fail("MINING_P2P_PEER_INVALID", "Mining peer record is malformed.");
      }
    }

    const now = this.now();
    const parentRef = tipRef(parent);
    const target = expectedTarget(config, parentRef, chain, block.height);
    const job = createMiningJob({
      config,
      parent: parentRef,
      block,
      expectedTarget: target,
      expiresAt: now + timeoutMs,
      now,
    });

    // Predictability layer (B136): fix the round seed with a commit-reveal beacon,
    // then select the peer with the deterministic quantum-walk sampler. This
    // keeps the peer choice from being the same fixed order every round while
    // remaining reproducible and verifiable by the receiver.
    const peerIds = peers.map((item) => item.peerId);
    const beacon = createRoundBeacon({ roundId: job.jobId, chainId: this.chainId, participants: peerIds });
    for (let index = 0; index < peerIds.length; index += 1) {
      beacon.commit(peerIds[index], job.height, index + 1);
      beacon.reveal(peerIds[index], job.height, index + 1);
    }
    const seed = beacon.seed;
    const graph = {
      nodes: peerIds,
      edges: peerIds.flatMap((a, i) => peerIds.slice(i + 1).map((b) => [a, b, 1])),
      hamiltonian: "adjacency",
    };
    let selectedId = peerIds[0];
    try {
      const sample = samplePeers({ seed, graph, candidates: peerIds, count: 1, time: undefined });
      if (verifyQuantumWalkSample(sample, graph) && sample.selected.length > 0) {
        selectedId = sample.selected[0];
      }
    } catch {
      selectedId = peerIds[this.rotation % peerIds.length];
    }
    const peer = peers.find((item) => item.peerId === selectedId) ?? peers[this.rotation % peers.length];
    this.rotation = (this.rotation + 1) >>> 0;
    this.registry.prune({ now, currentTip: parentRef });
    this.broker.issue(peer.peerId, job, { now });
    this.counters.announced += 1;

    const solution = this.#awaitSolution({ job, peer, target, timeoutMs, signal });
    // A rejection can arrive while the announce is still being delivered; mark it handled
    // so it reaches the caller's await instead of surfacing as an unhandled rejection.
    // Delivery errors are never swallowed: they are logged and re-thrown to the caller.
    solution.catch((error) => {
      try { this.log(`mining solution failed: ${error?.code ?? error?.message ?? String(error)}`); } catch {}
    });
    const announce = this.#message("WORK_ANNOUNCE", {
      jobId: job.jobId,
      height: job.height,
      parentHash: job.parentHash,
      merkleRoot: job.merkleRoot,
      timestamp: job.timestamp,
      target: job.target,
      issuedAtJob: job.issuedAt,
      expiresAtJob: job.expiresAt,
    }, now);
    const body = JSON.stringify({ type: "WORK_REQUEST", message: announce });
    if (Buffer.byteLength(body, "utf8") > this.maxMessageBytes) {
      this.broker.release(job.jobId);
      fail("MINING_P2P_MESSAGE_TOO_LARGE", "Mining announce message exceeds the protocol byte limit.");
    }

    let response = null;
    let deliveryError = null;
    try {
      const announceSignature = await this.#sign(announce);
      const payload = announceSignature === null ? { message: announce } : { message: announce, signature: announceSignature };
      response = await this.send(peer.url, "/mining/work", payload);
    } catch (error) {
      deliveryError = error;
      response = null;
      try { this.log(`mining work delivery failed: ${error?.code ?? error?.message ?? String(error)}`); } catch {}
    }
    if (deliveryError && !response) {
      this.#settle(job.jobId, new MiningP2PServiceError("MINING_P2P_DELIVERY_FAILED", `Mining work could not be delivered to the peer: ${deliveryError?.code ?? deliveryError?.message ?? String(deliveryError)}`));
    }
    if (response && typeof response === "object" && response.message !== undefined) {
      // A peer may solve the job inline and return the solution as the HTTP response.
      const result = this.handleSolution({
        peerId: peer.peerId,
        raw: response.message,
        config,
        currentTip: parentRef,
        expectedTarget: target,
      });
      if (!result.accepted) {
        this.#settle(job.jobId, new MiningP2PServiceError(
          typeof result.response?.reason === "string" ? result.response.reason : "MINING_P2P_REJECTED",
          "Mining peer rejected the announced work.",
        ));
      }
    } else if (!response) {
      this.#settle(job.jobId, new MiningP2PServiceError("MINING_P2P_DELIVERY_FAILED", "Mining work could not be delivered to the peer."));
    }

    const accepted = await solution;
    return attachAcceptedMiningWork(block, accepted, target, config.chainId);
  }

  #awaitSolution({ job, peer, target, timeoutMs, signal }) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        this.#settle(job.jobId, new MiningP2PServiceError("MINING_P2P_ABORTED", "Mining was cancelled before a solution arrived."));
      };
      const timer = setTimeout(() => {
        this.#settle(job.jobId, new MiningP2PServiceError("MINING_P2P_TIMEOUT", "Mining peer did not return a solution before the deadline."));
      }, timeoutMs);
      timer.unref?.();
      const entry = {
        peerId: peer.peerId,
        peerUrl: peer.url,
        job,
        target,
        timer,
        signal,
        onAbort,
        resolve,
        reject,
      };
      this.pending.set(job.jobId, entry);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  #settle(jobId, error = null, accepted = null) {
    const entry = this.pending.get(jobId);
    if (!entry) return;
    this.pending.delete(jobId);
    this.peerNonceUsage.delete(`${entry.peerId}:${jobId}`);
    this.leases.delete(jobId);
    clearTimeout(entry.timer);
    entry.signal?.removeEventListener("abort", entry.onAbort);
    this.broker.release(jobId);
    if (error) entry.reject(error);
    else entry.resolve(accepted);
  }

  // A peer submits a solution for a job this node announced. The broker enforces that the
  // job belongs to that peer and that the peer is under its submission quota; the registry
  // then enforces proof of work, the locally derived target, the current tip and single use.
  #backpressure(peerId) {
    const pq = this.peerQuota.checkMessage(String(peerId ?? "unknown"));
    if (!pq.ok) return pq;
    if (!this.#globalBudgetOk()) return { ok: false, code: "MINING_GLOBAL_RATE_LIMITED" };
    if (this.shareQueue.stats().queued >= this.shareQueue.capacity) {
      this.queueFullCount += 1;
      return { ok: false, code: "P2P_QUEUE_FULL" };
    }
    return { ok: true };
  }

  #globalBudgetOk() {
    const now = this.now();
    const st = this.globalMessageBudget;
    const windowStart = now - 1000;
    while (st.head < st.timestamps.length && st.timestamps[st.head] <= windowStart) st.head += 1;
    if (st.head > 64 && st.head * 2 > st.timestamps.length) {
      st.timestamps = st.timestamps.slice(st.head);
      st.head = 0;
    }
    if (st.timestamps.length - st.head >= st.perSec) return false;
    st.timestamps.push(now);
    return true;
  }

  handleSolution({ peerId, raw, config, currentTip, expectedTarget: target } = {}) {
    const bp = this.#backpressure(peerId);
    if (!bp.ok) {
      this.counters.rejected += 1;
      this.counters.backpressure += 1;
      try { this.miningMetricsState.recordRejected(bp.code); } catch {}
      return { accepted: false, response: this.rejectMessage(raw?.jobId, new MiningJobError(bp.code, "Mining request is throttled.")) };
    }
    const now = this.now();
    let message;
    try {
      message = this.#validate(raw, "WORK_SOLUTION", now);
    } catch (error) {
      this.counters.rejected += 1;
      return { accepted: false, response: this.rejectMessage(raw?.jobId, error) };
    }
    // B122: the signed sender must be the authenticated peer that submitted the share.
    if (message.senderNodeId !== peerId) {
      this.counters.rejected += 1;
      return {
        accepted: false,
        response: this.rejectMessage(message.jobId, new MiningJobError("MINING_MSG_SENDER_MISMATCH", "Share sender does not match the authenticated peer.")),
      };
    }
    // B122: a submission id is single-use, so a re-sent share with the same id is refused.
    if (this.seenSubmissionIds.has(message.submissionId)) {
      this.counters.rejected += 1;
      this.miningMetricsState.recordRejected("MINING_SOLUTION_DUPLICATE");
      this.miningMetricsState.recordDuplicate();
      return {
        accepted: false,
        response: this.rejectMessage(message.jobId, new MiningJobError("MINING_SOLUTION_DUPLICATE", "Mining solution has already been accepted.")),
      };
    }
    const solutionKey = `${message.jobId}:${message.nonce}`;
    const solutionHash = sha256Hex(`${message.jobId}:${message.nonce}`);
    const minerKey = sha256Hex(String(peerId ?? "unknown"));
    const evidenceKey = MiningEvidenceStore.evidenceKey({ solutionHash, jobId: message.jobId, minerKey, nonceStart: message.nonce, nonceCount: 1 });
    if (this.seenSolutionIds.has(solutionKey) || this.evidenceStore.has(evidenceKey)) {
      this.counters.rejected += 1;
      this.miningMetricsState.recordRejected("MINING_SOLUTION_DUPLICATE");
      this.miningMetricsState.recordDuplicate();
      try { this.log(`mining solution rejected: peer=${peerId} code=MINING_SOLUTION_DUPLICATE`); } catch {}
      return {
        accepted: false,
        response: this.rejectMessage(message.jobId, new MiningJobError("MINING_SOLUTION_DUPLICATE", "Mining solution has already been accepted.")),
      };
    }
    if (!this.pending.has(message.jobId)) {
      this.counters.rejected += 1;
      return {
        accepted: false,
        response: this.rejectMessage(message.jobId, new MiningJobError("MINING_BROKER_JOB_UNKNOWN", "Mining job is not active for this peer.")),
      };
    }
    // B122: per-peer nonce/unit cap per job. A flood of distinct nonces cannot
    // exceed the cap even while the broker window has budget left, and memory for
    // this table is released when the job settles.
    const usageKey = `${peerId}:${message.jobId}`;
    let usedNonces = this.peerNonceUsage.get(usageKey);
    if (!usedNonces) {
      usedNonces = new Set();
      this.peerNonceUsage.set(usageKey, usedNonces);
    }
    if (!usedNonces.has(message.nonce)) {
      if (usedNonces.size >= this.maxNoncesPerPeerPerJob) {
        this.counters.rejected += 1;
        return {
          accepted: false,
          response: this.rejectMessage(message.jobId, new MiningJobError("MINING_PEER_NONCE_LIMIT", "Peer exceeded its nonce cap for this job.")),
        };
      }
      usedNonces.add(message.nonce);
    }
    // Reject a job whose parent or height no longer matches the tip before the registry
    // prunes it, so the proposer and the miner see the true reason.
    const waiting = this.pending.get(message.jobId);
    if (waiting) {
      const tip = tipRef(currentTip);
      const job = waiting.job;
      if (job.height !== tip.height + 1 || job.parentHash !== tip.hash || job.timestamp <= tip.timestamp) {
        this.counters.rejected += 1;
        this.#settle(message.jobId, new MiningP2PServiceError("MINING_JOB_STALE", "Mining job no longer extends the current chain tip."));
        return {
          accepted: false,
          response: this.rejectMessage(message.jobId, new MiningJobError("MINING_JOB_STALE", "Mining job no longer extends the current chain tip.")),
        };
      }
    }
    let accepted;
    try {
      accepted = this.broker.submit(peerId, {
        jobId: message.jobId,
        nonce: message.nonce,
        config,
        currentTip: tipRef(currentTip),
        expectedTarget: target,
        now,
      });
    } catch (error) {
      const entry = this.pending.get(message.jobId);
      const mapped = error instanceof MiningJobError ? error
        : new MiningJobError("MINING_P2P_REJECTED", "Mining submission was rejected.");
      // A stale or expired job can never be accepted again: fail the waiting assembly now
      // instead of leaving it to its own timeout.
      if (["MINING_JOB_STALE", "MINING_JOB_EXPIRED", "MINING_JOB_WRONG_CHAIN", "MINING_JOB_TARGET_MISMATCH"].includes(mapped.code) && entry) {
        this.#settle(message.jobId, new MiningP2PServiceError(mapped.code, mapped.message));
      }
      this.counters.rejected += 1;
      return { accepted: false, response: this.rejectMessage(message.jobId, mapped) };
    }
    try { this.evidenceStore.add(evidenceKey, { jobId: message.jobId, minerKey, nonce: message.nonce, peerId }); }
    catch (error) {
      this.counters.rejected += 1;
      this.miningMetricsState.recordRejected(error?.code ?? "MINING_EVIDENCE_STORE_FULL");
      return { accepted: false, response: this.rejectMessage(message.jobId, new MiningJobError(error?.code ?? "MINING_EVIDENCE_STORE_FULL", "Evidence store is full.")) };
    }
    this.counters.accepted += 1;
    this.seenSolutionIds.add(solutionKey);
    if (this.seenSubmissionIds.size >= this.maxSeenSubmissions) this.seenSubmissionIds.delete(this.seenSubmissionIds.values().next().value);
    this.seenSubmissionIds.add(message.submissionId);
    this.miningMetricsState.recordAccepted();
    this.#settle(message.jobId, null, accepted);
    return {
      accepted: true,
      response: this.#message("WORK_STATUS", { jobId: message.jobId, status: "ACCEPTED" }, now),
    };
  }

  #validate(raw, expectedType, now) {
    const message = validateWorkMessage(raw, { now, chainId: this.chainId, genesisHash: this.genesisHash });
    if (message.type !== expectedType) throw new MiningProtocolError("MINING_MSG_TYPE_INVALID", "Unexpected mining message type.");
    if (message.hopCount > MAX_HOP_COUNT) throw new MiningProtocolError("MINING_MSG_HOP_INVALID", "Hop count out of bounds.");
    return message;
  }

  // Peer-miner side: answer an announced job with a solution for the exact header.
  // The target is re-derived locally: a proposer cannot make a peer mine an easier target.
  // A stale or mismatched job is refused with WORK_REJECT and nothing is solved.
  async answerWorkRequest({
    peerId,
    raw,
    config,
    currentTip,
    expectedTarget: target,
    maxAttempts = 200_000,
    signal,
  } = {}) {
    const now = this.now();
    const reject = (jobId, error) => ({ message: this.rejectMessage(jobId, error) });
    let announce;
    try {
      announce = this.#validate(raw, "WORK_ANNOUNCE", now);
    } catch (error) {
      return reject(raw?.jobId, error);
    }
    const tip = tipRef(currentTip);
    if (announce.height !== tip.height + 1 || announce.parentHash !== tip.hash) {
      return reject(announce.jobId, new MiningJobError("MINING_JOB_STALE", "Announced work does not extend the current tip."));
    }
    if (typeof target !== "bigint" || announce.target !== target.toString(16)) {
      return reject(announce.jobId, new MiningJobError("MINING_JOB_TARGET_MISMATCH", "Announced target differs from the locally derived chain target."));
    }
    if (typeof config?.chainId !== "string" || config.chainId !== this.chainId) {
      return reject(announce.jobId, new MiningJobError("MINING_JOB_WRONG_CHAIN", "Announced work belongs to another chain."));
    }
    let solved;
    try {
      solved = await mineAsync({
        chainId: this.chainId,
        height: announce.height,
        parentHash: announce.parentHash,
        merkleRoot: announce.merkleRoot,
        timestamp: announce.timestamp,
        target,
        nonce: 0,
      }, { maxAttempts, signal });
    } catch (error) {
      return reject(announce.jobId, new MiningJobError(
        error?.code === "POW_NOT_FOUND" ? "MINING_P2P_NO_SOLUTION" : "MINING_P2P_MINING_FAILED",
        "Peer could not produce a solution for this job.",
      ));
    }
    this.log(`solved announced mining job for peer ${peerId}`);
    const solution = this.#message("WORK_SOLUTION", {
      jobId: announce.jobId,
      nonce: solved.nonce,
      submissionId: announce.jobId,
    }, this.now());
    const signature = await this.#sign(solution);
    return signature === null ? { message: solution } : { message: solution, signature };
  }

  // A peer asks for a bounded nonce range of a job this node announced. The range never
  // exceeds MINING_NONCE_RANGE, never overlaps another range of the same job, and stops at
  // maxTotalPerJob so a peer cannot reserve the whole nonce space. Ownership and expiry still
  // come from the broker and the registry; the lease is only a search hint.
  handleWorkRequest({ peerId, raw, config } = {}) {
    const now = this.now();
    const reject = (jobId, error) => ({ accepted: false, response: this.rejectMessage(jobId, error) });
    let message;
    try {
      message = this.#validate(raw, "WORK_REQUEST", now);
    } catch (error) {
      return reject(raw?.jobId, error);
    }
    const entry = this.pending.get(message.jobId);
    if (!entry || entry.peerId !== peerId) {
      return reject(message.jobId, new MiningJobError("MINING_BROKER_JOB_UNKNOWN", "Mining job is not active for this peer."));
    }
    if (typeof config?.chainId !== "string" || config.chainId !== this.chainId) {
      return reject(message.jobId, new MiningJobError("MINING_JOB_WRONG_CHAIN", "Mining job belongs to another chain."));
    }
    if (entry.job.expiresAt <= now) {
      return reject(message.jobId, new MiningJobError("MINING_JOB_EXPIRED", "Mining job has expired."));
    }
    if (this.leaseStore !== null) {
      let usage;
      try {
        usage = this.leaseStore.leaseUsage(message.jobId, this.proposerEpoch);
      } catch (error) {
        return reject(message.jobId, new MiningJobError(
          typeof error?.code === "string" && error.code.startsWith("MINING_") ? error.code : "MINING_P2P_LEASE_STORE_UNAVAILABLE",
          "Mining lease store is unavailable.",
        ));
      }
      if (usage.count >= MINING_NONCE_RANGE.maxLeasesPerJob) {
        return reject(message.jobId, new MiningJobError("MINING_BROKER_BACKPRESSURE", "This job already handed out the maximum number of nonce ranges."));
      }
      const remaining = MINING_NONCE_RANGE.maxTotalPerJob - usage.allocated;
      if (remaining <= 0) {
        return reject(message.jobId, new MiningJobError("MINING_BROKER_BACKPRESSURE", "This job already handed out its whole nonce range budget."));
      }
      const nonceCount = Math.min(MINING_NONCE_RANGE.rangeSize, remaining);
      const minerId = sha256Hex(`snn-p2p-miner-v1|${peerId}`);
      const requestId = sha256Hex(`snn-p2p-range-v1|${message.jobId}|${peerId}|${randomUUID()}`);
      let lease;
      try {
        lease = this.leaseStore.allocateLease({
          jobId: message.jobId,
          proposerEpoch: this.proposerEpoch,
          minerId,
          requestId,
          nonceCount,
          expiresAt: entry.job.expiresAt,
          now,
        });
      } catch (error) {
        return reject(message.jobId, new MiningJobError(
          typeof error?.code === "string" && error.code.startsWith("MINING_") ? error.code : "MINING_P2P_LEASE_STORE_UNAVAILABLE",
          "Nonce range lease could not be allocated.",
        ));
      }
      return {
        accepted: true,
        response: this.#message("WORK_RESPONSE", {
          jobId: message.jobId,
          nonceStart: lease.nonceStart,
          nonceCount: lease.nonceCount,
          leaseId: lease.leaseId,
        }, now),
      };
    }
    const lease = this.leases.get(message.jobId) ?? { next: 0, allocated: 0, byPeer: new Map() };
    const perPeer = lease.byPeer.get(peerId) ?? 0;
    if (lease.byPeer.size >= MINING_NONCE_RANGE.maxLeasesPerJob || perPeer >= MINING_NONCE_RANGE.maxLeasesPerJob) {
      return reject(message.jobId, new MiningJobError("MINING_BROKER_BACKPRESSURE", "This job already handed out the maximum number of nonce ranges."));
    }
    const remaining = MINING_NONCE_RANGE.maxTotalPerJob - lease.allocated;
    if (remaining <= 0) {
      return reject(message.jobId, new MiningJobError("MINING_BROKER_BACKPRESSURE", "This job already handed out its whole nonce range budget."));
    }
    const nonceCount = Math.min(MINING_NONCE_RANGE.rangeSize, remaining);
    const nonceStart = lease.next;
    lease.next += nonceCount;
    lease.allocated += nonceCount;
    lease.byPeer.set(peerId, perPeer + 1);
    this.leases.set(message.jobId, lease);
    const leaseId = sha256Hex(`snn-mining-range-v1:${message.jobId}:${peerId}:${nonceStart}:${nonceCount}`);
    return {
      accepted: true,
      response: this.#message("WORK_RESPONSE", {
        jobId: message.jobId,
        nonceStart,
        nonceCount,
        leaseId,
      }, now),
    };
  }

  // B87: receive and verify a mining job broadcast by a peer. The message shape,
  // chain, genesis, sender, expiry, target and stale-height rules are checked before
  // the job is stored. Forged or stale jobs are rejected with a named reason and
  // the attempt is logged. Returns a result object instead of throwing.
  #normalizeBroadcastInput(input, extra = {}) {
    const value = (input && typeof input === "object") ? { ...input, ...extra } : { raw: input, ...extra };
    const peerId = value.peerId ?? value.peer ?? value.from ?? value.sender ?? value.senderNodeId ?? "unknown";
    const raw = value.raw ?? value.message ?? value.job ?? value.payload ?? value.announce ?? value.announcement ?? value;
    const now = Number.isSafeInteger(value.now) ? value.now : this.now();
    const currentTip = value.currentTip ?? value.tip ?? value.parent ?? null;
    const config = value.config ?? extra.config ?? null;
    const expectedTarget = value.expectedTarget ?? value.target ?? extra.expectedTarget ?? null;
    return { peerId, raw, now, currentTip, config, expectedTarget, value };
  }

  receiveBroadcastJob(...args) {
    let input = args[0];
    if (typeof input === "string") {
      input = { peerId: input, raw: args[1], currentTip: args[2], expectedTarget: args[3], config: args[4], now: args[5] };
    }
    const { peerId, raw, now, currentTip, config, expectedTarget } = this.#normalizeBroadcastInput(input);
    const reject = (code, message, jobId = null) => {
      this.broadcastRejected += 1;
      try { this.log(`mining broadcast rejected: peer=${peerId} code=${code}`); } catch {}
      return {
        accepted: false,
        ok: false,
        reason: code,
        code,
        response: this.rejectMessage(jobId, new MiningJobError(code, message)),
      };
    };
    if (!this.admission.allow(typeof peerId === "string" ? peerId : "unknown", "WORK_ANNOUNCE", now)) {
      return reject("MINING_MESSAGE_RATE_LIMITED", "Mining broadcast rate limit exceeded.");
    }
    let message;
    try {
      message = validateBroadcastJob(raw, {
        now,
        chainId: this.chainId,
        genesisHash: this.genesisHash,
        currentTip,
        maxAgeMs: this.jobMaxAgeMs,
        heightWindow: this.jobHeightWindow,
        expectedTarget,
      });
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "MINING_P2P_REJECTED";
      return reject(code, error?.message ?? "Mining broadcast rejected.", raw?.jobId);
    }
    // Chain/network context is already checked by validateWorkMessage; make the
    // height rule explicit for receivers that pass a current tip.
    if (currentTip && isStaleMiningJob(message, currentTip, {
      now,
      maxAgeMs: this.jobMaxAgeMs,
      heightWindow: this.jobHeightWindow,
    })) {
      return reject("MINING_JOB_STALE", "Broadcast mining job no longer extends the current tip.", message.jobId);
    }
    if (this.broadcastJobs.has(message.jobId)) {
      this.broadcastRejected += 1;
      try { this.log(`mining broadcast rejected: peer=${peerId} code=MINING_JOB_DUPLICATE`); } catch {}
      return {
        accepted: false,
        ok: false,
        reason: "MINING_JOB_DUPLICATE",
        code: "MINING_JOB_DUPLICATE",
        duplicate: true,
        response: this.rejectMessage(message.jobId, new MiningJobError("MINING_JOB_DUPLICATE", "Mining job is already known to this node.")),
      };
    }
    this.broadcastJobs.set(message.jobId, message);
    this.broadcastAccepted += 1;
    try { this.log(`mining broadcast accepted: peer=${peerId} job=${message.jobId}`); } catch {}
    return {
      accepted: true,
      ok: true,
      reason: null,
      code: null,
      duplicate: false,
      message,
      response: this.#message("WORK_STATUS", { jobId: message.jobId, status: "ACCEPTED" }, now),
    };
  }

  // Register a miner identity for a peer without a node-local lease coordinator.
  // The limit is per peer/address and fails closed when exceeded.
  registerMinerIdentity(peerId, minerId) {
    if (typeof peerId !== "string" || peerId.length === 0) fail("MINING_P2P_PEER_INVALID", "Mining peer identity is invalid.");
    if (typeof minerId !== "string" || minerId.length === 0) fail("MINING_P2P_MINER_INVALID", "Mining miner identity is invalid.");
    const set = this.minerIdentitiesByPeer.get(peerId) ?? new Set();
    if (!set.has(minerId) && set.size >= this.maxMinerIdentitiesPerPeer) {
      try { this.log(`mining identity rejected: peer=${peerId} code=MINING_P2P_IDENTITY_LIMIT`); } catch {}
      fail("MINING_P2P_IDENTITY_LIMIT", "Too many miner identities for this peer.");
    }
    set.add(minerId);
    this.minerIdentitiesByPeer.set(peerId, set);
    this.miningMetricsState.setPeerIdentities(peerId, set.size);
    this.miningMetricsState.setPeerWeight(peerId, set.size);
    return { ok: true, peerId, minerId, count: set.size };
  }

  hasMinerIdentityForPeer(peerId, minerId) {
    return (this.minerIdentitiesByPeer.get(peerId) ?? new Set()).has(minerId);
  }

  // Job selection is proof/solution based and does not depend on a single lease distributor.
  selectMiningJob(candidates = [...this.broadcastJobs.values()]) {
    const list = Array.isArray(candidates) ? candidates : [...this.broadcastJobs.values()];
    const now = this.now();
    const usable = list.filter((job) => !isStaleMiningJob(job, null, {
      now,
      maxAgeMs: this.jobMaxAgeMs,
      heightWindow: this.jobHeightWindow,
    }));
    if (usable.length === 0) return null;
    // Prefer jobs that already carry a valid solution marker; never rank by work height.
    const withSolution = usable.filter((job) => typeof job?.solution === "string" || typeof job?.proof === "string");
    const pool = withSolution.length > 0 ? withSolution : usable;
    return pool[0] ?? null;
  }

  chooseMiningJob(...args) { return this.selectMiningJob(...args); }
  selectJob(...args) { return this.selectMiningJob(...args); }
  chooseJob(...args) { return this.selectMiningJob(...args); }
  selectJobFromPeers(...args) { return this.selectMiningJob(...args); }

  handleBroadcastJob(...args) { return this.receiveBroadcastJob(...args); }
  acceptBroadcastJob(...args) { return this.receiveBroadcastJob(...args); }
  receiveJob(...args) { return this.receiveBroadcastJob(...args); }
  handleJobBroadcast(...args) { return this.receiveBroadcastJob(...args); }
  acceptJobBroadcast(...args) { return this.receiveBroadcastJob(...args); }
  ingestBroadcastJob(...args) { return this.receiveBroadcastJob(...args); }
  onBroadcastJob(...args) { return this.receiveBroadcastJob(...args); }

  validateBroadcastJob(...args) {
    let input = args[0];
    if (typeof input === "string") {
      input = { raw: args[1] ?? args[0], chainId: args[2], genesisHash: args[3], currentTip: args[4], expectedTarget: args[5], now: args[6] };
      // If first arg is raw message, support validateBroadcastJob(raw, options)
      if (input.raw === undefined) input.raw = args[0];
    }
    const opts = (input && typeof input === "object" && (input.raw !== undefined || input.message !== undefined || input.job !== undefined))
      ? input : { raw: args[0], ...(args[1] || {}) };
    const raw = opts.raw ?? opts.message ?? opts.job ?? opts.payload ?? args[0];
    return validateBroadcastJob(raw, {
      now: opts.now ?? this.now(),
      chainId: opts.chainId ?? this.chainId,
      genesisHash: opts.genesisHash ?? this.genesisHash,
      currentTip: opts.currentTip ?? opts.tip ?? null,
      maxAgeMs: opts.maxAgeMs ?? this.jobMaxAgeMs,
      heightWindow: opts.heightWindow ?? this.jobHeightWindow,
      expectedTarget: opts.expectedTarget ?? opts.target ?? null,
    });
  }
  verifyBroadcastJob(...args) {
    const result = this.receiveBroadcastJob(...args);
    if (!result.accepted) throw new MiningP2PServiceError(result.reason, "Mining broadcast job rejected.");
    return result;
  }
  assertBroadcastJob(...args) { return this.verifyBroadcastJob(...args); }
  checkBroadcastJob(...args) { return this.verifyBroadcastJob(...args); }

  // B87: broadcast an announcement to a bounded peer subset.
  async broadcastJob({ peers = [], message = null, announce = null, config = null, currentTip = null, expectedTarget = null } = {}) {
    const msg = announce ?? message;
    if (!Array.isArray(peers) || peers.length === 0) fail("MINING_P2P_NO_PEERS", "No trusted mining peer is available.");
    const results = [];
    for (const peer of peers) {
      if (peer === null || typeof peer !== "object" || typeof peer.peerId !== "string" || typeof peer.url !== "string") {
        fail("MINING_P2P_PEER_INVALID", "Mining peer record is malformed.");
      }
      let delivered = null;
      let error = null;
      try { delivered = await this.send(peer.url, "/mining/work", { message: msg }); } catch (e) { error = e; }
      results.push({ peerId: peer.peerId, delivered: !!delivered, error });
    }
    return { peers: results.length, delivered: results.filter((r) => r.delivered).length, results };
  }

  async relayShare(...args) {
    let share = null;
    let peers = [];
    let originPeerId = null;
    if (args.length === 1 && args[0] && typeof args[0] === "object" && ("share" in args[0] || "peers" in args[0])) {
      share = args[0].share ?? args[0].message ?? null;
      peers = Array.isArray(args[0].peers) ? args[0].peers : [];
      originPeerId = args[0].originPeerId ?? args[0].origin ?? null;
    } else {
      share = args[0];
      peers = Array.isArray(args[1]) ? args[1] : [];
      originPeerId = args[2] ?? null;
    }
    if (!share || typeof share !== "object" || typeof share.shareId !== "string") {
      fail("MINING_P2P_SHARE_INVALID", "Mining share is invalid.");
    }
    if (this.relayedShares.has(share.shareId)) {
      return { delivered: 0, peers: peers.length, duplicate: true, targets: [] };
    }
    if (this.relayedShares.size >= this.maxRelayedShares) {
      const first = this.relayedShares.values().next().value;
      this.relayedShares.delete(first);
    }
    this.relayedShares.add(share.shareId);
    const results = [];
    for (const peer of peers) {
      if (peer === null || typeof peer !== "object" || typeof peer.peerId !== "string" || typeof peer.url !== "string") {
        fail("MINING_P2P_PEER_INVALID", "Mining peer record is malformed.");
      }
      let delivered = null;
      let error = null;
      try { delivered = await this.send(peer.url, "/mining/share", { share }); } catch (e) { error = e; }
      results.push({ peerId: peer.peerId, delivered: !!delivered, error });
    }
    const targets = peers.map((p) => p.peerId);
    return { peers: peers.length, delivered: results.filter((r) => r.delivered).length, duplicate: false, targets, results };
  }
  forwardShare(...args) { return this.relayShare(...args); }

  // Bounded status for operators. No keys, signatures, peer addresses or job IDs are exposed.
  status({ height = null, tipHash = null } = {}) {
    const stats = this.broker.stats();
    return Object.freeze({
      chainId: this.chainId,
      height,
      tipHash,
      peers: stats.peers,
      jobs: stats.jobs,
      pending: this.pending.size,
      announced: this.counters.announced,
      accepted: this.counters.accepted,
      rejected: this.counters.rejected,
      backpressure: this.counters.backpressure,
      queueFull: this.queueFullCount,
      queue: this.shareQueue.stats(),
      limits: stats.limits,
    });
  }

  miningMetrics() {
    this.miningMetricsState.acceptedShares = this.counters.accepted;
    this.miningMetricsState.rejectedShares = this.counters.rejected;
    // Keep the recorded duplicate count; do not overwrite it with the accepted-solution set size.
    for (const [peer, set] of this.minerIdentitiesByPeer) {
      this.miningMetricsState.setPeerIdentities(peer, set.size);
      this.miningMetricsState.setPeerWeight(peer, set.size);
    }
    return this.miningMetricsState.snapshot();
  }
  metrics() { return this.miningMetrics(); }
  auditShareWeight(args) { return auditShareWeight(args); }

  close() {
    this.closed = true;
    for (const jobId of [...this.pending.keys()]) {
      this.#settle(jobId, new MiningP2PServiceError("MINING_P2P_CLOSED", "Mining P2P service stopped."));
    }
    return true;
  }
}

export { MINING_BROKER_LIMITS };

export * from "./p2p/mining-share-protocol.js";

MiningP2PService.prototype.relay = MiningP2PService.prototype.relayShare;
