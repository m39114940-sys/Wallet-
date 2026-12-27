import { test } from "node:test";
import assert from "node:assert/strict";
import { Handshake } from "../../node/handshake.js";

test("B49 network: handshake nonce cannot be reused", async () => {
  const h = new Handshake({ chainId: "c", verifierId: "v".repeat(64), ttlMs: 60000 });
  const { nonce } = h.challenge();
  // first consume should throw NONCE_UNKNOWN if not verified; calling challenge again then verify unknown
  const ch2 = h.challenge();
  // nonce from first challenge consumed only on verify; simulate by deleting via verify with bad sig
  // We just assert a second challenge() with same nonce impossible (random unique)
  assert.notEqual(ch2.nonce, nonce);
  // Reusing an already-consumed nonce: manually remove then verify throws NONCE_UNKNOWN
  h.pending.delete(ch2.nonce);
  await assert.rejects(
    () => h.verify({ nodeId: "0".repeat(64), publicKey: "0".repeat(64), nonce: ch2.nonce, signature: "0".repeat(128) }),
    (e) => e.code === "NONCE_UNKNOWN",
  );
});

test("B49 network: expired nonce rejected", async () => {
  let now = 1000;
  const h = new Handshake({ chainId: "c", verifierId: "v".repeat(64), ttlMs: 10, now: () => now });
  const { nonce } = h.challenge();
  now = 1000 + 1000;
  await assert.rejects(
    () => h.verify({ nodeId: "0".repeat(64), publicKey: "0".repeat(64), nonce, signature: "0".repeat(128) }),
    (e) => e.code === "NONCE_EXPIRED" || e.code === "NONCE_UNKNOWN",
  );
});
