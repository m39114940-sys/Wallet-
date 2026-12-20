// Module worker for Android/mobile browsers and desktop browsers with Web Crypto support.
// Serve the miner page and /job + /solution through the same HTTPS origin (for example via a
// reverse proxy). This deliberately avoids wildcard CORS and does not weaken TLS validation.
import { mineBrowserJob, validateBrowserMiningJob } from "./browser-pow.js";
import { deleteMiningCheckpoint, getOrCreateMinerId, listPendingMiningCheckpoints, loadMiningCheckpoint, saveMiningCheckpoint } from "./browser-miner-checkpoint.js";

let controller = null;

const report = (state) => self.postMessage(state);

async function fetchBounded(url, options, parentSignal, timeoutMs = 8_000) {
  const requestController = new AbortController();
  const abortParent = () => requestController.abort();
  if (parentSignal.aborted) throw new DOMException("Aborted", "AbortError");
  parentSignal.addEventListener("abort", abortParent, { once: true });
  const timer = setTimeout(() => requestController.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: requestController.signal });
  } catch (error) {
    if (parentSignal.aborted) throw new DOMException("Aborted", "AbortError");
    throw Object.assign(new Error("Mining server request failed or timed out."), {
      code: error?.name === "AbortError" ? "MINER_REQUEST_TIMEOUT" : "MINER_NETWORK_ERROR",
    });
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", abortParent);
  }
}

const delay = (ms, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
  const timer = setTimeout(done, ms);
  function done() {
    signal.removeEventListener("abort", abort);
    resolve();
  }
  function abort() {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    reject(new DOMException("Aborted", "AbortError"));
  }
  signal.addEventListener("abort", abort, { once: true });
});

async function recoverPendingSolutions(base, signal) {
  let pending;
  try {
    pending = await listPendingMiningCheckpoints();
  } catch (error) {
    report({ state: "checkpoint_unavailable", code: error.code || "MINER_CHECKPOINT_STORAGE_FAILED" });
    // If storage is unavailable entirely, mine without resume guarantees. If an existing
    // store failed to read, stop rather than risk forgetting a pending accepted solution.
    return error.code === "MINER_CHECKPOINT_UNAVAILABLE";
  }
  for (const checkpoint of pending) {
    if (checkpoint.expiresAt <= Date.now()) {
      report({ state: "submission_unknown", jobId: checkpoint.jobId, code: "PENDING_PROOF_RECOVERY_EXPIRED" });
      return false;
    }
    let backoff = 1_000;
    while (!signal.aborted && Date.now() < checkpoint.expiresAt) {
      try {
        const response = await fetchBounded(new URL("/solution", base), {
          method: "POST",
          cache: "no-store",
          credentials: "omit",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            jobId: checkpoint.jobId,
            nonce: checkpoint.pendingProof.nonce,
            ...(checkpoint.minerId && checkpoint.leaseId ? { minerId: checkpoint.minerId, leaseId: checkpoint.leaseId } : {}),
          }),
        }, signal);
        if (response.status >= 500 || response.status === 429) {
          await delay(backoff, signal);
          backoff = Math.min(backoff * 2, 15_000);
          continue;
        }
        const body = await response.json().catch(() => null);
        if (response.status === 200 && body?.accepted === true && body.jobId === checkpoint.jobId) {
          await deleteMiningCheckpoint(checkpoint.jobId);
          report({ state: "accepted", finality: "local-durable", jobId: checkpoint.jobId, nonce: checkpoint.pendingProof.nonce, recovered: true });
          break;
        }
        if (response.status === 409 && body?.code === "MINER_SUBMISSION_IN_PROGRESS") {
          await delay(backoff, signal);
          backoff = Math.min(backoff * 2, 15_000);
          continue;
        }
        if (response.status === 409 && body?.code === "JOB_NOT_ACTIVE") {
          report({ state: "submission_unknown", jobId: checkpoint.jobId, code: "JOB_NOT_ACTIVE_AFTER_RELOAD" });
          return false;
        }
        if (response.status === 410 || (response.status === 409 && body?.code === "JOB_ALREADY_ACCEPTED")) {
          await deleteMiningCheckpoint(checkpoint.jobId);
          report({ state: "stale_job", jobId: checkpoint.jobId });
          break;
        }
        report({ state: "submission_unknown", jobId: checkpoint.jobId, code: body?.code || "PENDING_PROOF_RECOVERY_UNCONFIRMED" });
        return false;
      } catch (error) {
        if (signal.aborted || error?.name === "AbortError") return false;
        report({ state: "submission_unknown", jobId: checkpoint.jobId, code: error.code || "MINER_NETWORK_ERROR" });
        await delay(backoff, signal);
        backoff = Math.min(backoff * 2, 15_000);
      }
    }
  }
  return !signal.aborted;
}

async function run({ baseUrl, minerId: requestedMinerId, pollIntervalMs = 2_000, maxAttempts = 100_000, chunkSize = 128 }) {
  const base = new URL(baseUrl, self.location.href);
  if (base.protocol !== "https:" || base.origin !== self.location.origin ||
      base.username || base.password || base.search || base.hash) {
    throw Object.assign(new Error("Use an HTTPS same-origin mining endpoint."), { code: "MINER_ORIGIN_INVALID" });
  }
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 250 || pollIntervalMs > 60_000 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw Object.assign(new Error("Mobile miner limits are invalid."), { code: "MINER_CONFIG_INVALID" });
  }
  const signal = controller.signal;
  let acceptedCount = 0;
  let reconnectDelay = 1_000;
  let minerId = requestedMinerId;
  if (typeof minerId !== "string" || !/^[0-9a-f]{32}$/.test(minerId)) {
    try {
      minerId = await getOrCreateMinerId();
    } catch {
      const randomId = new Uint8Array(16);
      crypto.getRandomValues(randomId);
      minerId = Array.from(randomId, (byte) => byte.toString(16).padStart(2, "0")).join("");
      report({ state: "checkpoint_unavailable", code: "MINER_ID_NOT_PERSISTED" });
    }
  }
  let renewLease = false;
  const recovered = await recoverPendingSolutions(base, signal);
  if (!recovered) {
    report({ state: "stopped", acceptedCount });
    return;
  }
  while (!signal.aborted) {
    let response;
    try {
      const jobUrl = new URL("/job", base);
      jobUrl.searchParams.set("minerId", minerId);
      if (renewLease) jobUrl.searchParams.set("renew", "1");
      response = await fetchBounded(jobUrl, {
        cache: "no-store",
        credentials: "omit",
      }, signal);
    } catch (error) {
      if (signal.aborted || error?.name === "AbortError") break;
      report({ state: "reconnecting", code: error.code });
      await delay(reconnectDelay, signal);
      reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
      continue;
    }
    if (response.status >= 500) {
      report({ state: "reconnecting", code: "MINER_SERVER_UNAVAILABLE" });
      await delay(reconnectDelay, signal);
      reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
      continue;
    }
    if (response.status === 204) {
      reconnectDelay = 1_000;
      await delay(pollIntervalMs, signal);
      continue;
    }
    if (response.status === 429) {
      await delay(Math.max(pollIntervalMs, reconnectDelay), signal);
      reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
      continue;
    }
    if (response.status !== 200) throw Object.assign(new Error("Mining job request failed."), { code: "MINER_FETCH_FAILED", status: response.status });
    reconnectDelay = 1_000;
    renewLease = false;
    const job = await response.json();
    await validateBrowserMiningJob(job);
    report({ state: "mining", height: job.height, jobId: job.jobId });
    const random = new Uint32Array(1);
    crypto.getRandomValues(random);
    let proof = null;
    let checkpoint = null;
    let totalAttempts = 0;
    const searchStartedAt = Date.now();
    try {
      checkpoint = await loadMiningCheckpoint(job.jobId);
    } catch (error) {
      report({ state: "checkpoint_unavailable", code: error.code || "MINER_CHECKPOINT_STORAGE_FAILED" });
    }
    const hasLease = typeof job.leaseId === "string";
    const leaseEnd = hasLease ? job.nonceStart + job.nonceCount : Number.MAX_SAFE_INTEGER;
    const checkpointMatchesLease = checkpoint && (!hasLease ||
      (checkpoint.leaseId === job.leaseId && checkpoint.nonceStart === job.nonceStart && checkpoint.nonceCount === job.nonceCount));
    let startNonce = checkpointMatchesLease && checkpoint.nextNonce >= (hasLease ? job.nonceStart : 0) &&
      checkpoint.nextNonce <= leaseEnd ? checkpoint.nextNonce : (hasLease ? job.nonceStart : random[0]);
    if (checkpointMatchesLease && checkpoint?.pendingProof && Number.isSafeInteger(checkpoint.pendingProof.nonce)) {
      proof = checkpoint.pendingProof;
      report({ state: "resume_pending_solution", height: job.height, jobId: job.jobId });
    }
    while (!proof && Date.now() < job.expiresAt && !signal.aborted && startNonce < leaseEnd) {
      let lastBatchAttempts = 0;
      let lastCheckpointAttempts = 0;
      try {
        const remaining = leaseEnd - startNonce;
        proof = await mineBrowserJob(job, {
          startNonce, maxAttempts: Math.min(maxAttempts, remaining), chunkSize, signal,
          onProgress: async ({ attempts, nextNonce }) => {
            totalAttempts += attempts - lastBatchAttempts;
            lastBatchAttempts = attempts;
            startNonce = nextNonce;
            if (attempts - lastCheckpointAttempts >= 1_024) {
              try {
                await saveMiningCheckpoint({
                  jobId: job.jobId, nextNonce, expiresAt: job.expiresAt,
                  ...(hasLease ? { minerId, leaseId: job.leaseId, nonceStart: job.nonceStart, nonceCount: job.nonceCount } : {}),
                });
                lastCheckpointAttempts = attempts;
              } catch (error) {
                report({ state: "checkpoint_unavailable", code: error.code || "MINER_CHECKPOINT_STORAGE_FAILED" });
              }
            }
            report({
              state: "progress",
              height: job.height,
              attempts: totalAttempts,
              hashRate: Math.round(totalAttempts * 1000 / Math.max(1, Date.now() - searchStartedAt)),
            });
          },
        });
        break;
      } catch (error) {
        if (error.code === "MINER_ABORTED" || signal.aborted) throw error;
        if (error.code === "MINER_JOB_EXPIRED") break;
        if (error.code !== "MINER_NOT_FOUND") throw error;
        // Persist the end of this bounded batch; intermediate checkpoints are spaced to limit flash writes.
        try {
          await saveMiningCheckpoint({
            jobId: job.jobId, nextNonce: startNonce, expiresAt: job.expiresAt,
            ...(hasLease ? { minerId, leaseId: job.leaseId, nonceStart: job.nonceStart, nonceCount: job.nonceCount } : {}),
          });
        } catch (checkpointError) {
          report({ state: "checkpoint_unavailable", code: checkpointError.code || "MINER_CHECKPOINT_STORAGE_FAILED" });
        }
        if (!Number.isSafeInteger(startNonce) || startNonce > Number.MAX_SAFE_INTEGER - 1) break;
      }
    }
    if (signal.aborted) break;
    if (!proof && hasLease && startNonce >= leaseEnd && Date.now() < job.expiresAt) {
      renewLease = true;
      continue;
    }
    if (!proof) {
      try { await deleteMiningCheckpoint(job.jobId); } catch {}
      report({ state: "job_expired", height: job.height, jobId: job.jobId });
      continue;
    }
    try {
      await saveMiningCheckpoint({
        jobId: job.jobId,
        nextNonce: proof.nonce,
        expiresAt: Math.max(job.expiresAt, Date.now() + 60_000),
        ...(hasLease ? { minerId, leaseId: job.leaseId, nonceStart: job.nonceStart, nonceCount: job.nonceCount } : {}),
        pendingProof: { nonce: proof.nonce, hash: proof.hash },
      });
    } catch (error) {
      report({ state: "checkpoint_unavailable", code: error.code || "MINER_CHECKPOINT_STORAGE_FAILED" });
    }
    const submitRequest = () => fetchBounded(new URL("/solution", base), {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        jobId: job.jobId,
        nonce: proof.nonce,
        ...(hasLease ? { minerId, leaseId: job.leaseId } : {}),
      }),
    }, signal);
    let submitted = null;
    let submitDelay = 1_000;
    while (!submitted && !signal.aborted && Date.now() < job.expiresAt) {
      try {
        const response = await submitRequest();
        if (response.status >= 500) throw Object.assign(new Error("Mining server is temporarily unavailable."), { code: "MINER_SERVER_UNAVAILABLE" });
        if (response.status === 429) {
          report({ state: "rate_limited", height: job.height, jobId: job.jobId });
          await delay(submitDelay, signal);
          submitDelay = Math.min(submitDelay * 2, 15_000);
          continue;
        }
        if (response.status === 409) {
          const conflict = await response.clone().json().catch(() => null);
          if (conflict?.code === "MINER_SUBMISSION_IN_PROGRESS") {
            await delay(submitDelay, signal);
            submitDelay = Math.min(submitDelay * 2, 15_000);
            continue;
          }
        }
        submitted = response;
      } catch (error) {
        if (signal.aborted || error?.name === "AbortError") break;
        report({ state: "submission_unknown", height: job.height, jobId: job.jobId, code: error.code || "MINER_NETWORK_ERROR" });
        await delay(submitDelay, signal);
        submitDelay = Math.min(submitDelay * 2, 15_000);
      }
    }
    if (!submitted) {
      if (!signal.aborted) report({ state: "submission_unknown", height: job.height, jobId: job.jobId, code: "MINER_SUBMISSION_OUTCOME_UNKNOWN" });
      break;
    }
    const body = submitted.status === 204 ? null : await submitted.json().catch(() => null);
    if (submitted.status === 200 && body?.accepted === true && body?.finalized === false && body.jobId === job.jobId) {
      try { await deleteMiningCheckpoint(job.jobId); } catch {}
      acceptedCount += 1;
      report({ state: "accepted", finality: "local-durable", height: job.height, jobId: job.jobId, nonce: proof.nonce, acceptedCount });
    } else if (submitted.status === 409 && body?.code === "JOB_NOT_ACTIVE") {
      report({ state: "submission_unknown", height: job.height, jobId: job.jobId, code: "JOB_NOT_ACTIVE_AFTER_RECONNECT" });
      break;
    } else if (submitted.status === 409 || submitted.status === 410) {
      try { await deleteMiningCheckpoint(job.jobId); } catch {}
      report({ state: "stale_job", height: job.height, jobId: job.jobId });
    } else if (submitted.status === 429) {
      report({ state: "rate_limited", height: job.height, jobId: job.jobId });
      await delay(pollIntervalMs, signal);
    } else {
      throw Object.assign(new Error(body?.error || "Mining solution was rejected."), { code: body?.code || "MINER_SUBMIT_FAILED", status: submitted.status });
    }
  }
  report({ state: "stopped", acceptedCount });
}

self.addEventListener("message", (event) => {
  if (event.data?.type === "stop") {
    controller?.abort();
    return;
  }
  if (event.data?.type !== "start" || controller !== null) return;
  controller = new AbortController();
  run(event.data).catch((error) => {
    if (error?.name !== "AbortError" && error?.code !== "MINER_ABORTED") {
      report({ state: "error", code: error?.code || "MINER_FAILED", message: error?.message || "Mining failed." });
    }
    report({ state: "stopped" });
  }).finally(() => {
    controller = null;
  });
});
