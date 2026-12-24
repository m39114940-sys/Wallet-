import { test } from "node:test";
import assert from "node:assert/strict";
import {
  seal,
  open,
  HYBRID_ENVELOPE_VERSION,
  envelopeToBase64,
  envelopeFromBase64,
} from "../node/hybrid-encryption-envelope.js";
async function makeKeys() {
  // X25519 via noble is internal; use envelope-compatible keys by generating via module helpers? 
  // We'll use the module's expected shape with random bytes and a real X25519 pair.
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  return {
    recipientKeys: { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey },
    recipientSecret: { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey },
  };
}

test("seal/open round-trips", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const aad = { chainId: "test-chain" };
  const env = seal(recipientKeys, "hello world", aad);
  assert.equal(env.v, HYBRID_ENVELOPE_VERSION);
  const opened = open(recipientSecret, env, aad);
  assert.equal(new TextDecoder().decode(opened), "hello world");
});

test("wrong AAD fails", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const aad = { chainId: "test-chain" };
  const env = seal(recipientKeys, "hello", aad);
  assert.throws(() => open(recipientSecret, env, { chainId: "other" }), { code: "ENVELOPE_DECRYPTION_FAILED" });
});

test("downgrade rejected", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const aad = { chainId: "c" };
  const env = seal(recipientKeys, "hi", aad);
  const bad = { ...env, v: 0 };
  assert.throws(() => open(recipientSecret, bad, aad), { code: "ENVELOPE_DOWNGRADE" });
  const missing = { ...env };
  delete missing.tag;
  assert.throws(() => open(recipientSecret, missing, aad), { code: "ENVELOPE_DOWNGRADE" });
});

test("wrong key fails", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const other = await makeKeys();
  const aad = { chainId: "c" };
  const env = seal(recipientKeys, "hi", aad);
  assert.throws(() => open(other.recipientSecret, env, aad), { code: "ENVELOPE_DECRYPTION_FAILED" });
});

test("a truncated GCM tag or a truncated ciphertext is rejected", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const aad = { chainId: "c" };
  const env = seal(recipientKeys, "hi", aad);
  const shortTag = { ...env, tag: env.tag.slice(0, 12) };
  assert.throws(() => open(recipientSecret, shortTag, aad), { code: "ENVELOPE_TAG_LENGTH" });
  const shortCt = { ...env, ciphertext: env.ciphertext.slice(0, 1) };
  assert.throws(() => open(recipientSecret, shortCt, aad), { code: "ENVELOPE_DECRYPTION_FAILED" });
});

test("base64 round-trips", async () => {
  const { recipientKeys, recipientSecret } = await makeKeys();
  const aad = { chainId: "c" };
  const env = seal(recipientKeys, "hi", aad);
  const b64 = envelopeToBase64(env);
  const env2 = envelopeFromBase64(b64);
  const opened = open(recipientSecret, env2, aad);
  assert.equal(new TextDecoder().decode(opened), "hi");
});
