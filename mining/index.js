// Mining SDK surface for third parties.
export function validateShare(share, { job, minDifficulty = 1 } = {}) {
  if (!share || typeof share !== "object") return { ok: false, reason: "bad shape" };
  if (typeof share.nonce !== "string" || !/^[0-9a-f]+$/i.test(share.nonce)) return { ok: false, reason: "bad nonce" };
  if (typeof share.hash !== "string" || !/^[0-9a-f]{64}$/i.test(share.hash)) return { ok: false, reason: "bad hash" };
  if (typeof share.jobId !== "string" || share.jobId.length === 0) return { ok: false, reason: "bad jobId" };
  if (job && share.jobId !== job.id) return { ok: false, reason: "job mismatch" };
  if (share._seen) return { ok: false, reason: "replayed" };
  const prefix = "0".repeat(minDifficulty);
  if (!share.hash.toLowerCase().startsWith(prefix)) return { ok: false, reason: "low difficulty" };
  return { ok: true };
}

export function handleJob(job) {
  if (!job || typeof job.id !== "string") throw new Error("bad job");
  return { id: job.id, target: job.target ?? "0".repeat(64), template: job.template ?? {} };
}

export function isReplayed(seenSet, shareKey) {
  if (seenSet.has(shareKey)) return true;
  seenSet.add(shareKey);
  return false;
}
