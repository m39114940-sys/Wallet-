import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeystore, parseKeystoreFile, unlockKeystore, MAX_ITERATIONS, MAX_KEYSTORE_BYTES } from "../js/keystore.js";
import { toHex, createAccount, addressFromPublicKey } from "../js/signing.js";

// Lower iteration count keeps the test fast. The app uses the production default.
const TEST_ITERATIONS = 100_000;
const PASS = "right-passphrase-1";

test("a new keystore is version 2 with an Ed25519 public key and a matching address", async () => {
  const { keystore, signingKey } = await createKeystore(PASS, TEST_ITERATIONS);
  assert.equal(keystore.version, 2);
  assert.equal(keystore.publicKey.length, 64);
  assert.equal(keystore.address, await addressFromPublicKey(Uint8Array.from(Buffer.from(keystore.publicKey, "hex"))));
  assert.equal(signingKey.type, "private");
  assert.equal(signingKey.extractable, false);
  assert.deepEqual(signingKey.usages, ["sign"]);
});

test("unlock restores a signing key whose public key matches the stored one", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  const unlocked = await unlockKeystore(JSON.parse(JSON.stringify(keystore)), PASS);
  assert.equal(unlocked.address, keystore.address);
  assert.equal(toHex(unlocked.publicKey), keystore.publicKey);
  assert.equal(unlocked.signingKey.extractable, false);
  assert.equal(Object.hasOwn(unlocked, "privateKeyDer"), false);
});

test("keystore creation returns only a non-extractable signing key and wipes exported PKCS#8 bytes", async () => {
  const subtle = globalThis.crypto.subtle;
  const realExportKey = subtle.exportKey;
  let exported = null;
  let plaintextHex = null;
  subtle.exportKey = async function (...args) {
    const result = await realExportKey.apply(subtle, args);
    if (args[0] === "pkcs8") {
      exported = new Uint8Array(result);
      plaintextHex = toHex(exported);
    }
    return result;
  };
  let created;
  try {
    created = await createKeystore(PASS, TEST_ITERATIONS);
  } finally {
    subtle.exportKey = realExportKey;
  }
  assert.ok(exported, "PKCS#8 export must have been observed");
  assert.notEqual(plaintextHex, "00".repeat(48));
  assert.deepEqual([...exported], new Array(48).fill(0), "temporary exported key bytes must be zeroed");
  assert.equal(Object.hasOwn(created, "privateKeyDer"), false);
  assert.deepEqual(Object.keys(created).sort(), ["keystore", "signingKey"]);
  assert.equal(created.signingKey.extractable, false);
  assert.equal(JSON.stringify(created.keystore).includes(plaintextHex), false, "stored keystore must not contain the plaintext key");
});

test("keystore creation wipes exported key bytes when encryption fails", async () => {
  const subtle = globalThis.crypto.subtle;
  const realExportKey = subtle.exportKey;
  const realEncrypt = subtle.encrypt;
  let exported = null;
  subtle.exportKey = async function (...args) {
    const result = await realExportKey.apply(subtle, args);
    if (args[0] === "pkcs8") exported = new Uint8Array(result);
    return result;
  };
  subtle.encrypt = async () => { throw new Error("encrypt failed"); };
  try {
    await assert.rejects(createKeystore(PASS, TEST_ITERATIONS), /encrypt failed/);
  } finally {
    subtle.exportKey = realExportKey;
    subtle.encrypt = realEncrypt;
  }
  assert.ok(exported);
  assert.deepEqual([...exported], new Array(48).fill(0), "exported key bytes must be zeroed on encryption error");
});

test("keystore creation wipes exported key bytes when signing-key import fails", async () => {
  const subtle = globalThis.crypto.subtle;
  const realExportKey = subtle.exportKey;
  const realImportKey = subtle.importKey;
  let exported = null;
  let importedKeyData = null;
  subtle.exportKey = async function (...args) {
    const result = await realExportKey.apply(subtle, args);
    if (args[0] === "pkcs8") exported = new Uint8Array(result);
    return result;
  };
  subtle.importKey = async function (format, keyData, algorithm, ...rest) {
    if (format === "pkcs8" && algorithm?.name === "Ed25519") {
      importedKeyData = keyData;
      throw new Error("import failed");
    }
    return realImportKey.apply(subtle, [format, keyData, algorithm, ...rest]);
  };
  try {
    await assert.rejects(createKeystore(PASS, TEST_ITERATIONS), /import failed/);
  } finally {
    subtle.exportKey = realExportKey;
    subtle.importKey = realImportKey;
  }
  assert.ok(exported);
  assert.ok(importedKeyData);
  assert.deepEqual([...exported], new Array(48).fill(0), "exported key bytes must be zeroed on import error");
  assert.deepEqual([...importedKeyData], new Array(48).fill(0), "imported key bytes must be zeroed on import error");
});

test("unlock wipes decrypted PKCS#8 bytes after importing and verifying the key", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  const subtle = globalThis.crypto.subtle;
  const realImportKey = subtle.importKey;
  let keyData = null;
  let plaintextHex = null;
  subtle.importKey = async function (format, data, algorithm, ...rest) {
    if (format === "pkcs8" && algorithm?.name === "Ed25519") {
      keyData = data;
      plaintextHex = toHex(data);
    }
    return realImportKey.apply(subtle, [format, data, algorithm, ...rest]);
  };
  let unlocked;
  try {
    unlocked = await unlockKeystore(keystore, PASS);
  } finally {
    subtle.importKey = realImportKey;
  }
  assert.ok(keyData, "PKCS#8 import must have been observed");
  assert.notEqual(plaintextHex, "00".repeat(48));
  assert.equal(unlocked.signingKey.extractable, false);
  assert.deepEqual([...keyData], new Array(48).fill(0), "decrypted key bytes must be zeroed after success");
});

test("unlock wipes decrypted key bytes when public-key verification fails", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  const other = await createAccount();
  keystore.publicKey = toHex(other.publicKey);
  keystore.address = other.address;
  const subtle = globalThis.crypto.subtle;
  const realImportKey = subtle.importKey;
  let keyData = null;
  subtle.importKey = async function (format, data, algorithm, ...rest) {
    if (format === "pkcs8" && algorithm?.name === "Ed25519") keyData = data;
    return realImportKey.apply(subtle, [format, data, algorithm, ...rest]);
  };
  try {
    await assert.rejects(unlockKeystore(keystore, PASS), /لا يطابق المفتاح العام/);
  } finally {
    subtle.importKey = realImportKey;
  }
  assert.ok(keyData);
  assert.deepEqual([...keyData], new Array(48).fill(0), "decrypted key bytes must be zeroed on verification failure");
});

test("unlock wipes decrypted key bytes when signing-key import fails", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  const subtle = globalThis.crypto.subtle;
  const realImportKey = subtle.importKey;
  let keyData = null;
  subtle.importKey = async function (format, data, algorithm, ...rest) {
    if (format === "pkcs8" && algorithm?.name === "Ed25519") {
      keyData = data;
      throw new Error("import failed");
    }
    return realImportKey.apply(subtle, [format, data, algorithm, ...rest]);
  };
  try {
    await assert.rejects(unlockKeystore(keystore, PASS), /import failed/);
  } finally {
    subtle.importKey = realImportKey;
  }
  assert.ok(keyData);
  assert.deepEqual([...keyData], new Array(48).fill(0), "decrypted key bytes must be zeroed on import failure");
});

test("createAccount wipes temporary PKCS#8 bytes when export fails", async () => {
  const subtle = globalThis.crypto.subtle;
  const realExportKey = subtle.exportKey;
  let privateKeyDer = null;
  subtle.exportKey = async function (format, key) {
    if (format === "pkcs8") {
      const result = await realExportKey.apply(subtle, [format, key]);
      privateKeyDer = new Uint8Array(result);
      return result;
    }
    throw new Error("public export failed");
  };
  try {
    await assert.rejects(createAccount(), /public export failed/);
  } finally {
    subtle.exportKey = realExportKey;
  }
  assert.ok(privateKeyDer);
  assert.deepEqual([...privateKeyDer], new Array(48).fill(0), "temporary exported key bytes must be zeroed on error");
});

test("a wrong passphrase is rejected with a generic error", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  await assert.rejects(unlockKeystore(keystore, "wrong-passphrase-1"), /كلمة المرور غير صحيحة/);
});

test("a tampered ciphertext is rejected", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  const flipped = keystore.cipher.data.slice(0, 2) === "00" ? "ff" + keystore.cipher.data.slice(2) : "00" + keystore.cipher.data.slice(2);
  keystore.cipher.data = flipped;
  await assert.rejects(unlockKeystore(keystore, PASS));
});

test("version 1 keystores from the earlier prototype are refused", () => {
  const legacy = {
    format: "snn-keystore",
    version: 1,
    address: "snn1" + "a".repeat(40),
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations: 600000, salt: "a".repeat(32) },
    cipher: { name: "AES-256-GCM", iv: "a".repeat(24), data: "a".repeat(128) },
  };
  assert.throws(() => parseKeystoreFile(JSON.stringify(legacy)), /الإصدار 2/);
});

test("a keystore paired with someone else's public key is rejected", async () => {
  const { keystore } = await createKeystore(PASS, TEST_ITERATIONS);
  const other = await createAccount();
  keystore.publicKey = toHex(other.publicKey);
  await assert.rejects(unlockKeystore(keystore, PASS));
});
