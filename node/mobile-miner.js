// Mobile-friendly mining worker that runs on top of the existing P2P mining HTTP
// routes (POST /mining/work for nonce ranges, POST /mining/solution for shares).
//
// Design goals:
//   - request bounded nonce ranges (65536 per request, 1_048_576 per job);
//   - reconnect with exponential backoff + jitter, per-request timeout;
//   - treat a job as withdrawn once its expiry passes;
//   - respect battery and network state via injected hooks (no real hardware reads);
//   - no busy polling: configurable sleep between attempts;
//   - idempotent share submission: the same nonce is never counted twice.
//
// All external effects are injected so tests can use a fake clock, a fake
// network transport and a local server. No real hardware is read.

import { miningSubmissionId } from "./mining-job-contract.js";

// The mining message contract carries the job id as a 64-char hex hash.
const JOB_ID_HASH = /^[0-9a-f]{64}$/;

export const MOBILE_MINER_DEFAULTS = Object.freeze({
  rangeSize: 65_536,
  maxTotalPerJob: 1_048_576,
  maxRangesPerJob: 16,
  requestTimeoutMs: 10_000,
  minSleepMs: 100,
  maxSleepMs: 30_000,
  backoffBaseMs: 250,
  batteryThreshold: 0.2,
  pollIntervalMs: 1_000,
});

function isAbort(error, signal) {
  return Boolean(signal?.aborted) || error?.name === "AbortError" || error?.code === "ABORT_ERR";
}

function sleepMs(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error("aborted")); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function jitter(ms) {
  return Math.max(1, Math.floor(ms * (0.5 + Math.random() * 0.5)));
}

function bounded(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

export class MobileMinerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MobileMinerError";
    this.code = code;
  }
}

// Validate a nonce-range response coming from the P2P mining route.
export function validateNonceRange(range, job) {
  if (!range || typeof range !== "object") throw new MobileMinerError("MOBILE_MINER_BAD_RANGE", "Nonce range is invalid.");
  if (!Number.isSafeInteger(range.nonceStart) || range.nonceStart < 0) throw new MobileMinerError("MOBILE_MINER_BAD_RANGE", "Nonce start is invalid.");
  if (!Number.isSafeInteger(range.nonceCount) || range.nonceCount < 1 || range.nonceCount > MOBILE_MINER_DEFAULTS.rangeSize) throw new MobileMinerError("MOBILE_MINER_BAD_RANGE", "Nonce count is out of bounds.");
  if (range.nonceStart + range.nonceCount > MOBILE_MINER_DEFAULTS.maxTotalPerJob) throw new MobileMinerError("MOBILE_MINER_BAD_RANGE", "Nonce range exceeds the per-job limit.");
  if (job && Number.isSafeInteger(job.maxTotal) && range.nonceStart + range.nonceCount > job.maxTotal) throw new MobileMinerError("MOBILE_MINER_BAD_RANGE", "Nonce range exceeds the job limit.");
  if (typeof range.leaseId !== "string" || range.leaseId.length < 1) throw new MobileMinerError("MOBILE_MINER_BAD_RANGE", "Lease id is invalid.");
  return range;
}

export async function runMobileMiner(options = {}) {
  const {
    url,
    jobId,
    header,
    target,
    expiresAt,
    signal,
    now = Date.now,
    sleep = (ms, sig) => sleepMs(ms, sig),
    request = null,
    mineRange = null,
    onStatus = () => {},
    onBatteryLow = null,
    onNetworkLost = null,
    batteryLevel = () => 1,
    networkOnline = () => true,
    batteryThreshold = MOBILE_MINER_DEFAULTS.batteryThreshold,
    pollIntervalMs = MOBILE_MINER_DEFAULTS.pollIntervalMs,
    maxAttempts = 1_000_000,
    chunkSize = 2_048,
    requestTimeoutMs = MOBILE_MINER_DEFAULTS.requestTimeoutMs,
    minSleepMs = MOBILE_MINER_DEFAULTS.minSleepMs,
    maxSleepMs = MOBILE_MINER_DEFAULTS.maxSleepMs,
    backoffBaseMs = MOBILE_MINER_DEFAULTS.backoffBaseMs,
    maxRanges = MOBILE_MINER_DEFAULTS.maxRangesPerJob,
    submitted = new Set(),
  } = options;

  if (typeof request !== "function") throw new MobileMinerError("MOBILE_MINER_TRANSPORT_INVALID", "A request transport is required.");
  if (typeof url !== "string" || url.length === 0) throw new MobileMinerError("MOBILE_MINER_URL_INVALID", "Mining endpoint URL is invalid.");
  if (typeof jobId !== "string" || !JOB_ID_HASH.test(jobId)) throw new MobileMinerError("MOBILE_MINER_JOB_INVALID", "Job id must be the 64-char hex hash the mining contract uses.");
  if (!header || typeof header !== "object") throw new MobileMinerError("MOBILE_MINER_JOB_INVALID", "Mining header is required.");
  if (typeof target !== "bigint") throw new MobileMinerError("MOBILE_MINER_JOB_INVALID", "Mining target is required.");
  if (!Number.isSafeInteger(expiresAt)) throw new MobileMinerError("MOBILE_MINER_JOB_INVALID", "Job expiry is required.");

  const job = { jobId, header, target, expiresAt, maxTotal: MOBILE_MINER_DEFAULTS.maxTotalPerJob };

  let acceptedCount = 0;
  let rangeCount = 0;
  let consecutiveFailures = 0;
  let stoppedReason = null;
  const submittedNonces = submitted instanceof Set ? submitted : new Set(submitted);

  function batteryOk() {
    try { return Number(batteryLevel()) >= batteryThreshold; } catch { return false; }
  }
  function networkOk() {
    try { return Boolean(networkOnline()); } catch { return false; }
  }

  function jobExpired() {
    return Number(now()) >= expiresAt;
  }

  async function requestRange() {
    const body = { type: "WORK_REQUEST", message: { type: "WORK_REQUEST", jobId } };
    const response = await request(url, "/mining/work", { method: "POST", body, timeoutMs: requestTimeoutMs, signal });
    if (!response || typeof response !== "object") throw new MobileMinerError("MOBILE_MINER_BAD_RESPONSE", "Mining server returned no response.");
    const msg = response.body?.message ?? response.message ?? response.body;
    if (response.status === 410 || msg?.reason === "MINING_JOB_EXPIRED" || msg?.code === "MINING_JOB_EXPIRED") {
      throw new MobileMinerError("MOBILE_MINER_JOB_EXPIRED", "Mining job has expired.");
    }
    if (response.status === 409 || response.status === 403) {
      const code = msg?.reason || msg?.code || `HTTP_${response.status}`;
      throw new MobileMinerError("MOBILE_MINER_RANGE_REJECTED", `Mining range request rejected: ${code}`);
    }
    if (response.status && response.status >= 400) {
      const code = msg?.reason || msg?.code || `HTTP_${response.status}`;
      throw new MobileMinerError("MOBILE_MINER_REQUEST_FAILED", `Mining range request failed: ${code}`);
    }
    const range = {
      nonceStart: msg?.nonceStart,
      nonceCount: msg?.nonceCount,
      leaseId: msg?.leaseId,
      jobId: msg?.jobId ?? jobId,
    };
    return validateNonceRange(range, job);
  }

  async function submitShare(nonce, leaseId) {
    if (submittedNonces.has(nonce)) return { accepted: false, duplicate: true };
    // One submission id per (job, nonce): the server consumes it once, so a
    // retry of the same share is a duplicate instead of a second share.
    const body = { type: "WORK_SOLUTION", message: { type: "WORK_SOLUTION", jobId, nonce, submissionId: miningSubmissionId(jobId, nonce), leaseId } };
    const response = await request(url, "/mining/solution", { method: "POST", body, timeoutMs: requestTimeoutMs, signal });
    const msg = response?.body?.message ?? response?.message ?? response?.body;
    if (response?.status === 409) {
      // duplicate or stale: treat as already counted
      submittedNonces.add(nonce);
      return { accepted: false, duplicate: true };
    }
    if (response?.status && response.status >= 400) {
      const code = msg?.reason || msg?.code || `HTTP_${response.status}`;
      throw new MobileMinerError("MOBILE_MINER_SUBMIT_FAILED", `Mining share submission failed: ${code}`);
    }
    submittedNonces.add(nonce);
    return { accepted: true };
  }

  outer: while (!signal?.aborted && !stoppedReason) {
    if (!batteryOk()) {
      stoppedReason = "battery";
      if (typeof onBatteryLow === "function") onBatteryLow();
      onStatus({ state: "battery_low", acceptedCount });
      break;
    }
    if (!networkOk()) {
      stoppedReason = null;
      if (typeof onNetworkLost === "function") onNetworkLost();
      onStatus({ state: "network_lost", acceptedCount });
      // wait and retry connection
      try { await sleep(backoffBaseMs, signal); } catch { break; }
      consecutiveFailures += 1;
      if (consecutiveFailures > 20) { stoppedReason = "network"; break; }
      continue;
    }
    if (jobExpired()) {
      stoppedReason = "job_expired";
      onStatus({ state: "job_expired", acceptedCount });
      break;
    }
    if (rangeCount >= maxRanges) {
      stoppedReason = "range_limit";
      break;
    }

    // Request a nonce range with reconnect backoff.
    let range = null;
    let attempt = 0;
    while (range === null && !signal?.aborted && !stoppedReason) {
      if (!batteryOk()) { stoppedReason = "battery"; if (typeof onBatteryLow === "function") onBatteryLow(); break; }
      if (!networkOk()) {
        if (typeof onNetworkLost === "function") onNetworkLost();
        try { await sleep(backoffBaseMs, signal); } catch { break; }
        continue;
      }
      if (jobExpired()) { stoppedReason = "job_expired"; break; }
      try {
        range = await requestRange();
        consecutiveFailures = 0;
      } catch (error) {
        if (isAbort(error, signal)) { stoppedReason = "aborted"; break; }
        if (error?.code === "MOBILE_MINER_RANGE_REJECTED") throw error;
        if (error?.code === "MOBILE_MINER_JOB_EXPIRED") { stoppedReason = "job_expired"; break; }
        consecutiveFailures += 1;
        attempt += 1;
        const backoff = Math.min(maxSleepMs, backoffBaseMs * Math.pow(2, Math.min(attempt, 6)));
        onStatus({ state: "reconnect", attempt, error: error?.code || String(error), acceptedCount });
        try { await sleep(jitter(backoff), signal); } catch { stoppedReason = "aborted"; break; }
      }
    }
    if (stoppedReason || signal?.aborted) break;
    if (!range) break;

    rangeCount += 1;
    onStatus({ state: "range", nonceStart: range.nonceStart, nonceCount: range.nonceCount, leaseId: range.leaseId, acceptedCount });

    // Mine the assigned range.
    let foundNonce = null;
    if (typeof mineRange === "function") {
      try {
        foundNonce = await mineRange({ header: job.header, target: job.target, nonceStart: range.nonceStart, nonceCount: range.nonceCount, signal });
      } catch (error) {
        if (isAbort(error, signal)) { stoppedReason = "aborted"; break; }
        onStatus({ state: "mine_error", error: error?.code || String(error), acceptedCount });
        foundNonce = null;
      }
    }

    if (foundNonce !== null && foundNonce !== undefined) {
      // Idempotent submission with retry.
      let submitAttempt = 0;
      while (!signal?.aborted && !stoppedReason) {
        if (submittedNonces.has(foundNonce)) break;
        if (jobExpired()) { stoppedReason = "job_expired"; break; }
        try {
          const result = await submitShare(foundNonce, range.leaseId);
          if (result.accepted) {
            acceptedCount += 1;
            onStatus({ state: "accepted", nonce: foundNonce, acceptedCount });
          } else if (result.duplicate) {
            onStatus({ state: "duplicate_share", nonce: foundNonce, acceptedCount });
          }
          break;
        } catch (error) {
          if (isAbort(error, signal)) { stoppedReason = "aborted"; break; }
          submitAttempt += 1;
          const backoff = Math.min(maxSleepMs, backoffBaseMs * Math.pow(2, Math.min(submitAttempt, 6)));
          onStatus({ state: "submit_retry", attempt: submitAttempt, error: error?.code || String(error), acceptedCount });
          try { await sleep(jitter(backoff), signal); } catch { stoppedReason = "aborted"; break; }
        }
      }
    }

    // Sleep between ranges (no busy polling).
    if (!signal?.aborted && !stoppedReason && !jobExpired()) {
      try { await sleep(bounded(pollIntervalMs, minSleepMs, maxSleepMs), signal); } catch { stoppedReason = "aborted"; break; }
    }
  }

  return {
    acceptedCount,
    ranges: rangeCount,
    submitted: submittedNonces.size,
    stoppedReason,
    aborted: Boolean(signal?.aborted),
  };
}
