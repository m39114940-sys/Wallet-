import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { Buffer } from "node:buffer";
import { Pkcs11KeyProvider } from "../../node/key-provider-pkcs11.js";

function makeModule(pubHex, privKey, signImpl) {
  return {
    C_Initialize() { return 0; },
    C_OpenSession() { return 7; },
    C_Login(s, u, pin) { if (pin !== "secret-pin") throw new Error("bad pin"); return 0; },
    C_FindObjects() { return [1]; },
    C_GetAttributeValue() { return [{ value: Buffer.from(pubHex, "hex") }]; },
    C_SignInit() { return 0; },
    C_Sign(s, data) {
      if (signImpl) return signImpl(s, data);
      return new Uint8Array(cryptoSign(null, Buffer.from(data), privKey));
    },
    C_CloseSession() { return 0; },
  };
}

test("HSM reconnect: one session loss is recovered and sign succeeds", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  let lost = true;
  const mod = makeModule(pubHex, privateKey, () => {
    if (lost) { lost = false; throw new Error("session lost"); }
    return new Uint8Array(cryptoSign(null, Buffer.from(new Uint8Array(32).fill(3)), privateKey));
  });
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "secret-pin", keyLabel: "k" });
  const digest = new Uint8Array(32).fill(3);
  const sig = await provider.sign(digest);
  assert.equal(sig.length, 64);
});

test("HSM reconnect: failed reconnect surfaces clear error without fallback", async () => {
  const { publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = {
    C_Initialize() { throw new Error("module init failed"); },
    C_OpenSession() { return 7; },
    C_Login() { return 0; },
    C_FindObjects() { return [1]; },
    C_GetAttributeValue() { return [{ value: Buffer.from(pubHex, "hex") }]; },
    C_SignInit() { return 0; },
    C_Sign() { throw new Error("session lost"); },
    C_CloseSession() { return 0; },
  };
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "secret-pin", keyLabel: "k" });
  // Force construction to not throw; provider should be unavailable.
  assert.equal(provider.health().ok, false);
  const digest = new Uint8Array(32).fill(3);
  await assert.rejects(provider.sign(digest), (err) => err.code === "HSM_UNAVAILABLE");
});

test("HSM reconnect: repeated session loss fails after one retry", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = makeModule(pubHex, privateKey, () => { throw new Error("session lost"); });
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "secret-pin", keyLabel: "k" });
  const digest = new Uint8Array(32).fill(3);
  await assert.rejects(provider.sign(digest), (err) => /session|SIGN_FAILED|HSM_UNAVAILABLE/i.test(err.code + " " + err.message));
});

test("HSM reconnect: no PIN or key material is logged", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spki = publicKey.export({ type: "spki", format: "der" });
  const pubHex = spki.subarray(12).toString("hex");
  const mod = makeModule(pubHex, privateKey);
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "secret-pin", keyLabel: "k" });
  const captured = [];
  const origLog = console.log;
  const origErr = console.error;
  const origWrite = process.stderr.write.bind(process.stderr);
  console.log = (...a) => captured.push(a.join(" "));
  console.error = (...a) => captured.push(a.join(" "));
  process.stderr.write = (chunk, ...rest) => { captured.push(String(chunk)); return origWrite(chunk, ...rest); };
  try {
    await provider.sign(new Uint8Array(32).fill(3));
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.stderr.write = origWrite;
  }
  const joined = captured.join("\n");
  assert.equal(joined.includes("secret-pin"), false);
  assert.equal(joined.includes(privateKey.toString("hex")), false);
  assert.equal(joined.includes(pubHex), false);
});