import { test } from "node:test";
import assert from "node:assert/strict";
import { validateShare, handleJob, isReplayed } from "../mining/index.js";
import { parseJobResponse, buildShare } from "../mining/browser-core.js";

test("validateShare accepts valid", () => {
  const r = validateShare({ nonce: "abc", hash: "0".repeat(64), jobId: "j1" }, { minDifficulty: 1 });
  assert.equal(r.ok, true);
});

test("validateShare rejects invalid hash", () => {
  const r = validateShare({ nonce: "abc", hash: "xyz", jobId: "j1" });
  assert.equal(r.ok, false);
});

test("validateShare rejects low difficulty", () => {
  const r = validateShare({ nonce: "abc", hash: "f".repeat(64), jobId: "j1" }, { minDifficulty: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "low difficulty");
});

test("validateShare rejects replayed", () => {
  const s = { nonce: "abc", hash: "0".repeat(64), jobId: "j1", _seen: true };
  const r = validateShare(s);
  assert.equal(r.ok, false);
  assert.equal(r.reason, "replayed");
});

test("validateShare job mismatch", () => {
  const r = validateShare({ nonce: "abc", hash: "0".repeat(64), jobId: "j2" }, { job: { id: "j1" } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, "job mismatch");
});

test("handleJob", () => {
  const j = handleJob({ id: "j1", target: "t", template: { a: 1 } });
  assert.equal(j.id, "j1");
  assert.equal(j.target, "t");
});

test("isReplayed", () => {
  const set = new Set();
  assert.equal(isReplayed(set, "k"), false);
  assert.equal(isReplayed(set, "k"), true);
});

test("parseJobResponse + buildShare", () => {
  const r = parseJobResponse(JSON.stringify({ id: "j1" }));
  assert.equal(r.ok, true);
  const share = buildShare(r.job, "n", "0".repeat(64));
  assert.equal(share.jobId, "j1");
});

test("two miners submit to same node", () => {
  const seen = new Set();
  const s1 = { nonce: "a", hash: "0".repeat(64), jobId: "j1" };
  const s2 = { nonce: "b", hash: "0".repeat(64), jobId: "j1" };
  assert.equal(isReplayed(seen, s1.nonce), false);
  assert.equal(isReplayed(seen, s2.nonce), false);
});
