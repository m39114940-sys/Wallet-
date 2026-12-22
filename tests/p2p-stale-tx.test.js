import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-stale-tx.js";

test("stale by round", () => {
  assert.equal(M.isStaleTransaction({ round: 1 }, { currentRound: 2 }), true);
  assert.equal(M.staleTransactionReason({ round: 1 }, { currentRound: 2 }), "round-changed");
});

test("fresh tx passes", () => {
  assert.equal(M.isStaleTransaction({ round: 2, parentHash: "a", blockHeight: 5 }, { currentRound: 2, currentParentHash: "a", currentHeight: 5 }), false);
});

test("assertFreshTransaction throws", () => {
  assert.throws(() => M.assertFreshTransaction({ round: 1 }, { currentRound: 2 }), (e) => e.code === "P2P_STALE_TRANSACTION_REJECTED");
});
