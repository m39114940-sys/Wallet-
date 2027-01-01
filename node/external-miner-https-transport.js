// Standalone HTTPS transport for external proof-of-work miners.
// It is deliberately separate from the validator mTLS server. Legacy mode accepts { jobId, nonce }.
// Opt-in durable lease mode accepts { jobId, nonce, minerId, leaseId } and allocates leases from a
// DurableMiningLeaseStore. One proposer owns one active job at a time; every solution is verified
// before it can resolve it.
import https from "node:https";
import { createHash } from "node:crypto";
import { validateWork, PowError } from "../chain/pow.js";
import { P2PConnectionLimiter, P2POutstandingLimiter, BoundedQueue, normalizeP2PAbuseLimits } from "./p2p-abuse-limits.js";
import { MiningLeaseCoordinator, leaseSubmissionHash } from "./mining-lease-coordinator.js";
import { MiningEvidenceStore, MiningMetrics } from "./mining-evidence-store.js";
import { SecurityPipeline } from "./security-pipeline.js";
import { P2PRateLimiter } from "./p2p-rate-limits.js";
import { P2PDDoSGuard } from "./p2p-ddos-guard.js";

const MAX_BODY_BYTES = 1024;
const JOB_ID = /^[0-9a-f]{64}$/;
const MINER_ID = /^[0-9a-f]{64}$/;
const LEASE_ID = /^[0-9a-f]{64}$/;
const NONCE_LIMIT = Number.MAX_SAFE_INTEGER;
const MAX_LEASE_NONCE_COUNT = 1_000_000;
const LEASE_REQUEST_DOMAIN = "SNN-MINING-LEASE-REQUEST-V1|";
const TLS_OPTIONS = Object.freeze({ minVersion: "TLSv1.3", maxVersion: "TLSv1.3" });

function send(res, status, body, headers = {}) {
  const payload = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
    ...headers,
  });
  res.end(payload);
}

function sha256Hex(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function leaseRequestId(jobId, minerId, slot) {
  return sha256Hex(`${LEASE_REQUEST_DOMAIN}${jobId}|${minerId}|${slot}`);
}

function leaseStoreCode(error) {
  if (error?.code === "MINING_LEASE_STORE_WRITE_FAILED" ||
      error?.code === "MINING_LEASE_STORE_SIDECAR_WRITE_FAILED" ||
      error?.code === "MINING_LEASE_STORE_IO_ERROR") {
    return "MINER_LEASE_STORE_ERROR";
  }
  return typeof error?.code === "string" && error.code.startsWith("MINING_")
    ? error.code
    : "MINER_LEASE_STORE_ERROR";
}

function leaseStoreStatus(code) {
  if (code === "MINING_LEASE_EXPIRED" || code === "MINING_JOB_EXPIRED") return 410;
  if (code === "MINER_LEASE_STORE_ERROR" || code.includes("LEDGER") ||
      code === "MINING_LEASE_STORE_FULL" || code === "MINING_LEASE_STORE_CLOSED" ||
      code === "MINING_LEASE_STORE_POISONED" || code === "MINING_LEASE_STORE_IO_ERROR" ||
      code === "MINING_JOB_TABLE_FULL") return 503;
  return 409;
}

function validateProofOfWork(job, nonce) {
  validateWork({
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: BigInt("0x" + job.target),
    nonce,
  }, BigInt("0x" + job.target), job.chainId);
}

async function readSubmission(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      const error = new Error("Request body exceeds the mining transport limit.");
      error.code = "MINER_BODY_TOO_LARGE";
      throw error;
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body is not valid JSON.");
    error.code = "MINER_BAD_JSON";
    throw error;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    const error = new Error("Submission must be a JSON object.");
    error.code = "MINER_BAD_SUBMISSION";
    throw error;
  }
  const descriptors = Object.getOwnPropertyDescriptors(body);
  const keys = Reflect.ownKeys(descriptors);
  const hasLease = Object.hasOwn(body, "minerId") || Object.hasOwn(body, "leaseId");
  const expected = hasLease ? ["jobId", "nonce", "minerId", "leaseId"] : ["jobId", "nonce"];
  if (keys.length !== expected.length || expected.some((key) => !keys.includes(key)) ||
      keys.some((key) => typeof key !== "string" || !descriptors[key].enumerable ||
        !Object.hasOwn(descriptors[key], "value"))) {
    const error = new Error("Submission must contain jobId and nonce, with minerId and leaseId supplied together.");
    error.code = "MINER_BAD_SUBMISSION";
    throw error;
  }
  const { jobId, nonce, minerId, leaseId } = body;
  if (typeof jobId !== "string" || !JOB_ID.test(jobId) ||
      !Number.isSafeInteger(nonce) || nonce < 0 || nonce > NONCE_LIMIT ||
      (hasLease && (typeof minerId !== "string" || !MINER_ID.test(minerId) ||
        typeof leaseId !== "string" || !LEASE_ID.test(leaseId)))) {
    const error = new Error("Submission fields are malformed.");
    error.code = "MINER_BAD_SUBMISSION";
    throw error;
  }
  return { jobId, nonce, ...(hasLease ? { minerId, leaseId } : {}) };
}

function createRateLimiter({ burst, refillPerSecond, maxBuckets }) {
  const buckets = new Map();
  let lastNow = 0;
  return (key) => {
    const now = Math.max(Date.now(), lastNow);
    lastNow = now;
    let bucket = buckets.get(key);
    if (!bucket) {
      while (buckets.size >= maxBuckets) {
        const oldest = buckets.entries().next().value;
        if (!oldest || now - oldest[1].at <= 60_000) return false;
        buckets.delete(oldest[0]);
      }
      bucket = { tokens: burst, at: now };
    } else {
      bucket.tokens = Math.min(burst, bucket.tokens + ((now - bucket.at) * refillPerSecond) / 1000);
      bucket.at = now;
      buckets.delete(key);
    }
    if (bucket.tokens < 1) {
      buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    buckets.set(key, bucket);
    return true;
  };
}

export class ExternalMinerTransportError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ExternalMinerTransportError";
    this.code = code;
  }
}

export class ExternalMinerHttpsTransport {
  constructor({
    tlsOptions,
    maxBuckets = 10_000,
    burst = 30,
    refillPerSecond = 10,
    maxConnections = 1_000,
    maxConnectionsPerPeer = 64,
    maxOutstandingRequestsPerPeer = 16,
    maxOutstandingRequestsTotal = 64,
    maxConcurrentRequests = 32,
    maxQueueLength = 32,
    log = () => {},
    leaseStore = null,
    proposerEpoch = 0,
    leaseNonceCount = MAX_LEASE_NONCE_COUNT,
    leaseCoordinator = null,
    leaseRewardUnits = 1n,
    leaseMaxJobs = 256,
    nodeLocalLeaseCoordinator = true,
    disableNodeLocalLeaseCoordinator = false,
    allowNodeLocalLeaseCoordinator = null,
    evidenceStore = null,
    miningMetrics = null,
  } = {}) {
    if (tlsOptions === null || typeof tlsOptions !== "object" ||
        typeof tlsOptions.key !== "string" || tlsOptions.key.length === 0 ||
        typeof tlsOptions.cert !== "string" || tlsOptions.cert.length === 0) {
      throw new ExternalMinerTransportError("MINER_TLS_REQUIRED", "A dedicated HTTPS key and certificate are required.");
    }
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1 ||
        !Number.isSafeInteger(burst) || burst < 1 ||
        !Number.isSafeInteger(refillPerSecond) || refillPerSecond < 1 ||
        !Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 100_000) {
      throw new ExternalMinerTransportError("MINER_LIMIT_CONFIG_INVALID", "Mining transport limits are invalid.");
    }
    if (typeof log !== "function") {
      throw new ExternalMinerTransportError("MINER_LIMIT_CONFIG_INVALID", "Mining transport logger is invalid.");
    }
    let sharedLimits;
    try {
      sharedLimits = normalizeP2PAbuseLimits({
        maxConnectionsGlobal: maxConnections,
        maxConnectionsPerPeer,
        maxOutstandingRequestsPerPeer,
        maxOutstandingRequestsTotal,
        maxConcurrentRequests,
        maxQueueLength,
      });
    } catch {
      throw new ExternalMinerTransportError("MINER_LIMIT_CONFIG_INVALID", "Mining transport abuse limits are invalid.");
    }
    if (leaseStore !== null && (typeof leaseStore !== "object" ||
        typeof leaseStore.allocateLease !== "function" ||
        typeof leaseStore.acceptSubmission !== "function" ||
        typeof leaseStore.getLease !== "function")) {
      throw new ExternalMinerTransportError("MINER_LEASE_STORE_INVALID", "Mining lease store does not implement the required contract.");
    }
    if (!Number.isSafeInteger(proposerEpoch) || proposerEpoch < 0) {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Mining proposer epoch is invalid.");
    }
    if (!Number.isSafeInteger(leaseNonceCount) || leaseNonceCount < 1 || leaseNonceCount > MAX_LEASE_NONCE_COUNT) {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Mining lease nonce count is invalid.");
    }
    if (typeof leaseRewardUnits !== "bigint" || leaseRewardUnits < 0n) {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Mining lease reward units are invalid.");
    }
    if (!Number.isSafeInteger(leaseMaxJobs) || leaseMaxJobs < 1 || leaseMaxJobs > 4096) {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Mining lease job table size is invalid.");
    }
    if (typeof nodeLocalLeaseCoordinator !== "boolean") {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Node-local lease coordinator flag is invalid.");
    }
    if (typeof disableNodeLocalLeaseCoordinator !== "boolean") {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Node-local lease coordinator disable flag is invalid.");
    }
    if (allowNodeLocalLeaseCoordinator !== null && typeof allowNodeLocalLeaseCoordinator !== "boolean") {
      throw new ExternalMinerTransportError("MINER_LEASE_CONFIG_INVALID", "Node-local lease coordinator allow flag is invalid.");
    }
    if (leaseCoordinator !== null &&
        (typeof leaseCoordinator !== "object" ||
          typeof leaseCoordinator.issueJob !== "function" ||
          typeof leaseCoordinator.allocateLease !== "function" ||
          typeof leaseCoordinator.acceptSolution !== "function")) {
      throw new ExternalMinerTransportError("MINER_LEASE_COORDINATOR_INVALID", "Mining lease coordinator does not implement the required contract.");
    }
    if (leaseCoordinator !== null && leaseStore === null) {
      throw new ExternalMinerTransportError("MINER_LEASE_STORE_INVALID", "A mining lease coordinator requires the durable lease store.");
    }
    this.tlsOptions = {
      key: tlsOptions.key,
      cert: tlsOptions.cert,
      ...(tlsOptions.ca ? { ca: tlsOptions.ca } : {}),
      ...(tlsOptions.passphrase ? { passphrase: tlsOptions.passphrase } : {}),
      ...(tlsOptions.ciphers ? { ciphers: tlsOptions.ciphers } : {}),
      ...(tlsOptions.secureOptions !== undefined ? { secureOptions: tlsOptions.secureOptions } : {}),
      ...TLS_OPTIONS,
      requestCert: false,
      rejectUnauthorized: true,
    };
    this.rateLimiter = new P2PRateLimiter({ ratePerSec: refillPerSecond, burst, now: () => Date.now() });
    this.ddosGuard = new P2PDDoSGuard({ maxMessageBytes: MAX_BODY_BYTES, ratePerSec: refillPerSecond, burst, rateCheck: (peerId) => this.rateLimiter.allow(peerId), now: () => Date.now() });
    this.securityPipeline = new SecurityPipeline({ name: "external-miner-https", now: () => Date.now(), limits: { maxMessageBytes: MAX_BODY_BYTES }, ddosGuard: this.ddosGuard });
    // Thin compatibility wrapper for old callers; the pipeline is the only authority.
    this.allow = (key) => {
      try { this.securityPipeline.runSync({ peerId: key ?? "unknown", size: 0 }, () => {}); return true; }
      catch { return false; }
    };
    this.maxConnections = maxConnections;
    this.limits = sharedLimits;
    this.log = log;
    this.logReject = (code, peer) => {
      try { this.log(`p2p-reject code=${code} peer=${peer ?? "unknown"}`); } catch { /* logging must not break request handling */ }
    };
    this.connections = new P2PConnectionLimiter({
      maxPerPeer: sharedLimits.maxConnectionsPerPeer,
      maxGlobal: sharedLimits.maxConnectionsGlobal,
    });
    this.outstanding = new P2POutstandingLimiter({
      maxPerPeer: sharedLimits.maxOutstandingRequestsPerPeer,
      maxTotal: sharedLimits.maxOutstandingRequestsTotal,
    });
    this.dispatch = new BoundedQueue({
      maxConcurrent: sharedLimits.maxConcurrentRequests,
      maxLength: sharedLimits.maxQueueLength,
    });
    this.leaseStore = leaseStore;
    this.proposerEpoch = proposerEpoch;
    this.leaseNonceCount = leaseNonceCount;
    const allowLocal = allowNodeLocalLeaseCoordinator === null
      ? (nodeLocalLeaseCoordinator && !disableNodeLocalLeaseCoordinator)
      : allowNodeLocalLeaseCoordinator;
    if (leaseCoordinator !== null) {
      this.leaseCoordinator = leaseCoordinator;
    } else if (leaseStore !== null && allowLocal) {
      this.leaseCoordinator = new MiningLeaseCoordinator({
        leaseStore,
        proposerEpoch,
        leaseNonceCount,
        rewardUnits: leaseRewardUnits,
        maxJobs: leaseMaxJobs,
      });
    } else {
      this.leaseCoordinator = null;
    }
    this.nodeLocalLeaseCoordinatorEnabled = allowLocal;
    this.evidenceStore = (evidenceStore instanceof MiningEvidenceStore) ? evidenceStore : new MiningEvidenceStore({ maxEntries: 100_000, evictionPolicy: "oldest-first" });
    this.miningMetricsState = (miningMetrics instanceof MiningMetrics) ? miningMetrics : new MiningMetrics();
    this.active = null;
    this.server = null;
    this.closed = false;
    this.provider = this.provider.bind(this);
  }

  provider(job, { signal, acceptSolution = null } = {}) {
    if (this.closed) return Promise.reject(new ExternalMinerTransportError("MINER_TRANSPORT_CLOSED", "Mining transport is closed."));
    if (this.active !== null) return Promise.reject(new ExternalMinerTransportError("MINER_JOB_BUSY", "This proposer already has an active mining job."));
    if (acceptSolution !== null && typeof acceptSolution !== "function") {
      return Promise.reject(new ExternalMinerTransportError("MINER_ACCEPTANCE_CALLBACK_INVALID", "Mining acceptance callback is invalid."));
    }
    if (signal !== undefined && (signal === null || typeof signal.aborted !== "boolean" ||
        typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function")) {
      return Promise.reject(new ExternalMinerTransportError("MINER_SIGNAL_INVALID", "Mining cancellation signal is invalid."));
    }
    if (this.leaseCoordinator !== null) {
      try {
        this.leaseCoordinator.issueJob(job, { now: Date.now() });
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return new Promise((resolve, reject) => {
      const entry = { job, resolve, reject, signal, acceptSolution, accepting: false, onAbort: null };
      const finish = (error, result) => {
        if (this.active !== entry) return false;
        this.active = null;
        signal?.removeEventListener("abort", entry.onAbort);
        if (error) reject(error);
        else resolve(result);
        return true;
      };
      entry.finish = finish;
      entry.onAbort = () => finish(new ExternalMinerTransportError("MINER_JOB_CANCELLED", "Mining job was cancelled by its proposer."));
      this.active = entry;
      if (signal?.aborted) {
        entry.onAbort();
        return;
      }
      signal?.addEventListener("abort", entry.onAbort, { once: true });
    });
  }

  handler = (req, res) => {
    const remote = req.socket.remoteAddress ?? "unknown";
    const declaredHeader = req.headers?.["content-length"];
    if (declaredHeader !== undefined) {
      const declared = Number(declaredHeader);
      if (!Number.isSafeInteger(declared) || declared < 0) {
        this.logReject("MINER_BAD_REQUEST", remote);
        return send(res, 400, { error: "invalid content-length", code: "MINER_BAD_REQUEST" });
      }
      if (declared > MAX_BODY_BYTES) {
        this.logReject("MINER_BODY_TOO_LARGE", remote);
        return send(res, 413, { error: "Request body exceeds the mining transport limit.", code: "MINER_BODY_TOO_LARGE" });
      }
    }
    let declaredSize = 0;
    if (declaredHeader !== undefined) {
      const declared = Number(declaredHeader);
      if (Number.isSafeInteger(declared) && declared >= 0) declaredSize = declared;
    }
    try {
      this.securityPipeline.runSync({ peerId: remote, size: declaredSize, ddosSize: declaredSize }, () => {});
    } catch (error) {
      const code = (error && typeof error.code === "string") ? error.code : "RATE_LIMITED";
      this.logReject(code, remote);
      if (code === "P2P_MESSAGE_TOO_LARGE" || code === "MINER_BODY_TOO_LARGE") {
        return send(res, 413, { error: "request body too large", code: "MINER_BODY_TOO_LARGE" });
      }
      return send(res, 429, { error: "rate limited", code: "RATE_LIMITED" }, { "retry-after": "1" });
    }
    const admitted = this.outstanding.admit(remote);
    if (!admitted.ok) {
      this.logReject(admitted.code, remote);
      return send(res, 429, { error: "too many outstanding requests", code: admitted.code }, { "retry-after": "1" });
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.outstanding.release(remote);
    };
    res.once?.("finish", release);
    res.once?.("close", release);
    try {
      this.dispatch.submit(() => this.processRequest(req, res)).catch(() => {
        if (!res.headersSent) send(res, 500, { error: "internal error", code: "MINER_INTERNAL" });
        else res.destroy();
      }).finally(release);
    } catch (error) {
      release();
      this.logReject("P2P_QUEUE_FULL", remote);
      return send(res, 503, { error: "request queue is full", code: "P2P_QUEUE_FULL" }, { "retry-after": "1" });
    }
  };

  async processRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, "https://miner.invalid");
    } catch {
      return send(res, 400, { error: "request target is invalid", code: "MINER_BAD_REQUEST_TARGET" });
    }
    if (req.method === "GET" && url.pathname === "/job") {
      const active = this.active;
      if (!active) return send(res, 204, null);
      if (active.job.expiresAt <= Date.now()) {
        active.finish(new ExternalMinerTransportError("MINER_JOB_EXPIRED", "Mining job expired."));
        return send(res, 410, { error: "job expired", code: "JOB_EXPIRED" });
      }
      if (this.leaseStore === null) return send(res, 200, active.job);
      const minerIds = url.searchParams.getAll("minerId");
      const renewValues = url.searchParams.getAll("renew");
      if (minerIds.length > 1 || renewValues.length > 1 ||
          (minerIds.length === 1 && !MINER_ID.test(minerIds[0])) ||
          (renewValues.length === 1 && renewValues[0] !== "1")) {
        return send(res, 400, { error: "miner lease query is invalid", code: "MINER_LEASE_REQUEST_INVALID" });
      }
      if (minerIds.length === 0) {
        return send(res, 400, { error: "minerId is required for lease allocation", code: "MINER_LEASE_REQUIRED" });
      }
      const minerId = minerIds[0];
      const slot = renewValues[0] === "1" ? "renew" : "initial";
      let lease;
      try {
        lease = this.leaseCoordinator.allocateLease({
          jobId: active.job.jobId,
          minerId,
          requestId: leaseRequestId(active.job.jobId, minerId, slot),
          leaseNonceCount: this.leaseNonceCount,
          now: Date.now(),
        });
      } catch (error) {
        const code = leaseStoreCode(error);
        return send(res, leaseStoreStatus(code), {
          error: "nonce lease could not be durably allocated",
          code,
        });
      }
      return send(res, 200, {
        ...active.job,
        leaseId: lease.leaseId,
        nonceStart: lease.nonceStart,
        nonceCount: lease.nonceCount,
      });
    }
    if (req.method === "POST" && url.pathname === "/solution") {
      let submission;
      try {
        submission = await readSubmission(req);
      } catch (error) {
        const status = error.code === "MINER_BODY_TOO_LARGE" ? 413 : 400;
        this.logReject(error.code ?? "MINER_BAD_REQUEST", req.socket.remoteAddress ?? "unknown");
        return send(res, status, { error: error.message, code: error.code ?? "MINER_BAD_REQUEST" });
      }
      if (this.leaseStore !== null) {
        if (!submission.minerId) {
          return send(res, 400, { error: "minerId and leaseId are required", code: "MINER_LEASE_REQUIRED" });
        }
        const now = Date.now();
        let lease;
        try {
          lease = this.leaseStore.getLease(submission.leaseId);
        } catch (error) {
          const code = leaseStoreCode(error);
          return send(res, leaseStoreStatus(code), { error: "lease store is unavailable", code });
        }
        if (!lease || lease.jobId !== submission.jobId ||
            lease.proposerEpoch !== this.proposerEpoch || lease.minerId !== submission.minerId) {
          return send(res, 409, { error: "solution is outside the assigned miner lease", code: "MINER_LEASE_INVALID" });
        }
        const hashValue = leaseSubmissionHash(submission.jobId, submission.nonce);
        const terminal = { accepted: true, finalized: false, jobId: submission.jobId };
        if (lease.status === "accepted") {
          try {
            const stored = this.leaseStore.acceptSubmission({
              jobId: submission.jobId,
              proposerEpoch: this.proposerEpoch,
              leaseId: submission.leaseId,
              minerId: submission.minerId,
              nonce: submission.nonce,
              hash: hashValue,
              response: terminal,
              now,
            });
            return send(res, 200, stored);
          } catch (error) {
            const code = leaseStoreCode(error);
            return send(res, leaseStoreStatus(code), {
              error: "solution conflicts with the accepted lease result",
              code,
            });
          }
        }
        if (submission.nonce < lease.nonceStart ||
            submission.nonce >= lease.nonceStart + lease.nonceCount) {
          return send(res, 409, { error: "solution is outside the assigned miner lease", code: "MINER_LEASE_INVALID" });
        }
        if (now >= lease.expiresAt) {
          return send(res, 410, { error: "mining lease expired", code: "MINING_LEASE_EXPIRED" });
        }
        const active = this.active;
        if (!active || active.job.jobId !== submission.jobId) {
          return send(res, 409, { error: "unknown or stale mining job", code: "JOB_NOT_ACTIVE" });
        }
        if (active.job.expiresAt <= now) {
          active.finish(new ExternalMinerTransportError("MINER_JOB_EXPIRED", "Mining job expired."));
          return send(res, 410, { error: "job expired", code: "JOB_EXPIRED" });
        }
        try {
          validateProofOfWork(active.job, submission.nonce);
        } catch (error) {
          const code = error instanceof PowError ? error.code : "MINER_BAD_PROOF";
          return send(res, 400, { error: "proof of work is invalid", code });
        }
        if (active.accepting) {
          return send(res, 409, { error: "a solution for this job is already being accepted", code: "MINER_SUBMISSION_IN_PROGRESS" });
        }
        active.accepting = true;
        if (typeof active.acceptSolution !== "function") {
          active.finish(new ExternalMinerTransportError(
            "MINER_DURABLE_ACCEPTANCE_UNAVAILABLE",
            "The proposer did not provide a durable acceptance callback.",
          ));
          return send(res, 503, { error: "durable acceptance is unavailable", code: "MINER_DURABLE_ACCEPTANCE_UNAVAILABLE" });
        }
        try {
          // Complete the proposer's acceptance callback before the durable lease record.
          // Lease mode treats the lease journal as the authoritative terminal response.
          await active.acceptSolution(submission.nonce);
        } catch (error) {
          const code = typeof error?.code === "string" ? error.code : "MINER_DURABLE_ACCEPTANCE_FAILED";
          const status = code === "MINING_STORE_FULL" || code === "MINING_STORE_INVALID" ? 503
            : code === "MINING_JOB_EXPIRED" ? 410 : 409;
          active.finish(new ExternalMinerTransportError(
            "MINER_DURABLE_ACCEPTANCE_FAILED",
            "Mining solution could not be durably accepted.",
          ));
          return send(res, status, { error: "solution could not be durably accepted", code });
        }
        let result;
        try {
          result = this.leaseCoordinator.acceptSolution({
            jobId: submission.jobId,
            leaseId: submission.leaseId,
            minerId: submission.minerId,
            nonce: submission.nonce,
            now: Date.now(),
          });
        } catch (error) {
          const code = leaseStoreCode(error);
          active.finish(new ExternalMinerTransportError(
            "MINER_DURABLE_ACCEPTANCE_FAILED",
            "Mining solution could not be durably accepted.",
          ));
          return send(res, leaseStoreStatus(code), { error: "solution could not be durably accepted", code });
        }
        active.finish(null, { nonce: submission.nonce });
        return send(res, 200, result.response);
      }
      const active = this.active;
      if (!active || active.job.jobId !== submission.jobId) {
        return send(res, 409, { error: "unknown or stale mining job", code: "JOB_NOT_ACTIVE" });
      }
      if (active.job.expiresAt <= Date.now()) {
        active.finish(new ExternalMinerTransportError("MINER_JOB_EXPIRED", "Mining job expired."));
        return send(res, 410, { error: "job expired", code: "JOB_EXPIRED" });
      }
      try {
        validateProofOfWork(active.job, submission.nonce);
      } catch (error) {
        const code = error instanceof PowError ? error.code : "MINER_BAD_PROOF";
        return send(res, 400, { error: "proof of work is invalid", code });
      }
      // Serialize competing submissions for the same active job. A duplicate
      // request must not be able to fail the first request after it has begun
      // the durable acceptance transition.
      if (active.accepting) {
        return send(res, 409, { error: "a solution for this job is already being accepted", code: "MINER_SUBMISSION_IN_PROGRESS" });
      }
      active.accepting = true;
      if (typeof active.acceptSolution !== "function") {
        active.finish(new ExternalMinerTransportError(
          "MINER_DURABLE_ACCEPTANCE_UNAVAILABLE",
          "The proposer did not provide a durable acceptance callback.",
        ));
        return send(res, 503, { error: "durable acceptance is unavailable", code: "MINER_DURABLE_ACCEPTANCE_UNAVAILABLE" });
      }
      try {
        // Do not acknowledge a solution until the proposer has completed its
        // durable single-use replay check. The HTTP response is still local
        // acceptance, not validator consensus finality.
        await active.acceptSolution(submission.nonce);
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : "MINER_DURABLE_ACCEPTANCE_FAILED";
        const status = code === "MINING_STORE_FULL" || code === "MINING_STORE_INVALID" ? 503
          : code === "MINING_JOB_EXPIRED" ? 410 : 409;
        active.finish(new ExternalMinerTransportError(
          "MINER_DURABLE_ACCEPTANCE_FAILED",
          "Mining solution could not be durably accepted.",
        ));
        return send(res, status, { error: "solution could not be durably accepted", code });
      }
      active.finish(null, { nonce: submission.nonce });
      return send(res, 200, { accepted: true, finalized: false, jobId: submission.jobId });
    }
    return send(res, 404, { error: "not found", code: "NOT_FOUND" });
  }

  securityPipelineReport() { return this.securityPipeline.report(); }

  listen({ port, host = "0.0.0.0" }) {
    if (this.closed) throw new ExternalMinerTransportError("MINER_TRANSPORT_CLOSED", "Mining transport is closed.");
    if (this.server) throw new ExternalMinerTransportError("MINER_TRANSPORT_ALREADY_LISTENING", "Mining transport is already listening.");
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535 || typeof host !== "string" || host.length === 0) {
      throw new ExternalMinerTransportError("MINER_LISTEN_CONFIG_INVALID", "Mining transport listen address is invalid.");
    }
    this.server = https.createServer({ ...this.tlsOptions, maxHeaderSize: 8_192 }, this.handler);
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 10_000;
    this.server.keepAliveTimeout = 5_000;
    this.server.maxHeadersCount = 32;
    this.server.maxRequestsPerSocket = 100;
    this.server.timeout = 15_000;
    this.server.p2pAbuseStats = () => ({
      connections: this.connections.stats(),
      outstanding: this.outstanding.stats(),
      queue: this.dispatch.stats(),
    });
    this.server.on("connection", (socket) => {
      const peer = socket.remoteAddress ?? "unknown";
      const admission = this.connections.admit(peer);
      if (!admission.ok) {
        this.logReject(admission.code, peer);
        socket.destroy();
        return;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.connections.release(peer);
      };
      socket.once("close", release);
    });
    this.server.on("clientError", (_error, socket) => socket.destroy());
    this.server.listen(port, host);
    return this.server;
  }

  address() {
    return this.server?.address() ?? null;
  }

  close() {
    this.closed = true;
    if (this.active) {
      this.active.finish(new ExternalMinerTransportError("MINER_TRANSPORT_CLOSED", "Mining transport closed while a job was active."));
    }
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}
