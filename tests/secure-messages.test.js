import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isSessionLocked,
  encryptText,
  decryptText,
  copyEnvelopeBase64,
  loadEnvelopeBase64,
} from "../js/secure-messages.js";

test("locked session blocks encrypt/decrypt", () => {
  const session = null;
  assert.equal(isSessionLocked(session), true);
  assert.throws(() => encryptText({ session, recipientKeys: {}, text: "hi" }), { code: "SESSION_LOCKED" });
  assert.throws(() => decryptText({ session, recipientSecret: {}, envelope: {} }), { code: "SESSION_LOCKED" });
});

test("unlocked session encrypts and decrypts", async () => {
  const { x25519 } = await import("@noble/curves/ed25519.js");
  const sk = x25519.utils.randomSecretKey();
  const pk = x25519.getPublicKey(sk);
  const mlkem = await import("../chain/pqc/mlkem768.js");
  const kem = mlkem.keygen();
  const session = { signingKey: {}, locked: false };
  const recipientKeys = { x25519PublicKey: pk, mlkemPublicKey: kem.publicKey };
  const recipientSecret = { x25519SecretKey: sk, mlkemSecretKey: kem.secretKey };
  const env = encryptText({ session, recipientKeys, text: "secret", chainId: "c" });
  const b64 = copyEnvelopeBase64(env);
  const env2 = loadEnvelopeBase64(b64);
  const text = decryptText({ session, recipientSecret, envelope: env2, chainId: "c" });
  assert.equal(text, "secret");
});

test("locked after lock", () => {
  const session = { signingKey: {}, locked: true };
  assert.equal(isSessionLocked(session), true);
});
