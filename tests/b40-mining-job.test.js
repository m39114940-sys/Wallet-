import { test } from "node:test";
import assert from "node:assert/strict";
import { allocateNonceRange, validateNonceInRange, jobsConflict, rejectStaleJob, JOB_NONCE_RANGE, JOB_MAX_NONCES } from "../mining/job.js";

test("allocateNonceRange defaults 65536", () => {
  const r = allocateNonceRange({ jobId: "x" });
  assert.equal(r.count, 65536);
  assert.equal(r.start, 0);
});

test("allocateNonceRange caps at 1M", () => {
  const r = allocateNonceRange({ jobId: "x" }, { cursor: 999000, count: 65536 });
  assert.ok(r.start + r.count <= 1000000);
});

test("validateNonceInRange", () => {
  const range = { start: 10, count: 5 };
  assert.equal(validateNonceInRange(12, range), true);
  assert.equal(validateNonceInRange(20, range), false);
});

test("jobsConflict detects conflict", () => {
  const a = { jobId: "a", height: 2, parentHash: "p", target: "t1", merkleRoot: "m" };
  const b = { jobId: "b", height: 2, parentHash: "p", target: "t2", merkleRoot: "m" };
  assert.equal(jobsConflict(a, b), true);
  const c = { jobId: "c", height: 2, parentHash: "p", target: "t1", merkleRoot: "m" };
  assert.equal(jobsConflict(a, c), false);
});

test("rejectStaleJob expired", () => {
  const job = { jobId: "j", expiresAt: Date.now() - 1000, height: 2, parentHash: "p" };
  const r = rejectStaleJob(job, { height: 1, hash: "p" }, Date.now());
  assert.equal(r.ok, false);
});

test("constants", () => {
  assert.equal(JOB_NONCE_RANGE, 65536);
  assert.equal(JOB_MAX_NONCES, 1000000);
});
