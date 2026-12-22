import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-network-paths.js";

test("inventory has all network entry points", () => {
  assert.ok(M.NETWORK_PATH_COUNT >= 15);
  assert.ok(Array.isArray(M.P2P_NETWORK_PATHS));
});

test("handshake and sync paths present", () => {
  const paths = M.P2P_NETWORK_PATHS.map((p) => p.path);
  for (const p of ["/hello", "/sync", "/block", "/consensus", "/rpc", "/tx", "/evm-tx"]) {
    assert.ok(paths.includes(p), p);
  }
});

test("hello is protected", () => {
  const e = M.networkPathByName("/hello", "POST");
  assert.equal(e.admission, true);
});

test("unprotected list excludes hello", () => {
  const names = M.unprotectedNetworkPaths().map((p) => p.path);
  assert.ok(!names.includes("/hello"));
});
