import { test } from "node:test";
import assert from "node:assert/strict";
import { seal, open } from "../node/hybrid-encryption-envelope.js";
import { ml_kem768 } from "../chain/pqc/ml-kem.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { createMlDsa65Provider } from "../chain/pqc/provider.js";
import { signPqc, verifyPqc } from "../js/hybrid-pqc-bridge.js";

function toHex(bytes) { return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join(""); }

function makeKeys() {
  const xPriv = new Uint8Array(32); xPriv[0] = 1;
  const xPub = x25519.getPublicKey(xPriv);
  const kemSeed = new Uint8Array(64); kemSeed[0] = 2;
  const { publicKey, secretKey } = ml_kem768.keygen(kemSeed);
  return { recipientKeys: { x25519PublicKey: xPub, mlkemPublicKey: publicKey }, recipientSecret: { x25519SecretKey: xPriv, mlkemSecretKey: secretKey } };
}

test("B47 share: seal/open round trip", () => {
  const { recipientKeys, recipientSecret } = makeKeys();
  const env = seal(recipientKeys, "share-payload", { chainId: "c" });
  const pt = open(recipientSecret, env, { chainId: "c" });
  assert.equal(new TextDecoder().decode(pt), "share-payload");
});

test("B47 share: tampered ciphertext fails", () => {
  const { recipientKeys, recipientSecret } = makeKeys();
  const env = seal(recipientKeys, "share-payload", { chainId: "c" });
  env.ciphertext[0] ^= 1;
  assert.throws(() => open(recipientSecret, env, { chainId: "c" }));
});

test("B47 share: tampered public key fails", () => {
  const { recipientKeys, recipientSecret } = makeKeys();
  const env = seal(recipientKeys, "share-payload", { chainId: "c" });
  env.x25519_pk[0] ^= 1;
  assert.throws(() => open(recipientSecret, env, { chainId: "c" }));
});

test("B47 share: ML-DSA signature verifies", () => {
  const provider = createMlDsa65Provider();
  const seed = new Uint8Array(32); seed[0] = 3;
  const kp = provider.keygen(seed);
  const pub = toHex(kp.publicKey);
  const sig = signPqc(kp.secretKey, "share");
  assert.equal(verifyPqc(pub, "share", sig), true);
});

test("B47 share: tampered signature fails", () => {
  const provider = createMlDsa65Provider();
  const seed = new Uint8Array(32); seed[0] = 4;
  const kp = provider.keygen(seed);
  const pub = toHex(kp.publicKey);
  const sig = signPqc(kp.secretKey, "share");
  const bad = sig.slice(0, -2) + "00";
  assert.equal(verifyPqc(pub, "share", bad), false);
});

test("B47 share: envelope version is 1", () => {
  const { recipientKeys } = makeKeys();
  const env = seal(recipientKeys, "x", { chainId: "c" });
  assert.equal(env.v, 1);
});
