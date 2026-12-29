import { test } from "node:test";
import assert from "node:assert/strict";
import { domainContext } from "../../chain/pqc/policy.js";
import { OWNER_DOMAIN_SEPARATORS, ownerConsensusMessage } from "../../node/owner-key-consensus.js";
import { helloMessage } from "../../node/identity.js";

test("B70 domain: different purposes produce different contexts", () => {
  const a = domainContext({ protocol: "snn", chainId: "c1", purpose: "tx", version: 1 });
  const b = domainContext({ protocol: "snn", chainId: "c1", purpose: "share", version: 1 });
  assert.notEqual(a, b);
});

test("B70 domain: owner BLOCK and CHECKPOINT domains differ", () => {
  assert.notEqual(OWNER_DOMAIN_SEPARATORS.BLOCK, OWNER_DOMAIN_SEPARATORS.CHECKPOINT);
  const m1 = ownerConsensusMessage({ operationType: "BLOCK", chainId: "c1", height: 1, blockHash: "0".repeat(64) });
  const m2 = ownerConsensusMessage({ operationType: "CHECKPOINT", chainId: "c1", height: 1, blockHash: "0".repeat(64) });
  assert.notEqual(m1, m2);
});

test("B70 domain: p2p hello binds chainId", () => {
  const a = helloMessage({ chainId: "c1", verifierId: "v", nonce: "n", nodeId: "i" });
  const b = helloMessage({ chainId: "c2", verifierId: "v", nonce: "n", nodeId: "i" });
  assert.notEqual(a, b);
});
