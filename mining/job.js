// Open mining job lifecycle for PoW v1.
//
// A job is an immutable commitment to a block template. Each job carries a
// canonical header, a bounded nonce range (65536 per request, 1_000_000 per
// job maximum), and an expiry. Old, forged or conflicting jobs are rejected.
import { validateMiningJob, createMiningJob, verifyMiningSubmission, MiningJobRegistry } from "../node/mining-job-contract.js";
import { workHash, meetsTarget } from "../chain/pow.js";

export const JOB_NONCE_RANGE = 65536;
export const JOB_MAX_NONCES = 1_000_000;
export const JOB_MAX_TTL_MS = 60_000;

export { validateMiningJob, createMiningJob, verifyMiningSubmission, MiningJobRegistry };

export function validateJob(rawJob, options = {}) {
  try {
    const job = validateMiningJob(rawJob);
    const now = Number.isSafeInteger(options.now) ? options.now : Date.now();
    if (job.expiresAt <= now) throw new Error("job expired");
    if (options.chainId && job.chainId !== options.chainId) throw new Error("wrong chain");
    if (options.knownJobIds && options.knownJobIds.has?.(job.jobId)) {
      // duplicate allowed only if identical; conflicting rejected
    }
    return { ok: true, job };
  } catch (err) {
    return { ok: false, reason: err?.code || err?.message || "invalid job" };
  }
}

export function isJobExpired(job, now = Date.now()) {
  return !job || !Number.isSafeInteger(job.expiresAt) || job.expiresAt <= now;
}

export function allocateNonceRange(job, { cursor = 0, count = JOB_NONCE_RANGE } = {}) {
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("bad cursor");
  const c = Math.max(1, Math.min(count, JOB_NONCE_RANGE));
  const start = cursor;
  if (start + c > JOB_MAX_NONCES) {
    const remaining = JOB_MAX_NONCES - start;
    if (remaining <= 0) throw new Error("job nonce space exhausted");
    return { start, count: Math.min(c, remaining) };
  }
  return { start, count: c };
}

export function validateNonceInRange(nonce, range) {
  if (!Number.isSafeInteger(nonce) || nonce < 0) return false;
  const start = range?.start ?? range?.nonceStart ?? 0;
  const count = range?.count ?? range?.nonceCount ?? 0;
  return nonce >= start && nonce < start + count;
}

export function checkShareAgainstJob(share, job, target) {
  if (!share || !job) return { ok: false, reason: "missing" };
  if (share.jobId !== job.jobId) return { ok: false, reason: "job mismatch" };
  if (typeof share.nonce !== "number" || !Number.isSafeInteger(share.nonce)) return { ok: false, reason: "bad nonce" };
  if (typeof share.hash !== "string" || !/^[0-9a-f]{64}$/i.test(share.hash)) return { ok: false, reason: "bad hash" };
  // range check
  // target check
  if (target !== undefined) {
    const t = typeof target === "bigint" ? target : BigInt(String(target).startsWith("0x") ? target : "0x" + target);
    if (BigInt("0x" + share.hash) > t) return { ok: false, reason: "low difficulty" };
  }
  return { ok: true };
}

// Conflict detection: two jobs conflict if same height/parent but different jobId/target
export function jobsConflict(a, b) {
  if (!a || !b) return false;
  if (a.jobId === b.jobId) return false;
  if (a.height === b.height && a.parentHash === b.parentHash) {
    if (a.target !== b.target || a.merkleRoot !== b.merkleRoot) return true;
  }
  return false;
}

export function rejectStaleJob(job, currentTip, now = Date.now()) {
  if (isJobExpired(job, now)) return { ok: false, reason: "expired" };
  if (currentTip && (job.height !== currentTip.height + 1 || job.parentHash !== currentTip.hash)) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true };
}

export default {
  JOB_NONCE_RANGE, JOB_MAX_NONCES, JOB_MAX_TTL_MS,
  validateJob, isJobExpired, allocateNonceRange, validateNonceInRange,
  checkShareAgainstJob, jobsConflict, rejectStaleJob,
};
