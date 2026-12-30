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
import { randomUUID } from "node:crypto";
import {
  MiningProtocolError,
  createWorkMessage,
  validateWorkMessage,
  MAX_HOP_COUNT,
  MAX_MESSAGE_BYTES,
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
    maxMessageBytes = MAX_MESSAGE_BYTES,
    messageTtlMs = 30_000,
    now = Date.now,
    log = () => {},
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
    this.now = now;
    this.log = log;
    this.sequence = 0;
    this.pending = new Map(); // jobId -> { peerId, peerUrl, resolve, reject, timer, target }
    this.leases = new Map(); // jobId -> { next, allocated, byPeer: Map<peerId, count> }
    this.leaseStore = null;
    this.proposerEpoch = 0;
    this.counters = { announced: 0, accepted: 0, rejected: 0 };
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

    // Round-robin keeps one peer from receiving every job while honest peers stay idle.
    const peer = peers[this.rotation % peers.length];
    this.rotation += 1;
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
      response = await this.send(peer.url, "/mining/work", { message: announce });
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
  handleSolution({ peerId, raw, config, currentTip, expectedTarget: target } = {}) {
    const now = this.now();
    let message;
    try {
      message = this.#validate(raw, "WORK_SOLUTION", now);
    } catch (error) {
      this.counters.rejected += 1;
      return { accepted: false, response: this.rejectMessage(raw?.jobId, error) };
    }
    if (!this.pending.has(message.jobId)) {
      this.counters.rejected += 1;
      return {
        accepted: false,
        response: this.rejectMessage(message.jobId, new MiningJobError("MINING_BROKER_JOB_UNKNOWN", "Mining job is not active for this peer.")),
      };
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
    this.counters.accepted += 1;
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
    return {
      message: this.#message("WORK_SOLUTION", {
        jobId: announce.jobId,
        nonce: solved.nonce,
        submissionId: announce.jobId,
      }, this.now()),
    };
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
      limits: stats.limits,
    });
  }

  close() {
    this.closed = true;
    for (const jobId of [...this.pending.keys()]) {
      this.#settle(jobId, new MiningP2PServiceError("MINING_P2P_CLOSED", "Mining P2P service stopped."));
    }
    return true;
  }
}

export { MINING_BROKER_LIMITS };
