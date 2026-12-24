import { test } from "node:test";
import assert from "node:assert/strict";
import { sealChannelMessage, openChannelMessage, channelPacketToBase64, channelPacketFromBase64, HYBRID_CHANNEL_SUITE } from "../node/hybrid-message-channel.js";

async function makeKeys() {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return { recipientKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey }, recipientSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey } };
}

test("channel round-trips", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const pkt = sealChannelMessage(recipientKeys, "hello node", { chainId: "c" });
  const opened = openChannelMessage(recipientSecret, pkt, { chainId: "c" });
  assert.equal(new TextDecoder().decode(opened), "hello node");
});

test("tamper rejected", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const pkt = sealChannelMessage(recipientKeys, "hi", { chainId: "c" });
  const bad = { ...pkt, envelopeB64: pkt.envelopeB64.slice(0, -4) + "AAAA" };
  assert.throws(() => openChannelMessage(recipientSecret, bad, { chainId: "c" }));
});

test("downgrade rejected", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const pkt = sealChannelMessage(recipientKeys, "hi", { chainId: "c" });
  const bad = { ...pkt, suite: "plain" };
  assert.throws(() => openChannelMessage(recipientSecret, bad, { chainId: "c" }), { code: "HYBRID_CHANNEL_SUITE_MISMATCH" });
});

test("two-node base64 round trip", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const pkt = sealChannelMessage(recipientKeys, "payload", { chainId: "c" });
  const b64 = channelPacketToBase64(pkt);
  const pkt2 = channelPacketFromBase64(b64);
  const opened = openChannelMessage(recipientSecret, pkt2, { chainId: "c" });
  assert.equal(new TextDecoder().decode(opened), "payload");
});