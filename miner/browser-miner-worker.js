// Module worker for Android/mobile browsers and desktop browsers with Web Crypto support.
// Serve the miner page and /job + /solution through the same HTTPS origin (for example via a
// reverse proxy). This deliberately avoids wildcard CORS and does not weaken TLS validation.
import { mineBrowserJob, validateBrowserMiningJob } from "./browser-pow.js";

let controller = null;

const report = (state) => self.postMessage(state);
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

async function run({ baseUrl, pollIntervalMs = 2_000, maxAttempts = 100_000, chunkSize = 128 }) {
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
  while (!signal.aborted) {
    const response = await fetch(new URL("/job", base), { cache: "no-store", signal, credentials: "omit" });
    if (response.status === 204) {
      await delay(pollIntervalMs, signal);
      continue;
    }
    if (response.status === 429) {
      await delay(Math.max(pollIntervalMs, 1_000), signal);
      continue;
    }
    if (response.status !== 200) throw Object.assign(new Error("Mining job request failed."), { code: "MINER_FETCH_FAILED", status: response.status });
    const job = await response.json();
    await validateBrowserMiningJob(job);
    report({ state: "mining", height: job.height, jobId: job.jobId });
    const random = new Uint32Array(1);
    crypto.getRandomValues(random);
    let proof = null;
    let startNonce = random[0];
    while (Date.now() < job.expiresAt && !signal.aborted) {
      try {
        proof = await mineBrowserJob(job, {
          startNonce, maxAttempts, chunkSize, signal,
          onProgress: ({ attempts }) => report({ state: "progress", height: job.height, attempts }),
        });
        break;
      } catch (error) {
        if (error.code === "MINER_ABORTED" || signal.aborted) throw error;
        if (error.code === "MINER_JOB_EXPIRED") break;
        if (error.code !== "MINER_NOT_FOUND") throw error;
        startNonce += maxAttempts;
        if (!Number.isSafeInteger(startNonce) || startNonce > Number.MAX_SAFE_INTEGER - maxAttempts) break;
      }
    }
    if (signal.aborted) break;
    if (!proof) {
      report({ state: "job_expired", height: job.height, jobId: job.jobId });
      continue;
    }
    const submitted = await fetch(new URL("/solution", base), {
      method: "POST",
      cache: "no-store",
      credentials: "omit",
      signal,
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jobId: job.jobId, nonce: proof.nonce }),
    });
    const body = submitted.status === 204 ? null : await submitted.json().catch(() => null);
    if (submitted.status === 200 && body?.accepted === true && body?.finalized === false && body.jobId === job.jobId) {
      acceptedCount += 1;
      report({ state: "accepted", finality: "local-durable", height: job.height, jobId: job.jobId, nonce: proof.nonce, acceptedCount });
    } else if (submitted.status === 409 || submitted.status === 410) {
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
