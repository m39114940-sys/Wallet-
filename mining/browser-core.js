// Core logic shared by the browser mining example.
export function parseJobResponse(text) {
  try {
    const job = JSON.parse(text);
    if (!job || typeof job.id !== "string") return { ok: false, error: "bad job" };
    return { ok: true, job };
  } catch {
    return { ok: false, error: "bad json" };
  }
}

export function buildShare(job, nonce, hash) {
  return { nonce, hash, jobId: job.id };
}
