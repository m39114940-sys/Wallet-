import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAccount, importSigningKey, signTransfer, verifyTransferSignature, toHex } from "../js/signing.js";
import { signText, verifyText } from "../chain/crypto.js";
import { createMlDsa65Provider } from "../chain/pqc/provider.js";
import {
  HYBRID_SIGNATURE_ENABLED,
  HYBRID_SIGNATURE_ENABLED as FLAG_VALUE,
  HYBRID_SIGNATURE_FLAG,
  HYBRID_SIGNATURE_SUITE,
  HYBRID_SIGNATURE_VERSION,
  LEGACY_ED25519_VERSION,
  decodeHybridSignatureEnvelope,
  generateHybridKeyPair,
  isHybridSignatureEnabled,
  signHybrid,
  verifyHybridSignature,
  verifyVersionedSignature,
} from "../chain/pqc/hybrid-signature.js";
import {
  DEFAULT_ITERATIONS,
  MAX_ITERATIONS,
  MIN_ITERATIONS,
  createLockedHybridKeyPair,
  lockHybridKeyPair,
  parseHybridKeyVault,
  unlockHybridKeyVault,
} from "../chain/pqc/hybrid-key-vault.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = JSON.parse(readFileSync(join(ROOT, "tests/fixtures/pqc/mldsa65-acvp.json"), "utf8"));
const hex = (value) => Uint8Array.from(Buffer.from(value, "hex"));
const hexOf = (bytes) => Buffer.from(bytes).toString("hex");

function keyPair(seedByte = 1) {
  return generateHybridKeyPair({
    enabled: true,
    ed25519Seed: new Uint8Array(32).fill(seedByte),
    mldsaSeed: new Uint8Array(32).fill(seedByte + 10),
  });
}

test("B37: hybrid signatures are disabled by default and isolated behind the feature flag", () => {
  assert.equal(HYBRID_SIGNATURE_ENABLED, false);
  assert.equal(FLAG_VALUE, false);
  assert.equal(HYBRID_SIGNATURE_FLAG, "SNN_HYBRID_SIGNATURES");
  assert.equal(isHybridSignatureEnabled({}), false);
  assert.equal(isHybridSignatureEnabled({ [HYBRID_SIGNATURE_FLAG]: "0" }), false);
  assert.equal(isHybridSignatureEnabled({ [HYBRID_SIGNATURE_FLAG]: "1" }), true);
  assert.throws(() => generateHybridKeyPair(), { code: "HYBRID_SIGNATURE_DISABLED" });
  const pair = keyPair();
  const message = Buffer.from("flagged message");
  const envelope = signHybrid(pair, message, { enabled: true });
  assert.equal(verifyHybridSignature(envelope, pair.ed25519.publicKey, pair.mldsa65.publicKey), false);
});

test("B37: hybrid keygen, sign and verify round-trip with version 2 and suite name", () => {
  const pair = keyPair(7);
  assert.equal(pair.version, HYBRID_SIGNATURE_VERSION);
  assert.equal(pair.suite, HYBRID_SIGNATURE_SUITE);
  assert.equal(pair.ed25519.seed.length, 32);
  assert.equal(pair.ed25519.publicKey.length, 32);
  assert.equal(pair.mldsa65.publicKey.length, 1952);
  assert.equal(pair.mldsa65.secretKey.length, 4032);
  const message = Buffer.from("smartnode hybrid transaction payload");
  const envelope = signHybrid(pair, message, { enabled: true });
  const decoded = decodeHybridSignatureEnvelope(envelope);
  assert.equal(decoded.version, 2);
  assert.equal(decoded.suite, "ed25519+mldsa65");
  assert.equal(Buffer.from(decoded.payload).toString("utf8"), message.toString("utf8"));
  assert.equal(decoded.ed25519Signature.length, 64);
  assert.equal(decoded.mldsa65Signature.length, 3309);
  assert.equal(verifyHybridSignature(envelope, pair.ed25519.publicKey, pair.mldsa65.publicKey, { enabled: true }), true);
  assert.equal(verifyVersionedSignature({
    version: 2,
    envelope,
    ed25519PublicKey: pair.ed25519.publicKey,
    mldsa65PublicKey: pair.mldsa65.publicKey,
  }, { enabled: true }), true);
});

test("B37: the same seed produces the same hybrid keys", () => {
  const a = keyPair(9);
  const b = keyPair(9);
  assert.equal(hexOf(a.ed25519.publicKey), hexOf(b.ed25519.publicKey));
  assert.equal(hexOf(a.mldsa65.publicKey), hexOf(b.mldsa65.publicKey));
  const c = keyPair(10);
  assert.notEqual(hexOf(a.mldsa65.publicKey), hexOf(c.mldsa65.publicKey));
});

test("B37: incomplete, wrong-length, unsupported-version and tampered envelopes are rejected", () => {
  const pair = keyPair(5);
  const message = Buffer.from("bounded payload");
  const envelope = signHybrid(pair, message, { enabled: true });
  const verify = (value, options = { enabled: true }) =>
    verifyHybridSignature(value, pair.ed25519.publicKey, pair.mldsa65.publicKey, options);
  assert.equal(verify(envelope), true);
  assert.equal(verify(envelope.subarray(0, envelope.length - 1)), false);
  assert.equal(verify(envelope.subarray(0, 100)), false);
  assert.equal(verify(new Uint8Array(0)), false);
  const badMagic = Buffer.from(envelope);
  badMagic[0] ^= 0x01;
  assert.equal(verify(badMagic), false);
  const badVersion = Buffer.from(envelope);
  badVersion[4] = 1;
  assert.equal(verify(badVersion), false);
  const badSuite = Buffer.from(envelope);
  badSuite[10] ^= 0x01;
  assert.equal(verify(badSuite), false);
  for (const position of [25, 30, 66, 129, 130, envelope.length - 3309, envelope.length - 1]) {
    const tampered = Buffer.from(envelope);
    tampered[position] ^= 0x01;
    assert.equal(verify(tampered), false, `byte ${position}`);
  }
  assert.equal(verifyHybridSignature(envelope, pair.ed25519.publicKey.subarray(0, 31), pair.mldsa65.publicKey, { enabled: true }), false);
  assert.equal(verifyHybridSignature(envelope, pair.ed25519.publicKey, pair.mldsa65.publicKey.subarray(0, 1951), { enabled: true }), false);
  assert.equal(verifyHybridSignature(envelope, new Uint8Array(32), pair.mldsa65.publicKey, { enabled: true }), false);
  assert.equal(verifyHybridSignature(envelope, pair.ed25519.publicKey, new Uint8Array(1952), { enabled: true }), false);
  assert.throws(() => decodeHybridSignatureEnvelope(envelope.subarray(0, envelope.length - 1)), { code: "HYBRID_SIGNATURE_ENCODING_LENGTH" });
  assert.throws(() => verifyVersionedSignature({ version: 99, envelope }, { enabled: true }), { code: "UNSUPPORTED_SIGNATURE_VERSION" });
});

test("B37: one half signing different data (mismatch) is rejected", () => {
  const pair = keyPair(6);
  const messageA = Buffer.from("payload-AA");
  const messageB = Buffer.from("payload-BB");
  const envA = signHybrid(pair, messageA, { enabled: true });
  const envB = signHybrid(pair, messageB, { enabled: true });
  assert.equal(envA.length, envB.length);
  // Ed25519 covers A, ML-DSA-65 covers B.
  const mixedMl = Buffer.concat([envA.subarray(0, envA.length - 3309), envB.subarray(envB.length - 3309)]);
  assert.equal(verifyHybridSignature(mixedMl, pair.ed25519.publicKey, pair.mldsa65.publicKey, { enabled: true }), false);
  // ML-DSA-65 covers A, Ed25519 covers B.
  const decoded = decodeHybridSignatureEnvelope(envA);
  const edOffset = 25 + decoded.payload.length + 32;
  const mixedEd = Buffer.concat([
    envA.subarray(0, edOffset),
    envB.subarray(edOffset, edOffset + 64),
    envA.subarray(edOffset + 64),
  ]);
  assert.equal(verifyHybridSignature(mixedEd, pair.ed25519.publicKey, pair.mldsa65.publicKey, { enabled: true }), false);
  // Payload changed while signatures stay on A.
  const changedPayload = Buffer.from(envA);
  changedPayload[25] ^= 0x01;
  assert.equal(verifyHybridSignature(changedPayload, pair.ed25519.publicKey, pair.mldsa65.publicKey, { enabled: true }), false);
});

test("B37: signatures from another key or a forged key pair are rejected", () => {
  const alice = keyPair(11);
  const bob = keyPair(12);
  const message = Buffer.from("ownership check");
  const envelope = signHybrid(alice, message, { enabled: true });
  assert.equal(verifyHybridSignature(envelope, alice.ed25519.publicKey, alice.mldsa65.publicKey, { enabled: true }), true);
  assert.equal(verifyHybridSignature(envelope, bob.ed25519.publicKey, bob.mldsa65.publicKey, { enabled: true }), false);
  assert.equal(verifyHybridSignature(envelope, bob.ed25519.publicKey, alice.mldsa65.publicKey, { enabled: true }), false);
  assert.equal(verifyHybridSignature(envelope, alice.ed25519.publicKey, bob.mldsa65.publicKey, { enabled: true }), false);
  assert.throws(() => signHybrid({ ...alice, ed25519: { ...alice.ed25519, seed: new Uint8Array(32).fill(99) } }, message, { enabled: true }), { code: "HYBRID_SIGNATURE_BAD_KEY" });
  assert.throws(() => signHybrid(alice, new Uint8Array(0), { enabled: true }), { code: "HYBRID_SIGNATURE_BAD_MESSAGE" });
  assert.throws(() => signHybrid(alice, new Uint8Array(4097), { enabled: true }), { code: "HYBRID_SIGNATURE_BAD_MESSAGE" });
});

test("B37: legacy Ed25519 transfers and chain signatures still verify with the flag off", async () => {
  const account = await createAccount();
  const signingKey = await importSigningKey(account.privateKeyDer);
  const publicKeyHex = toHex(account.publicKey);
  const fields = { chainId: "snn-b37", from: account.address, to: account.address, units: "1000", nonce: 0 };
  const signature = await signTransfer(signingKey, fields);
  const verdict = await verifyTransferSignature({ ...fields, publicKey: publicKeyHex, signature });
  assert.equal(verdict.ok, true);

  const privateKeyDerHex = toHex(account.privateKeyDer);
  const text = "SNN-VOTE-v1|snn-b37|precommit|1|0|abc";
  const textSignature = await signText(privateKeyDerHex, text);
  assert.equal(await verifyText(publicKeyHex, text, textSignature), true);
  assert.equal(verifyVersionedSignature({
    version: LEGACY_ED25519_VERSION,
    publicKey: account.publicKey,
    message: text,
    signature: hex(textSignature),
  }), true);
  assert.equal(verifyVersionedSignature({
    version: LEGACY_ED25519_VERSION,
    publicKey: account.publicKey,
    message: text + "x",
    signature: hex(textSignature),
  }), false);
  const broken = hex(textSignature);
  broken[0] ^= 0x01;
  assert.equal(verifyVersionedSignature({
    version: LEGACY_ED25519_VERSION,
    publicKey: account.publicKey,
    message: text,
    signature: broken,
  }), false);
});

test("B37: hybrid key generation and ML-DSA half match the pinned ACVP fixtures", () => {
  const vector = FIXTURE.keyGen[0];
  const pair = generateHybridKeyPair({
    enabled: true,
    ed25519Seed: new Uint8Array(32).fill(3),
    mldsaSeed: hex(vector.seed),
  });
  assert.equal(hexOf(pair.mldsa65.publicKey), vector.pk.toLowerCase());
  const provider = createMlDsa65Provider();
  const zeros = () => new Uint8Array(32);
  for (const item of FIXTURE.sigGen) {
    const signature = provider.sign(hex(item.sk), hex(item.message), {
      context: hex(item.context ?? ""),
      randomness: item.deterministic ? zeros() : hex(item.rnd),
    });
    assert.equal(hexOf(signature), item.signature.toLowerCase());
  }
  for (const item of FIXTURE.sigVer) {
    const accepted = provider.verify(hex(item.pk), hex(item.message), hex(item.signature), {
      context: hex(item.context ?? ""),
    });
    assert.equal(accepted, item.expected, `tc ${item.tcId}`);
  }
});

test("B37: key vault encrypts secrets at rest and never stores plaintext keys", async () => {
  const pair = keyPair(21);
  const passphrase = "correct horse battery staple";
  const secretHexes = [
    hexOf(pair.ed25519.seed),
    hexOf(pair.mldsa65.secretKey),
  ];
  const secretBase64 = [
    Buffer.from(pair.ed25519.seed).toString("base64"),
    Buffer.from(pair.mldsa65.secretKey).toString("base64"),
  ];
  const vault = await lockHybridKeyPair(pair, passphrase, { enabled: true, iterations: MIN_ITERATIONS });
  const serialized = JSON.stringify(vault);
  assert.ok(serialized.length < 20_000);
  for (const secret of [...secretHexes, ...secretBase64]) {
    assert.equal(serialized.includes(secret), false, "vault must not contain secret key material");
  }
  assert.equal("seed" in vault, false);
  assert.equal("secretKey" in vault, false);
  assert.equal(vault.ed25519PublicKey, hexOf(pair.ed25519.publicKey));
  assert.equal(vault.mldsa65PublicKey, hexOf(pair.mldsa65.publicKey));
  assert.equal(vault.kdf.name, "PBKDF2");
  assert.equal(vault.kdf.hash, "SHA-256");
  assert.equal(vault.kdf.iterations, MIN_ITERATIONS);
  assert.equal(vault.cipher.name, "AES-256-GCM");
  assert.equal(vault.cipher.iv.length, 24);
  assert.equal(vault.kdf.salt.length, 32);
  assert.equal(parseHybridKeyVault(serialized).format, "snn-pqc-key-vault");

  const unlocked = await unlockHybridKeyVault(vault, passphrase, { enabled: true });
  assert.equal(hexOf(unlocked.ed25519.seed), hexOf(pair.ed25519.seed));
  assert.equal(hexOf(unlocked.mldsa65.secretKey), hexOf(pair.mldsa65.secretKey));
  const message = Buffer.from("unlocked key signing test");
  const envelope = signHybrid(unlocked, message, { enabled: true });
  assert.equal(verifyHybridSignature(envelope, hex(vault.ed25519PublicKey), hex(vault.mldsa65PublicKey), { enabled: true }), true);
});

test("B37: key vault rejects wrong passphrase, tampering, bad parameters and flag-off use", async () => {
  const pair = keyPair(22);
  const vault = await lockHybridKeyPair(pair, "passphrase-1", { enabled: true, iterations: MIN_ITERATIONS });
  await assert.rejects(
    unlockHybridKeyVault(vault, "wrong-passphrase", { enabled: true }),
    (error) => error.code === "HYBRID_KEY_VAULT_DECRYPT_FAILED" && !error.message.includes(hexOf(pair.mldsa65.secretKey)),
  );
  await assert.rejects(unlockHybridKeyVault(vault, "passphrase-1"), { code: "HYBRID_SIGNATURE_DISABLED" });
  const tamperedData = structuredClone(vault);
  tamperedData.cipher.data = (tamperedData.cipher.data[0] === "0" ? "1" : "0") + tamperedData.cipher.data.slice(1);
  await assert.rejects(unlockHybridKeyVault(tamperedData, "passphrase-1", { enabled: true }), { code: "HYBRID_KEY_VAULT_DECRYPT_FAILED" });
  const tamperedPublic = structuredClone(vault);
  tamperedPublic.mldsa65PublicKey = (tamperedPublic.mldsa65PublicKey[0] === "0" ? "1" : "0") + tamperedPublic.mldsa65PublicKey.slice(1);
  await assert.rejects(unlockHybridKeyVault(tamperedPublic, "passphrase-1", { enabled: true }), { code: "HYBRID_KEY_VAULT_MISMATCH" });
  const tooFew = structuredClone(vault);
  tooFew.kdf.iterations = 1000;
  assert.throws(() => parseHybridKeyVault(tooFew), { code: "HYBRID_KEY_VAULT_INVALID" });
  const tooMany = structuredClone(vault);
  tooMany.kdf.iterations = MAX_ITERATIONS + 1;
  assert.throws(() => parseHybridKeyVault(tooMany), { code: "HYBRID_KEY_VAULT_INVALID" });
  assert.throws(() => parseHybridKeyVault({ ...vault, extra: true }), { code: "HYBRID_KEY_VAULT_INVALID" });
  assert.throws(() => parseHybridKeyVault("not json"), { code: "HYBRID_KEY_VAULT_INVALID" });
  await assert.rejects(lockHybridKeyPair(pair, "passphrase-1", { enabled: true, iterations: 999 }), { code: "HYBRID_KEY_VAULT_KDF" });
  await assert.rejects(lockHybridKeyPair(pair, "", { enabled: true }), { code: "HYBRID_KEY_VAULT_PASSPHRASE" });
  await assert.rejects(lockHybridKeyPair(pair, "passphrase-1"), { code: "HYBRID_SIGNATURE_DISABLED" });
});

test("B37: locked key pair helper returns only the encrypted vault and public keys", async () => {
  const passphrase = "helper-passphrase";
  const created = await createLockedHybridKeyPair(passphrase, { enabled: true, iterations: MIN_ITERATIONS });
  assert.equal("seed" in created, false);
  assert.equal("secretKey" in created, false);
  assert.equal(created.vault.format, "snn-pqc-key-vault");
  assert.equal(created.vault.kdf.iterations, MIN_ITERATIONS);
  const unlocked = await unlockHybridKeyVault(created.vault, passphrase, { enabled: true });
  assert.equal(hexOf(unlocked.ed25519.publicKey), created.ed25519PublicKey);
  assert.equal(hexOf(unlocked.mldsa65.publicKey), created.mldsa65PublicKey);
  const envelope = signHybrid(unlocked, Buffer.from("helper signing"), { enabled: true });
  assert.equal(verifyHybridSignature(envelope, hex(created.ed25519PublicKey), hex(created.mldsa65PublicKey), { enabled: true }), true);
  assert.equal(DEFAULT_ITERATIONS, 600_000);
});
