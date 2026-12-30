import { test } from "node:test";
import assert from "node:assert/strict";
import { Handshake } from "../../node/handshake.js";
import { createNodeIdentity, signHello } from "../../node/identity.js";

test("B70 p2p: hello from another chain is rejected", async () => {
  const id = await createNodeIdentity();
  const h1 = new Handshake({ chainId: "chain-a", verifierId: "v".repeat(64), ttlMs: 60000 });
  const ch = h1.challenge();
  // signature crafted for a different chainId
  const sig = await signHello(id, { chainId: "chain-b", verifierId: "v".repeat(64), nonce: ch.nonce });
  await assert.rejects(
    () => h1.verify({ nodeId: id.nodeId, publicKey: id.publicKey, nonce: ch.nonce, signature: sig }),
    () => true,
  );
});

test("B70 p2p: reused nonce rejected", async () => {
  const h = new Handshake({ chainId: "c", verifierId: "v".repeat(64), ttlMs: 60000 });
  const ch = h.challenge();
  h.pending.delete(ch.nonce);
  await assert.rejects(
    () => h.verify({ nodeId: "0".repeat(64), publicKey: "0".repeat(64), nonce: ch.nonce, signature: "0".repeat(128) }),
    (e) => e.code === "NONCE_UNKNOWN",
  );
});
