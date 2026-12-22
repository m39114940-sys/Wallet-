import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-protocol-version.js";

test("supported version accepted", () => {
  assert.equal(M.assertProtocolVersion(1), 1);
  assert.equal(M.isSupportedProtocolVersion(1), true);
});

test("downgrade rejected", () => {
  assert.throws(() => M.assertProtocolVersion(0), (e) => e.code === "P2P_PROTOCOL_DOWNGRADE_REJECTED" || e.code === "P2P_PROTOCOL_VERSION_UNSUPPORTED");
  assert.throws(() => M.assertNoDowngrade(0, 1), (e) => e.code === "P2P_PROTOCOL_DOWNGRADE_REJECTED");
});

test("unknown version rejected", () => {
  assert.throws(() => M.assertProtocolVersion(99), (e) => e.code === "P2P_PROTOCOL_VERSION_UNSUPPORTED");
});

test("isDowngradeAttempt", () => {
  assert.equal(M.isDowngradeAttempt(0, 1), true);
  assert.equal(M.isDowngradeAttempt(1, 1), false);
});
