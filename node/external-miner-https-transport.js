// Standalone HTTPS transport for external proof-of-work miners.
// It is deliberately separate from validator mTLS; lease-aware clients submit { jobId, nonce, minerId, leaseId }.
// One proposer owns one active job at a time; every solution is verified before it can resolve it.
import https from "node:https";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { validateWork, PowError } from "../chain/pow.js";

const MAX_BODY_BYTES = 1024;
const JOB_ID = /^[0-9a-f]{64}$/;
const NONCE_LIMIT = Number.MAX_SAFE_INTEGER;
const NONCE_LEASE_SIZE = 1_000_000;
const MAX_MINER_LEASES = 10_000;
const MINER_ID = /^[0-9a-f]{32}$/;
const TLS_OPTIONS = Object.freeze({ minVersion: "TLSv1.3", maxVersion: "TLSv1.3" });

function send(res, status, body) {
  const payload = body === null ? "" : JSON.stringify(body);
  res.writeHead(status, {
    "cache-control": "no-store",
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

const MINER_ASSETS = new Map([
  ["/", ["../miner/index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["../miner/index.html", "text/html; charset=utf-8"]],
  ["/browser-miner.css", ["../miner/browser-miner.css", "text/css; charset=utf-8"]],
  ["/browser-miner-ui.js", ["../miner/browser-miner-ui.js", "text/javascript; charset=utf-8"]],
  ["/browser-miner-worker.js", ["../miner/browser-miner-worker.js", "text/javascript; charset=utf-8"]],
  ["/browser-pow.js", ["../miner/browser-pow.js", "text/javascript; charset=utf-8"]],
  ["/browser-miner-checkpoint.js", ["../miner/browser-miner-checkpoint.js", "text/javascript; charset=utf-8"]],
]);

function sendMinerAsset(res, asset) {
  const [relativePath, contentType] = asset;
  const body = readFileSync(new URL(relativePath, import.meta.url));
  res.writeHead(200, {
    "cache-control": "no-store",
    "content-type": contentType,
    "content-length": body.length,
    "content-security-policy": "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
  });
  res.end(body);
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
  const legacyKeys = ["jobId", "nonce"];
  const leaseKeys = ["jobId", "nonce", "minerId", "leaseId"];
  const hasLease = Object.hasOwn(body, "minerId") || Object.hasOwn(body, "leaseId");
  const expected = hasLease ? leaseKeys : legacyKeys;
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
        typeof leaseId !== "string" || !/^[0-9a-f]{32}$/.test(leaseId)))) {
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
    ipBurst = 300,
    ipRefillPerSecond = 100,
    maxConnections = 1_000,
  } = {}) {
    if (tlsOptions === null || typeof tlsOptions !== "object" ||
        typeof tlsOptions.key !== "string" || tlsOptions.key.length === 0 ||
        typeof tlsOptions.cert !== "string" || tlsOptions.cert.length === 0) {
      throw new ExternalMinerTransportError("MINER_TLS_REQUIRED", "A dedicated HTTPS key and certificate are required.");
    }
    if (!Number.isSafeInteger(maxBuckets) || maxBuckets < 1 ||
        !Number.isSafeInteger(burst) || burst < 1 ||
        !Number.isSafeInteger(refillPerSecond) || refillPerSecond < 1 ||
        !Number.isSafeInteger(ipBurst) || ipBurst < 1 ||
        !Number.isSafeInteger(ipRefillPerSecond) || ipRefillPerSecond < 1 ||
        !Number.isSafeInteger(maxConnections) || maxConnections < 1 || maxConnections > 100_000) {
      throw new ExternalMinerTransportError("MINER_LIMIT_CONFIG_INVALID", "Mining transport limits are invalid.");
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
    this.allow = createRateLimiter({ burst, refillPerSecond, maxBuckets });
    this.allowIp = createRateLimiter({ burst: ipBurst, refillPerSecond: ipRefillPerSecond, maxBuckets });
    this.maxConnections = maxConnections;
    this.active = null;
    this.completed = new Map();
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
    return new Promise((resolve, reject) => {
      const entry = { job, resolve, reject, signal, acceptSolution, accepting: false, onAbort: null, leases: new Map(), nextNonce: 0 };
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

  handler = async (req, res) => {
    const remote = req.socket.remoteAddress ?? "unknown";
    let url;
    try {
      url = new URL(req.url, "https://miner.invalid");
    } catch {
      return send(res, 400, { error: "request target is invalid", code: "MINER_BAD_REQUEST_TARGET" });
    }
    const requestedMinerId = req.method === "GET" && url.pathname === "/job"
      ? url.searchParams.get("minerId")
      : null;
    if (!this.allowIp(remote)) return send(res, 429, { error: "IP rate limited", code: "RATE_LIMITED" });
    const rateKey = typeof requestedMinerId === "string" && MINER_ID.test(requestedMinerId)
      ? `miner:${requestedMinerId}`
      : remote;
    if (!this.allow(rateKey)) return send(res, 429, { error: "miner rate limited", code: "RATE_LIMITED" });
    if (req.method === "GET" && MINER_ASSETS.has(url.pathname)) {
      return sendMinerAsset(res, MINER_ASSETS.get(url.pathname));
    }
    if (req.method === "GET" && url.pathname === "/solution-status") {
      const jobId = url.searchParams.get("jobId");
      if (typeof jobId !== "string" || !JOB_ID.test(jobId)) {
        return send(res, 400, { error: "job ID is invalid", code: "MINER_BAD_JOB_ID" });
      }
      const completed = this.completed.get(jobId);
      if (completed && completed.expiresAt > Date.now()) {
        return send(res, 200, { status: "accepted", jobId, nonce: completed.nonce, finalized: false });
      }
      if (completed) this.completed.delete(jobId);
      return send(res, 404, { status: "unknown", jobId });
    }
    if (req.method === "GET" && url.pathname === "/job") {
      const active = this.active;
      if (!active) return send(res, 204, null);
      if (active.job.expiresAt <= Date.now()) {
        active.finish(new ExternalMinerTransportError("MINER_JOB_EXPIRED", "Mining job expired."));
        return send(res, 410, { error: "job expired", code: "JOB_EXPIRED" });
      }
      const minerIds = url.searchParams.getAll("minerId");
      const renewValues = url.searchParams.getAll("renew");
      if (minerIds.length > 1 || renewValues.length > 1 ||
          (minerIds.length === 1 && !MINER_ID.test(minerIds[0])) ||
          (renewValues.length === 1 && renewValues[0] !== "1")) {
        return send(res, 400, { error: "miner lease query is invalid", code: "MINER_LEASE_REQUEST_INVALID" });
      }
      if (minerIds.length === 0) return send(res, 200, active.job);
      const minerId = minerIds[0];
      const renew = renewValues[0] === "1";
      let lease = active.leases.get(minerId);
      if (lease && !renew) return send(res, 200, { ...active.job, ...lease });
      if (lease) active.leases.delete(minerId);
      if (active.leases.size >= MAX_MINER_LEASES ||
          active.nextNonce > NONCE_LIMIT - NONCE_LEASE_SIZE) {
        return send(res, 503, { error: "nonce lease capacity is exhausted", code: "MINER_LEASE_CAPACITY" });
      }
      lease = {
        leaseId: randomBytes(16).toString("hex"),
        nonceStart: active.nextNonce,
        nonceCount: NONCE_LEASE_SIZE,
      };
      active.nextNonce += NONCE_LEASE_SIZE;
      active.leases.set(minerId, lease);
      return send(res, 200, { ...active.job, ...lease });
    }
    if (req.method === "POST" && url.pathname === "/solution") {
      let submission;
      try {
        submission = await readSubmission(req);
      } catch (error) {
        const status = error.code === "MINER_BODY_TOO_LARGE" ? 413 : 400;
        return send(res, status, { error: error.message, code: error.code ?? "MINER_BAD_REQUEST" });
      }
      const completed = this.completed.get(submission.jobId);
      if (completed && completed.expiresAt > Date.now()) {
        if (completed.nonce === submission.nonce) {
          return send(res, 200, { accepted: true, finalized: false, jobId: submission.jobId, duplicate: true });
        }
        return send(res, 409, { error: "a different solution was already accepted for this job", code: "JOB_ALREADY_ACCEPTED" });
      }
      if (completed) this.completed.delete(submission.jobId);
      const active = this.active;
      if (!active || active.job.jobId !== submission.jobId) {
        return send(res, 409, { error: "unknown or stale mining job", code: "JOB_NOT_ACTIVE" });
      }
      if (submission.minerId) {
        const lease = active.leases.get(submission.minerId);
        if (!lease || lease.leaseId !== submission.leaseId ||
            submission.nonce < lease.nonceStart ||
            submission.nonce >= lease.nonceStart + lease.nonceCount) {
          return send(res, 409, { error: "solution is outside the assigned miner lease", code: "MINER_LEASE_INVALID" });
        }
      }
      if (active.job.expiresAt <= Date.now()) {
        active.finish(new ExternalMinerTransportError("MINER_JOB_EXPIRED", "Mining job expired."));
        return send(res, 410, { error: "job expired", code: "JOB_EXPIRED" });
      }
      try {
        const job = active.job;
        validateWork({
          chainId: job.chainId,
          height: job.height,
          parentHash: job.parentHash,
          merkleRoot: job.merkleRoot,
          timestamp: job.timestamp,
          target: BigInt("0x" + job.target),
          nonce: submission.nonce,
        }, BigInt("0x" + job.target), job.chainId);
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
      // Keep a bounded idempotency record so a miner can safely retry after a lost HTTP response.
      this.completed.set(submission.jobId, {
        nonce: submission.nonce,
        expiresAt: Math.max(active.job.expiresAt, Date.now() + 60_000),
      });
      while (this.completed.size > 10_000) this.completed.delete(this.completed.keys().next().value);
      active.finish(null, { nonce: submission.nonce });
      return send(res, 200, { accepted: true, finalized: false, jobId: submission.jobId });
    }
    return send(res, 404, { error: "not found", code: "NOT_FOUND" });
  };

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
    this.server.maxConnections = this.maxConnections;
    this.server.maxRequestsPerSocket = 100;
    this.server.timeout = 15_000;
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
