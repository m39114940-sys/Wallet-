import { test } from "node:test";
import assert from "node:assert/strict";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { keys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, secret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("B142: rekey triggers at bound and old key stops working", async () => {
  const a = await makeKeys(); const b = await makeKeys();
  const ta = new HybridPeerTransport({ localKeys: a.keys, localSecret: a.secret, rekeyAfterMessages: 2 });
  const tb = new HybridPeerTransport({ localKeys: b.keys, localSecret: b.secret });
  ta.handshake("B", b.keys);
  tb.handshake("A", a.keys);
  const pkt = ta.seal("B", "hello", { chainId: "c" });
  ta.seal("B", "second", { chainId: "c" });
  assert.equal(ta.shouldRekey("B"), true);
  const newKeys = await makeKeys();
  tb.rotateKeys(newKeys.keys, newKeys.secret, { windowMs: 0 });
  assert.throws(() => tb.open("A", pkt, { chainId: "c" }));
});