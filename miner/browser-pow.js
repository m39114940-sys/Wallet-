// Browser-compatible implementation of SmartNode PoW v1.
// Uses Web Crypto only: no Node.js built-ins, native addons, or package dependencies.
// Keep the preimage byte-for-byte compatible with chain/pow.js.
const DOMAIN = "snn-pow-v1";
const JOB_DOMAIN = "snn-mining-job-v1";
const HASH = /^[0-9a-f]{64}$/;
const TARGET = /^(?:[1-9a-f][0-9a-f]{0,63})$/;
const MAX_JOB_TTL_MS = 60_000;
const TWO_256 = 1n << 256n;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

export function browserCanonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(browserCanonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort()
      .map((key) => `${JSON.stringify(key)}:${browserCanonicalJson(value[key])}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) fail("MINER_CANONICAL_VALUE_INVALID", "Mining data contains a non-JSON value.");
  return encoded;
}

function cryptoProvider(value) {
  const provider = value ?? globalThis.crypto;
  if (!provider?.subtle || typeof provider.subtle.digest !== "function") {
    fail("MINER_WEBCRYPTO_UNAVAILABLE", "This browser does not provide Web Crypto SHA-256.");
  }
  return provider;
}

function hex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(text, cryptoImpl) {
  const bytes = new TextEncoder().encode(text);
  return hex(await cryptoProvider(cryptoImpl).subtle.digest("SHA-256", bytes));
}

export async function browserWorkHash(header, cryptoImpl) {
  if (header === null || typeof header !== "object" ||
      typeof header.chainId !== "string" || !Number.isSafeInteger(header.height) ||
      typeof header.parentHash !== "string" || !HASH.test(header.parentHash) ||
      typeof header.merkleRoot !== "string" || !HASH.test(header.merkleRoot) ||
      !Number.isSafeInteger(header.timestamp) || typeof header.target !== "bigint" ||
      header.target < 1n || header.target >= TWO_256 ||
      !Number.isSafeInteger(header.nonce) || header.nonce < 0) {
    fail("MINER_HEADER_INVALID", "Mining header fields are invalid.");
  }
  const preimage = browserCanonicalJson({
    domain: DOMAIN,
    chainId: header.chainId,
    height: header.height,
    parentHash: header.parentHash,
    merkleRoot: header.merkleRoot,
    timestamp: header.timestamp,
    target: header.target.toString(16),
    nonce: header.nonce,
  });
  const provider = cryptoProvider(cryptoImpl);
  const encoded = new TextEncoder().encode(preimage);
  const first = await provider.subtle.digest("SHA-256", encoded);
  // The second SHA-256 consumes the raw 32-byte first digest, not its hexadecimal text.
  return hex(await provider.subtle.digest("SHA-256", first));
}

export async function validateBrowserMiningJob(job, { now = Date.now(), cryptoImpl } = {}) {
  const keys = ["version", "chainId", "height", "parentHash", "merkleRoot", "timestamp", "target", "expiresAt", "jobId"];
  const leaseKeys = ["leaseId", "nonceStart", "nonceCount"];
  const hasLease = job !== null && typeof job === "object" && leaseKeys.some((key) => Object.prototype.hasOwnProperty.call(job, key));
  if (job === null || typeof job !== "object" || Array.isArray(job) ||
      keys.some((key) => !Object.prototype.hasOwnProperty.call(job, key)) ||
      Object.keys(job).some((key) => !keys.includes(key) && !leaseKeys.includes(key)) ||
      (hasLease && (leaseKeys.some((key) => !Object.prototype.hasOwnProperty.call(job, key)) ||
        typeof job.leaseId !== "string" || !/^[0-9a-f]{32}$/.test(job.leaseId) ||
        !Number.isSafeInteger(job.nonceStart) || job.nonceStart < 0 ||
        !Number.isSafeInteger(job.nonceCount) || job.nonceCount < 1 ||
        job.nonceCount - 1 > Number.MAX_SAFE_INTEGER - job.nonceStart)) ||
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
    fail("MINER_JOB_INVALID", "Mining server returned an invalid or expired job.");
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
  const expectedId = await sha256Hex(JOB_DOMAIN + ":" + browserCanonicalJson(fields), cryptoImpl);
  if (expectedId !== job.jobId) fail("MINER_JOB_COMMITMENT_INVALID", "Mining job commitment does not match its fields.");
  return job;
}

export async function mineBrowserJob(job, {
  startNonce = 0,
  maxAttempts = 100_000,
  chunkSize = 128,
  signal,
  cryptoImpl,
  onProgress = () => {},
  now = () => Date.now(),
} = {}) {
  if (!Number.isSafeInteger(startNonce) || startNonce < 0 ||
      !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(chunkSize) || chunkSize < 1 ||
      maxAttempts - 1 > Number.MAX_SAFE_INTEGER - startNonce) {
    fail("MINER_SEARCH_LIMIT_INVALID", "Mining search bounds are invalid.");
  }
  if (signal !== undefined && (signal === null || typeof signal.aborted !== "boolean")) {
    fail("MINER_SIGNAL_INVALID", "Mining cancellation signal is invalid.");
  }
  if (typeof now !== "function" || typeof onProgress !== "function") {
    fail("MINER_CALLBACK_INVALID", "Mining callbacks are invalid.");
  }
  const provider = cryptoProvider(cryptoImpl);
  await validateBrowserMiningJob(job, { now: now(), cryptoImpl: provider });
  const target = BigInt("0x" + job.target);
  const endNonce = startNonce + maxAttempts;
  let attempts = 0;
  for (let base = startNonce; base < endNonce; base += chunkSize) {
    if (signal?.aborted) fail("MINER_ABORTED", "Mining was cancelled.");
    if (now() >= job.expiresAt) fail("MINER_JOB_EXPIRED", "Mining job expired.");
    const end = Math.min(endNonce, base + chunkSize);
    for (let nonce = base; nonce < end; nonce += 1) {
      if (signal?.aborted) fail("MINER_ABORTED", "Mining was cancelled.");
      const header = {
        chainId: job.chainId,
        height: job.height,
        parentHash: job.parentHash,
        merkleRoot: job.merkleRoot,
        timestamp: job.timestamp,
        target,
        nonce,
      };
      const hash = await browserWorkHash(header, provider);
      attempts += 1;
      if (BigInt("0x" + hash) <= target) return { nonce, hash, attempts };
    }
    await onProgress({ attempts, height: job.height, jobId: job.jobId, nextNonce: end });
    if (end < endNonce) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  fail("MINER_NOT_FOUND", "No valid nonce was found in this bounded search range.");
}
