import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-rate-limits.js";

test("rate limiter allows then blocks", () => {
  const rl = new M.P2PRateLimiter({ ratePerSec: 1, burst: 2 });
  assert.equal(rl.allow("peer1|block"), true);
  assert.equal(rl.allow("peer1|block"), true);
  assert.equal(rl.allow("peer1|block"), false);
});

test("timeout exceeded", () => {
  assert.throws(() => M.assertTimeoutBudget(0, 10, 100), (e) => e.code === "P2P_TIMEOUT_EXCEEDED");
});

test("timeout within budget", () => {
  assert.equal(M.assertTimeoutBudget(0, 100, 50), true);
});

test("peerRateLimitKey", () => {
  assert.equal(M.peerRateLimitKey("p", "block"), "p|block");
});
