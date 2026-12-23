import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-path-protection.js";
import * as P from "../node/p2p-network-paths.js";
import { createSybilGuard } from "../node/p2p-sybil-guard.js";
import { P2PRateLimiter } from "../node/p2p-rate-limits.js";
import { MemoryP2PReplayLedger } from "../node/p2p-replay-ledger.js";

test("policyFor returns policy for all inventory paths", () => {
  for (const e of P.P2P_NETWORK_PATHS) {
    const p = M.policyFor(e.path);
    assert.ok(p, e.path);
  }
});

test("policyFor throws on unknown path", () => {
  assert.throws(() => M.policyFor("/nope"), (e) => e.code === "P2P_PATH_UNKNOWN");
});

test("enforceSize rejects oversized", () => {
  assert.throws(() => M.enforceSize("/rpc", 2_000_000, 1_000_000), (e) => e.code === "P2P_MESSAGE_TOO_LARGE");
  assert.equal(M.enforceSize("/rpc", 100, 1_000_000), true);
});

test("enforceSize no-op for non-size paths", () => {
  assert.equal(M.enforceSize("/status", 999999, 1), true);
});

test("enforceRate uses limiter", () => {
  const rl = new P2PRateLimiter({ ratePerSec: 1, burst: 1 });
  assert.equal(M.enforceRate("/rpc", "peer1", rl), true);
  assert.throws(() => M.enforceRate("/rpc", "peer1", rl), (e) => e.code === "P2P_RATE_LIMITED");
});

test("enforceReplay detects replay", () => {
  const rl = new MemoryP2PReplayLedger();
  assert.equal(M.enforceReplay("/tx", rl, "nonce-1"), true);
  assert.throws(() => M.enforceReplay("/tx", rl, "nonce-1"), (e) => e.code === "P2P_REPLAY_DETECTED");
});

test("enforceSybil rejects over limit", () => {
  const g = createSybilGuard({ perIpLimit: 1, perSubnetLimit: 10, globalLimit: 10 });
  assert.equal(M.enforceSybil("/sync", g, "1.2.3.4"), true);
  assert.throws(() => M.enforceSybil("/sync", g, "1.2.3.4"), (e) => e.code === "P2P_SYBIL_REJECTED");
});

test("enforceVersion rejects downgrade", () => {
  assert.throws(() => M.enforceVersion("/hello", 0, [1]), (e) => e.code === "P2P_PROTOCOL_DOWNGRADE_REJECTED");
  assert.equal(M.enforceVersion("/hello", 1, [1]), true);
});

test("enforceStaleTx rejects stale", () => {
  const tx = { round: 1, parentHash: "a", blockHeight: 5 };
  const ctx = { currentRound: 2, currentParentHash: "b", currentHeight: 6 };
  assert.throws(() => M.enforceStaleTx("/tx", tx, ctx), (e) => e.code === "P2P_STALE_TRANSACTION_REJECTED");
});

test("protectPath unified rejects on size", () => {
  const rl = new P2PRateLimiter();
  assert.throws(() => M.protectPath("/rpc", { byteLength: 5_000_000, sizeLimit: 1_000_000 }), (e) => e.code === "P2P_MESSAGE_TOO_LARGE");
});
