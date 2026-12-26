// Reference Node.js miner client for the standalone HTTPS job/solution protocol.
// Uses normal TLS certificate verification; never disables certificate validation.
// Lease mode is opt-in. Without a lease option, the legacy two-field protocol is unchanged.
import https from "node:https";
import { randomInt } from "node:crypto";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import { mineAsync } from "../chain/pow.js";

const JOB_DOMAIN = "snn-mining-job-v1";
const MAX_JOB_TTL_MS = 60_000;
const MAX_RESPONSE_BYTES = 8_192;
const MAX_LEASE_NONCE_COUNT = 1_000_000;
const HASH = /^[0-9a-f]{64}$/;
const TARGET = /^(?:[1-9a-f][0-9a-f]{0,63})$/;
const JOB_KEYS = Object.freeze([
  "version", "chainId", "height", "parentHash", "merkleRoot",
  "timestamp", "target", "issuedAt", "expiresAt", "jobId",
]);
const LEASE_JOB_KEYS = Object.freeze([...JOB_KEYS, "leaseId", "nonceStart", "nonceCount"]);

export class ExternalMinerClientError extends Error {
  constructor(code, message, status = null, serverCode = null) {
    super(message);
    this.name = "ExternalMinerClientError";
    this.code = code;
    this.status = status;
    this.serverCode = serverCode;
  }
}

function serverErrorCode(response) {
  return typeof response?.body?.code === "string" ? response.body.code : null;
}

function endpoint(baseUrl, path) {
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new ExternalMinerClientError("MINER_URL_INVALID", "Mining endpoint URL is invalid.");
  }
  if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
    throw new ExternalMinerClientError("MINER_URL_INVALID", "Mining endpoint must be a clean HTTPS URL.");
  }
  return new URL(path, base);
}

function requestJson(baseUrl, path, { method = "GET", body, signal, timeoutMs = 10_000, ca, servername } = {}) {
  const target = endpoint(baseUrl, path);
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(target, {
      method,
      agent: false,
      signal,
      timeout: timeoutMs,
      ...(ca ? { ca } : {}),
      ...(servername ? { servername } : {}),
      headers: payload === null ? { accept: "application/json" } : {
        accept: "application/json",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      },
    }, (res) => {
      let size = 0;
      const chunks = [];
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_RESPONSE_BYTES) {
          req.destroy(new ExternalMinerClientError("MINER_RESPONSE_TOO_LARGE", "Mining server response exceeds the size limit."));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let parsed = null;
        if (text) {
          try { parsed = JSON.parse(text); } catch {
            reject(new ExternalMinerClientError("MINER_BAD_RESPONSE", "Mining server returned invalid JSON.", res.statusCode));
            return;
          }
        }
        resolve({ status: res.statusCode, body: parsed });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new ExternalMinerClientError("MINER_REQUEST_TIMEOUT", "Mining server request timed out.")));
    req.on("error", reject);
    req.end(payload ?? undefined);
  });
}

function validateLeaseFetchOption(lease) {
  if (lease === null || typeof lease !== "object" || Array.isArray(lease)) {
    throw new ExternalMinerClientError("MINER_LEASE_CONFIG_INVALID", "Mining lease options are invalid.");
  }
  const keys = Object.keys(lease);
  if (keys.some((key) => key !== "minerId" && key !== "renew") ||
      typeof lease.minerId !== "string" || !HASH.test(lease.minerId) ||
      (lease.renew !== undefined && typeof lease.renew !== "boolean")) {
    throw new ExternalMinerClientError("MINER_LEASE_CONFIG_INVALID", "Mining lease options are invalid.");
  }
  return { minerId: lease.minerId, renew: lease.renew === true };
}

function validateLeaseSubmitOption(lease) {
  if (lease === null || typeof lease !== "object" || Array.isArray(lease)) {
    throw new ExternalMinerClientError("MINER_LEASE_CONFIG_INVALID", "Mining lease submission options are invalid.");
  }
  const keys = Object.keys(lease);
  if (keys.length !== 2 || !keys.includes("minerId") || !keys.includes("leaseId") ||
      typeof lease.minerId !== "string" || !HASH.test(lease.minerId) ||
      typeof lease.leaseId !== "string" || !HASH.test(lease.leaseId)) {
    throw new ExternalMinerClientError("MINER_LEASE_CONFIG_INVALID", "Mining lease submission options are invalid.");
  }
  return { minerId: lease.minerId, leaseId: lease.leaseId };
}

function validateJob(job, now = Date.now(), { lease = false } = {}) {
  const keys = lease ? LEASE_JOB_KEYS : JOB_KEYS;
  if (job === null || typeof job !== "object" || Array.isArray(job) ||
      Object.keys(job).length !== keys.length || keys.some(key => !Object.hasOwn(job, key)) ||
      job.version !== 1 ||
      typeof job.chainId !== "string" || job.chainId.length < 1 || job.chainId.length > 128 ||
      !Number.isSafeInteger(job.height) || job.height < 1 ||
      typeof job.parentHash !== "string" || !HASH.test(job.parentHash) ||
      typeof job.merkleRoot !== "string" || !HASH.test(job.merkleRoot) ||
      !Number.isSafeInteger(job.timestamp) || job.timestamp < 1 ||
      typeof job.target !== "string" || !TARGET.test(job.target) ||
      !Number.isSafeInteger(job.issuedAt) || job.issuedAt < 1 ||
      !Number.isSafeInteger(job.expiresAt) || job.expiresAt < 1 ||
      job.expiresAt <= job.issuedAt || job.expiresAt - job.issuedAt > MAX_JOB_TTL_MS ||
      typeof job.jobId !== "string" || !HASH.test(job.jobId)) {
    throw new ExternalMinerClientError(lease ? "MINER_LEASE_INVALID" : "MINER_JOB_INVALID",
      "Mining server returned an invalid or expired job.");
  }
  if (job.expiresAt <= now || job.issuedAt > now) {
    throw new ExternalMinerClientError(lease ? "MINER_LEASE_EXPIRED" : "MINER_JOB_INVALID",
      lease ? "Mining lease has expired." : "Mining server returned an invalid or expired job.");
  }
  const fields = {
    version: job.version,
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: job.target,
    issuedAt: job.issuedAt,
    expiresAt: job.expiresAt,
  };
  const expectedId = sha256Hex(JOB_DOMAIN + ":" + canonicalJson(fields));
  if (expectedId !== job.jobId) {
    throw new ExternalMinerClientError("MINER_JOB_COMMITMENT_INVALID", "Mining job commitment does not match its fields.");
  }
  if (lease) {
    if (typeof job.leaseId !== "string" || !HASH.test(job.leaseId) ||
        !Number.isSafeInteger(job.nonceStart) || job.nonceStart < 0 ||
        !Number.isSafeInteger(job.nonceCount) || job.nonceCount < 1 ||
        job.nonceCount > MAX_LEASE_NONCE_COUNT ||
        !Number.isSafeInteger(job.nonceStart + job.nonceCount)) {
      throw new ExternalMinerClientError("MINER_LEASE_INVALID", "Mining server returned an invalid nonce lease.");
    }
  }
  return job;
}

export async function fetchExternalMiningJob(baseUrl, options = {}) {
  const { lease = null, ...requestOptions } = options;
  if (lease === null) {
    const response = await requestJson(baseUrl, "/job", requestOptions);
    if (response.status === 204) return null;
    if (response.status !== 200) {
      throw new ExternalMinerClientError("MINER_FETCH_FAILED", "Mining server did not provide a job.", response.status, serverErrorCode(response));
    }
    return validateJob(response.body);
  }
  const leaseOptions = validateLeaseFetchOption(lease);
  const path = `/job?minerId=${leaseOptions.minerId}${leaseOptions.renew ? "&renew=1" : ""}`;
  const response = await requestJson(baseUrl, path, requestOptions);
  if (response.status === 204) return null;
  if (response.status === 410) {
    throw new ExternalMinerClientError("MINER_LEASE_EXPIRED", "Mining lease or job expired.", response.status, serverErrorCode(response));
  }
  if (response.status !== 200) {
    throw new ExternalMinerClientError("MINER_FETCH_FAILED", "Mining server did not provide a leased job.", response.status, serverErrorCode(response));
  }
  return validateJob(response.body, Date.now(), { lease: true });
}

export async function submitExternalMiningSolution(baseUrl, jobId, nonce, options = {}) {
  const { lease = null, ...requestOptions } = options;
  if (typeof jobId !== "string" || !HASH.test(jobId) || !Number.isSafeInteger(nonce) || nonce < 0) {
    throw new ExternalMinerClientError("MINER_SOLUTION_INVALID", "Mining solution fields are invalid.");
  }
  if (lease === null) {
    const response = await requestJson(baseUrl, "/solution", {
      ...requestOptions,
      method: "POST",
      body: { jobId, nonce },
    });
    if (response.status === 200 && response.body?.accepted === true && response.body?.finalized === false && response.body.jobId === jobId) {
      return { accepted: true, finalized: false };
    }
    if (response.status === 409 || response.status === 410) return { accepted: false, stale: true };
    if (response.status === 429) return { accepted: false, rateLimited: true };
    throw new ExternalMinerClientError("MINER_SUBMIT_FAILED", "Mining server rejected the solution.", response.status);
  }
  const leaseOptions = validateLeaseSubmitOption(lease);
  const response = await requestJson(baseUrl, "/solution", {
    ...requestOptions,
    method: "POST",
    body: { jobId, nonce, minerId: leaseOptions.minerId, leaseId: leaseOptions.leaseId },
  });
  const code = serverErrorCode(response);
  if (response.status === 200 && response.body?.accepted === true && response.body?.finalized === false && response.body.jobId === jobId) {
    return { accepted: true, finalized: false };
  }
  if (response.status === 410 || code === "MINING_LEASE_EXPIRED" || code === "JOB_EXPIRED") {
    throw new ExternalMinerClientError("MINER_LEASE_EXPIRED", "Mining lease expired; solution was not accepted.", response.status, code);
  }
  if (response.status === 409) {
    throw new ExternalMinerClientError("MINER_LEASE_LOST", "Mining lease was rejected or lost; refusing to retry as a plain submission.", response.status, code);
  }
  throw new ExternalMinerClientError("MINER_SUBMIT_FAILED", "Mining server rejected the leased solution.", response.status, code);
}

function wait(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ExternalMinerClientError("MINER_ABORTED", "Mining was cancelled."));
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new ExternalMinerClientError("MINER_ABORTED", "Mining was cancelled."));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function isAbort(error, signal) {
  return signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

async function runLeaseMiner({
  url,
  signal,
  pollIntervalMs,
  maxAttempts,
  chunkSize,
  onStatus,
  ca,
  servername,
  lease,
}) {
  const tls = { signal, ca, servername };
  const { minerId } = validateLeaseFetchOption(lease);
  let acceptedCount = 0;
  while (!signal?.aborted) {
    let job;
    try {
      job = await fetchExternalMiningJob(url, { ...tls, lease: { minerId } });
    } catch (error) {
      if (isAbort(error, signal)) return { acceptedCount, aborted: true };
      if (error?.status === 429) {
        try { await wait(Math.max(pollIntervalMs, 1_000), signal); } catch {
          return { acceptedCount, aborted: true };
        }
        continue;
      }
      if (error?.code === "MINER_LEASE_EXPIRED") {
        onStatus({ state: "lease_expired" });
        try { await wait(pollIntervalMs, signal); } catch {
          return { acceptedCount, aborted: true };
        }
        continue;
      }
      throw error;
    }
    if (!job) {
      try { await wait(pollIntervalMs, signal); } catch {
        return { acceptedCount, aborted: true };
      }
      continue;
    }
    let current = job;
    let slot = "initial";
    while (!signal?.aborted) {
      if (Date.now() >= current.expiresAt) {
        onStatus({ state: "lease_expired", height: current.height, jobId: current.jobId, leaseId: current.leaseId });
        try { await wait(pollIntervalMs, signal); } catch {
          return { acceptedCount, aborted: true };
        }
        break;
      }
      onStatus({
        state: "mining",
        height: current.height,
        jobId: current.jobId,
        leaseId: current.leaseId,
        nonceStart: current.nonceStart,
        nonceCount: current.nonceCount,
      });
      const header = {
        chainId: current.chainId,
        height: current.height,
        parentHash: current.parentHash,
        merkleRoot: current.merkleRoot,
        timestamp: current.timestamp,
        target: BigInt("0x" + current.target),
      };
      let nextNonce = current.nonceStart;
      let remaining = current.nonceCount;
      let proof = null;
      while (remaining > 0 && !signal?.aborted && Date.now() < current.expiresAt) {
        const attempts = Math.min(maxAttempts, remaining);
        try {
          proof = await mineAsync(header, { startNonce: nextNonce, maxAttempts: attempts, chunkSize, signal });
          break;
        } catch (error) {
          if (error?.code === "POW_ABORTED" || signal?.aborted) {
            return { acceptedCount, aborted: true };
          }
          if (error?.code !== "POW_NOT_FOUND") throw error;
          nextNonce += attempts;
          remaining -= attempts;
        }
      }
      if (signal?.aborted) return { acceptedCount, aborted: true };
      if (Date.now() >= current.expiresAt) {
        onStatus({ state: "lease_expired", height: current.height, jobId: current.jobId, leaseId: current.leaseId });
        try { await wait(pollIntervalMs, signal); } catch {
          return { acceptedCount, aborted: true };
        }
        break;
      }
      if (!proof) {
        if (slot === "initial") {
          let renewed;
          try {
            renewed = await fetchExternalMiningJob(url, { ...tls, lease: { minerId, renew: true } });
          } catch (error) {
            if (isAbort(error, signal)) return { acceptedCount, aborted: true };
            throw error;
          }
          if (!renewed ||
              renewed.jobId !== current.jobId ||
              renewed.leaseId === current.leaseId ||
              renewed.nonceStart < current.nonceStart + current.nonceCount) {
            throw new ExternalMinerClientError("MINER_LEASE_INVALID", "Mining lease renewal is invalid.");
          }
          current = renewed;
          slot = "renew";
          continue;
        }
        throw new ExternalMinerClientError("MINER_LEASE_EXHAUSTED", "Mining nonce lease range is exhausted.");
      }
      if (Date.now() >= current.expiresAt) {
        onStatus({ state: "lease_expired", height: current.height, jobId: current.jobId, leaseId: current.leaseId });
        try { await wait(pollIntervalMs, signal); } catch {
          return { acceptedCount, aborted: true };
        }
        break;
      }
      let result;
      try {
        result = await submitExternalMiningSolution(url, current.jobId, proof.nonce, {
          ...tls,
          lease: { minerId, leaseId: current.leaseId },
        });
      } catch (error) {
        if (isAbort(error, signal)) return { acceptedCount, aborted: true };
        throw error;
      }
      if (result.accepted) {
        acceptedCount += 1;
        onStatus({
          state: "accepted",
          finality: "local-durable",
          height: current.height,
          jobId: current.jobId,
          leaseId: current.leaseId,
          nonce: proof.nonce,
        });
      }
      break;
    }
  }
  return { acceptedCount, aborted: true };
}

export async function runExternalMiner({
  url,
  signal,
  pollIntervalMs = 2_000,
  maxAttempts = 1_000_000,
  chunkSize = 2_048,
  workerId = 0,
  workerCount = 1,
  onStatus = () => {},
  ca,
  servername,
  lease = null,
} = {}) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(chunkSize) || chunkSize < 1 ||
      !Number.isSafeInteger(workerCount) || workerCount < 1 || workerCount > 65_536 ||
      !Number.isSafeInteger(workerId) || workerId < 0 || workerId >= workerCount) {
    throw new ExternalMinerClientError("MINER_CLIENT_CONFIG_INVALID", "Miner polling or work limits are invalid.");
  }
  if (lease !== null) {
    validateLeaseFetchOption(lease);
    return runLeaseMiner({ url, signal, pollIntervalMs, maxAttempts, chunkSize, onStatus, ca, servername, lease });
  }
  const tls = { signal, ca, servername };
  let acceptedCount = 0;
  while (!signal?.aborted) {
    let job;
    try {
      job = await fetchExternalMiningJob(url, tls);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
        return { acceptedCount, aborted: true };
      }
      if (error?.status === 429) {
        try { await wait(Math.max(pollIntervalMs, 1_000), signal); } catch {
          return { acceptedCount, aborted: true };
        }
        continue;
      }
      throw error;
    }
    if (!job) {
      try { await wait(pollIntervalMs, signal); } catch {
        return { acceptedCount, aborted: true };
      }
      continue;
    }
    onStatus({ state: "mining", height: job.height, jobId: job.jobId });
    // Assign each worker a disjoint residue class modulo workerCount. A random
    // starting quotient spreads workers across the nonce space without overlap.
    let startNonce = randomInt(0, 2 ** 32) * workerCount + workerId;
    const nonceStride = workerCount;
    let proof;
    const header = {
      chainId: job.chainId,
      height: job.height,
      parentHash: job.parentHash,
      merkleRoot: job.merkleRoot,
      timestamp: job.timestamp,
      target: BigInt("0x" + job.target),
    };
    while (Date.now() < job.expiresAt && !signal?.aborted) {
      try {
        proof = await mineAsync(header, { startNonce, maxAttempts, chunkSize, nonceStride, signal });
        break;
      } catch (error) {
        if (error?.code === "POW_ABORTED" || signal?.aborted) {
          return { acceptedCount, aborted: true };
        }
        if (error?.code !== "POW_NOT_FOUND") throw error;
        startNonce += maxAttempts * nonceStride;
        if (!Number.isSafeInteger(startNonce) ||
            maxAttempts - 1 > Math.floor((Number.MAX_SAFE_INTEGER - startNonce) / nonceStride)) break;
      }
    }
    if (signal?.aborted) return { acceptedCount, aborted: true };
    if (!proof) {
      onStatus({ state: "job_expired", height: job.height, jobId: job.jobId });
      continue;
    }
    let result;
    try {
      result = await submitExternalMiningSolution(url, job.jobId, proof.nonce, tls);
    } catch (error) {
      if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
        return { acceptedCount, aborted: true };
      }
      throw error;
    }
    if (result.accepted) {
      acceptedCount += 1;
      onStatus({ state: "accepted", finality: "local-durable", height: job.height, jobId: job.jobId, nonce: proof.nonce });
    } else {
      onStatus({ state: result.rateLimited ? "rate_limited" : "stale_job", height: job.height, jobId: job.jobId });
      if (result.rateLimited) await wait(pollIntervalMs, signal);
    }
  }
  return { acceptedCount, aborted: true };
}
