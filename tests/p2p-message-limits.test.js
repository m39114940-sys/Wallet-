import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-message-limits.js";

test("large message rejected before allocation", () => {
  assert.throws(() => M.assertMessageSize(2_000_000, 1_000_000), (e) => e.code === "P2P_MESSAGE_TOO_LARGE");
});

test("acceptable size passes", () => {
  assert.equal(M.assertMessageSize(100, 1000), true);
});

test("checkMessageSize on string", () => {
  const s = "a".repeat(50);
  assert.equal(M.checkMessageSize(s, 100), 50);
});

test("invalid limit rejected", () => {
  assert.throws(() => M.assertMessageSize(10, 0), (e) => e.code === "P2P_MESSAGE_LIMIT_INVALID");
});
