import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { Pkcs11KeyProvider } from "../node/key-provider-pkcs11.js";

function makeModule(pubHex, privKey, signImpl) {
  return {
    C_Initialize() { return 0; },
    C_OpenSession() { return 7; },
    C_Login(s, u, pin) { if (pin !== "pin") throw new Error("bad pin"); return 0; },
    C_FindObjects() { return [1]; },
    C_GetAttributeValue() { return [{ value: Buffer.from(pubHex, "hex") }]; },
    C_SignInit() { return 0; },
    C_Sign(s, data) {
      if (signImpl) return signImpl(s, data);
      return new Uint8Array(cryptoSign(null, Buffer.from(data), privKey));
    },
  };
}

test("B39 HSM: sign and verify", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = makeModule(pubHex, privateKey);
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "pin", keyLabel: "k" });
  assert.equal(provider.publicKey, pubHex);
  const digest = new Uint8Array(32).fill(3);
  const sig = await provider.sign(digest);
  assert.equal(sig.length, 64);
  assert.equal(await provider.verify(digest, sig), true);
  assert.equal(provider.health().ok, true);
});

test("B39 HSM: rotate requires new label", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = makeModule(pubHex, privateKey);
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "pin", keyLabel: "k" });
  await assert.rejects(provider.rotate(), (err) => err.code === "HSM_ROTATION_UNSUPPORTED");
  const newPub = await provider.rotate("k2");
  assert.equal(typeof newPub, "string");
});

test("B39 HSM: sign failure surfaces error", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = makeModule(pubHex, privateKey, () => { throw new Error("session lost"); });
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "pin", keyLabel: "k" });
  const digest = new Uint8Array(32).fill(3);
  await assert.rejects(provider.sign(digest), (err) => err.code === "SIGN_FAILED" || err.code === "HSM_UNAVAILABLE");
});

test("B39 HSM: unavailable module fails closed", async () => {
  const provider = new Pkcs11KeyProvider({ module: null, modulePath: null, pin: "pin", keyLabel: "k" });
  assert.equal(provider.health().ok, false);
});
