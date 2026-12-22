import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../node/p2p-peer-identity.js";

test("disabled by default", () => {
  const g = new M.PeerIdentityGate();
  assert.equal(g.enabled, false);
  assert.equal(M.MTLS_ENABLED_BY_DEFAULT, false);
  assert.equal(M.PEER_IDENTITY_GATE_ENABLED_BY_DEFAULT, false);
});

test("disabled gate refuses bind", () => {
  const g = new M.PeerIdentityGate();
  assert.throws(() => g.bindCertificate("fp", "node1"), (e) => e.code === "P2P_PEER_IDENTITY_GATE_DISABLED");
});

test("enabled gate binds and detects conflict", () => {
  const g = new M.PeerIdentityGate({ enabled: true, mtls: true });
  assert.equal(g.bindCertificate("fp", "node1"), true);
  assert.throws(() => g.bindCertificate("fp", "node2"), (e) => e.code === "P2P_PEER_IDENTITY_CONFLICT");
});

test("mtls requires enabled", () => {
  assert.throws(() => M.peerIdentityGateConfig({ enabled: false, mtls: true }), (e) => e.code === "P2P_PEER_IDENTITY_CONFIG_INVALID");
});
