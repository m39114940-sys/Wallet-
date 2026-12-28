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

import { BrowserPhoneResourceAdapter } from "./phone-resource-adapter.js";

export function buildShare(job, nonce, hash) {
  return { nonce, hash, jobId: job.id };
}

export function createBrowserResourceAdapter(options = {}) {
  return new BrowserPhoneResourceAdapter(options);
}

export { BrowserPhoneResourceAdapter };
