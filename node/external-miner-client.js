// Reference Node.js miner client for the standalone HTTPS job/solution protocol.
// Uses normal TLS certificate verification; never disables certificate validation.
import https from "node:https";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes, randomInt } from "node:crypto";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import { mineAsync } from "../chain/pow.js";

const JOB_DOMAIN = "snn-mining-job-v1";
const MAX_JOB_TTL_MS = 60_000;
const MAX_RESPONSE_BYTES = 8_192;
const HASH = /^[0-9a-f]{64}$/;
const TARGET = /^(?:[1-9a-f][0-9a-f]{0,63})$/;

const CHECKPOINT_ID = /^[0-9a-f]{64}$/;
const MINER_ID = /^[0-9a-f]{32}$/;

function validCheckpoint(jobId, value) {
  if (!value || value.jobId !== jobId || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= Date.now() || !Number.isSafeInteger(value.nextNonce) || value.nextNonce < 0 ||
      !MINER_ID.test(value.minerId || "") || !MINER_ID.test(value.leaseId || "") ||
      !Number.isSafeInteger(value.nonceStart) || value.nonceStart < 0 ||
      !Number.isSafeInteger(value.nonceCount) || value.nonceCount < 1 ||
      value.nonceCount > Number.MAX_SAFE_INTEGER - value.nonceStart) return false;
  if (value.pendingProof !== undefined &&
      (!Number.isSafeInteger(value.pendingProof?.nonce) || value.pendingProof.nonce < value.nonceStart ||
       value.pendingProof.nonce >= value.nonceStart + value.nonceCount)) return false;
  return true;
}

// Optional durable store for an external miner process. Use a private directory per miner instance.
export function createFileMinerCheckpointStore(directory) {
  if (typeof directory !== "string" || directory.length === 0) {
    throw new ExternalMinerClientError("MINER_CHECKPOINT_DIRECTORY_INVALID", "A private checkpoint directory is required.");
  }
  const ensureDirectory = () => mkdir(directory, { recursive: true, mode: 0o700 });
  const checkpointPath = (jobId) => {
    if (typeof jobId !== "string" || !CHECKPOINT_ID.test(jobId)) {
      throw new ExternalMinerClientError("MINER_CHECKPOINT_ID_INVALID", "Mining checkpoint job ID is invalid.");
    }
    return join(directory, jobId + ".json");
  };
  return {
    async getMinerId() {
      await ensureDirectory();
      const path = join(directory, ".miner-id");
      try {
        const existing = (await readFile(path, "utf8")).trim();
        if (MINER_ID.test(existing)) return existing;
        throw new ExternalMinerClientError("MINER_CHECKPOINT_ID_INVALID", "Stored miner identity is malformed.");
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      const generated = randomBytes(16).toString("hex");
      try {
        await writeFile(path, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
        return generated;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const existing = (await readFile(path, "utf8")).trim();
        if (!MINER_ID.test(existing)) throw new ExternalMinerClientError("MINER_CHECKPOINT_ID_INVALID", "Stored miner identity is malformed.");
        return existing;
      }
    },
    async load(jobId) {
      const path = checkpointPath(jobId);
      try {
        const value = JSON.parse(await readFile(path, "utf8"));
        return validCheckpoint(jobId, value) ? value : null;
      } catch (error) {
        if (error?.code === "ENOENT") return null;
        if (error instanceof SyntaxError) return null;
        throw error;
      }
    },
    async save(jobId, state) {
      await ensureDirectory();
      const value = { jobId, ...state };
      if (!validCheckpoint(jobId, value)) {
        throw new ExternalMinerClientError("MINER_CHECKPOINT_INVALID", "Mining checkpoint state is invalid.");
      }
      const path = checkpointPath(jobId);
      const temporary = path + "." + randomBytes(8).toString("hex") + ".tmp";
      try {
        await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true }).catch(() => {});
      }
    },
    async delete(jobId) {
      await rm(checkpointPath(jobId), { force: true });
    },
    async listPending() {
      await ensureDirectory();
      const names = await readdir(directory);
      const pending = [];
      for (const name of names) {
        if (!/^[0-9a-f]{64}\\.json$/.test(name)) continue;
        const jobId = name.slice(0, -5);
        const value = await this.load(jobId);
        if (value?.pendingProof) pending.push(value);
      }
      return pending;
    },
  };
}

export class ExternalMinerClientError extends Error {
  constructor(code, message, status = null) {
    super(message);
    this.name = "ExternalMinerClientError";
    this.code = code;
    this.status = status;
  }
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

function validateJob(job, now = Date.now()) {
  const keys = ["version", "chainId", "height", "parentHash", "merkleRoot", "timestamp", "target", "expiresAt", "jobId"];
  const leaseKeys = ["leaseId", "nonceStart", "nonceCount"];
  const hasLease = job !== null && typeof job === "object" && leaseKeys.some(key => Object.hasOwn(job, key));
  if (job === null || typeof job !== "object" || Array.isArray(job) ||
      keys.some(key => !Object.hasOwn(job, key)) ||
      Object.keys(job).some(key => !keys.includes(key) && !leaseKeys.includes(key)) ||
      (hasLease && (leaseKeys.some(key => !Object.hasOwn(job, key)) ||
        typeof job.leaseId !== "string" || !/^[0-9a-f]{32}$/.test(job.leaseId) ||
        !Number.isSafeInteger(job.nonceStart) || job.nonceStart < 0 ||
        !Number.isSafeInteger(job.nonceCount) || job.nonceCount < 1 ||
        job.nonceCount > Number.MAX_SAFE_INTEGER - job.nonceStart)) ||
      job.version !== 1 ||
      typeof job.chainId !== "string" || job.chainId.length < 1 || job.chainId.length > 128 ||
      !Number.isSafeInteger(job.height) || job.height < 1 ||
      typeof job.parentHash !== "string" || !HASH.test(job.parentHash) ||
      typeof job.merkleRoot !== "string" || !HASH.test(job.merkleRoot) ||
      !Number.isSafeInteger(job.timestamp) || job.timestamp < 1 ||
      typeof job.target !== "string" || !TARGET.test(job.target) ||
      !Number.isSafeInteger(job.expiresAt) || job.expiresAt <= now ||
      job.expiresAt - now > MAX_JOB_TTL_MS ||
      typeof job.jobId !== "string" || !HASH.test(job.jobId)) {
    throw new ExternalMinerClientError("MINER_JOB_INVALID", "Mining server returned an invalid or expired job.");
  }
  const fields = {
    version: job.version,
    chainId: job.chainId,
    height: job.height,
    parentHash: job.parentHash,
    merkleRoot: job.merkleRoot,
    timestamp: job.timestamp,
    target: job.target,
    expiresAt: job.expiresAt,
  };
  const expectedId = sha256Hex(JOB_DOMAIN + ":" + canonicalJson(fields));
  if (expectedId !== job.jobId) {
    throw new ExternalMinerClientError("MINER_JOB_COMMITMENT_INVALID", "Mining job commitment does not match its fields.");
  }
  return job;
}

export async function fetchExternalMiningJob(baseUrl, options = {}) {
  const jobUrl = new URL("/job", endpoint(baseUrl, "/"));
  if (options.minerId) jobUrl.searchParams.set("minerId", options.minerId);
  if (options.renewLease) jobUrl.searchParams.set("renew", "1");
  const response = await requestJson(baseUrl, jobUrl.pathname + jobUrl.search, options);
  if (response.status === 204) return null;
  if (response.status !== 200) {
    throw new ExternalMinerClientError("MINER_FETCH_FAILED", "Mining server did not provide a job.", response.status);
  }
  return validateJob(response.body);
}

export async function submitExternalMiningSolution(baseUrl, jobId, nonce, options = {}) {
  if (typeof jobId !== "string" || !HASH.test(jobId) || !Number.isSafeInteger(nonce) || nonce < 0 ||
      (options.minerId && (!/^[0-9a-f]{32}$/.test(options.minerId) || !/^[0-9a-f]{32}$/.test(options.leaseId || "")))) {
    throw new ExternalMinerClientError("MINER_SOLUTION_INVALID", "Mining solution fields are invalid.");
  }
  const body = { jobId, nonce };
  if (options.minerId && options.leaseId) {
    body.minerId = options.minerId;
    body.leaseId = options.leaseId;
  }
  const response = await requestJson(baseUrl, "/solution", {
    ...options,
    method: "POST",
    body,
  });
  if (response.status === 200 && response.body?.accepted === true && response.body?.finalized === false && response.body.jobId === jobId) {
    return { accepted: true, finalized: false };
  }
  if (response.status === 409 && response.body?.code === "JOB_NOT_ACTIVE") {
    return { accepted: false, unknown: true, code: response.body.code };
  }
  if (response.status === 409 && response.body?.code === "MINER_SUBMISSION_IN_PROGRESS") {
    return { accepted: false, retry: true, code: response.body.code };
  }
  if (response.status === 409 || response.status === 410) return { accepted: false, stale: true, code: response.body?.code };
  if (response.status === 429) return { accepted: false, rateLimited: true };
  throw new ExternalMinerClientError("MINER_SUBMIT_FAILED", "Mining server rejected the solution.", response.status);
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

export async function runExternalMiner({
  url,
  signal,
  pollIntervalMs = 2_000,
  maxAttempts = 1_000_000,
  chunkSize = 2_048,
  onStatus = () => {},
  ca,
  servername,
} = {}) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 10 || pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new ExternalMinerClientError("MINER_CLIENT_CONFIG_INVALID", "Miner polling or work limits are invalid.");
  }
  const minerId = randomBytes(16).toString("hex");
  const tls = { signal, ca, servername, minerId };
  let acceptedCount = 0;
  let renewLease = false;
  while (!signal?.aborted) {
    let job;
    try {
      job = await fetchExternalMiningJob(url, { ...tls, renewLease });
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
    renewLease = false;
    onStatus({ state: "mining", height: job.height, jobId: job.jobId });
    // The HTTPS listener allocates disjoint bounded nonce ranges per miner identity.
    const hasLease = typeof job.leaseId === "string";
    const leaseEnd = hasLease ? job.nonceStart + job.nonceCount : Number.MAX_SAFE_INTEGER;
    let startNonce = hasLease ? job.nonceStart : randomInt(0, 2 ** 32);
    let proof;
    const header = {
      chainId: job.chainId,
      height: job.height,
      parentHash: job.parentHash,
      merkleRoot: job.merkleRoot,
      timestamp: job.timestamp,
      target: BigInt("0x" + job.target),
    };
    while (Date.now() < job.expiresAt && !signal?.aborted && startNonce < leaseEnd) {
      try {
        proof = await mineAsync(header, { startNonce, maxAttempts: Math.min(maxAttempts, leaseEnd - startNonce), chunkSize, signal });
        break;
      } catch (error) {
        if (error?.code === "POW_ABORTED" || signal?.aborted) {
          return { acceptedCount, aborted: true };
        }
        if (error?.code !== "POW_NOT_FOUND") throw error;
        startNonce += Math.min(maxAttempts, leaseEnd - startNonce);
        if (!Number.isSafeInteger(startNonce) || startNonce > Number.MAX_SAFE_INTEGER - 1) break;
      }
    }
    if (signal?.aborted) return { acceptedCount, aborted: true };
    if (!proof) {
      if (hasLease && startNonce >= leaseEnd && Date.now() < job.expiresAt) {
        renewLease = true;
        continue;
      }
      onStatus({ state: "job_expired", height: job.height, jobId: job.jobId });
      continue;
    }
    let result;
    try {
      result = await submitExternalMiningSolution(url, job.jobId, proof.nonce, { ...tls, leaseId: job.leaseId });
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
