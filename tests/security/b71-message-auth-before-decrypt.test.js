import { test } from "node:test";
import assert from "node:assert/strict";
import { seal, open } from "../../node/hybrid-encryption-envelope.js";
import { sealChannelMessage, openChannelMessage } from "../../node/hybrid-message-channel.js";

test("B71 auth: tampered ciphertext rejected before plaintext", async () => {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../../chain/pqc/mlkem768.js");
  const rPriv = new Uint8Array(32).fill(1);
  const rPub = x25519.getPublicKey(rPriv);
  const ml = mlkem.keygen();
  const recipientKeys = { x25519PublicKey: rPub, mlkemPublicKey: ml.publicKey };
  const recipientSecret = { x25519SecretKey: rPriv, mlkemSecretKey: ml.secretKey };
  const env = seal(recipientKeys, new TextEncoder().encode("hello"), { chainId: "c1" });
  const tampered = { ...env, ciphertext: Uint8Array.from(env.ciphertext) };
  tampered.ciphertext[0] ^= 1;
  assert.throws(() => open(recipientSecret, tampered, { chainId: "c1" }));
});

test("B71 auth: tampered tag rejected", async () => {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const mlkem = await import("../../chain/pqc/mlkem768.js");
  const rPriv = new Uint8Array(32).fill(2);
  const rPub = x25519.getPublicKey(rPriv);
  const ml = mlkem.keygen();
  const recipientKeys = { x25519PublicKey: rPub, mlkemPublicKey: ml.publicKey };
  const recipientSecret = { x25519SecretKey: rPriv, mlkemSecretKey: ml.secretKey };
  const env = seal(recipientKeys, new TextEncoder().encode("hello"), { chainId: "c1" });
  const tampered = { ...env, tag: Uint8Array.from(env.tag) };
  tampered.tag[0] ^= 1;
  assert.throws(() => open(recipientSecret, tampered, { chainId: "c1" }));
});

test("B71 auth: channel bad packet rejected", () => {
  assert.throws(() => openChannelMessage({}, { suite: "x", version: 1, envelopeB64: "AAAA" }));
});
