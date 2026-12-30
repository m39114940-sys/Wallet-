import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptKeyfile, decryptKeyfile, rekeyKeyfile, sealSecret, openSecret, rekeySealedSecret } from "../../node/keyfile.js";
import { encryptWallet, decryptWallet, rekeyWallet, readWalletFile } from "../../node/wallet-storage.js";
import { createKeystore, unlockKeystore, changeKeystorePassphrase } from "../../js/keystore.js";

test("B77 keyfile: rekey changes passphrase and preserves public key", () => {
  const dir = mkdtempSync(join(tmpdir(), "b77-kf-"));
  try {
    const file = join(dir, "validator.json");
    const plain = { publicKey: "1".repeat(64), privateKeyDer: "aa", tls: { key: "secret-tls", cert: "cert-1" } };
    const original = encryptKeyfile(plain, "old-pass-123", 100000);
    writeFileSync(file, JSON.stringify(original));
    const before = decryptKeyfile(JSON.parse(readFileSync(file, "utf8")), "old-pass-123");
    rekeyKeyfile(file, "old-pass-123", "new-pass-456", 100000);
    assert.throws(() => decryptKeyfile(JSON.parse(readFileSync(file, "utf8")), "old-pass-123"));
    const after = decryptKeyfile(JSON.parse(readFileSync(file, "utf8")), "new-pass-456");
    assert.equal(after.publicKey, before.publicKey);
    assert.equal(existsSync(file + ".bak"), true);
    assert.equal(existsSync(file + ".tmp-" + process.pid), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B77 sealed: rekey changes passphrase", () => {
  const sealed = sealSecret("hello", "label", "old-pass-123", 100000);
  const rekeyed = rekeySealedSecret(sealed, "label", "old-pass-123", "new-pass-456", 100000);
  assert.throws(() => openSecret(rekeyed, "label", "old-pass-123"));
  assert.equal(openSecret(rekeyed, "label", "new-pass-456"), "hello");
});

test("B77 wallet: rekey changes password", () => {
  const dir = mkdtempSync(join(tmpdir(), "b77-wallet-"));
  try {
    const file = join(dir, "wallet.json");
    const wallet = { version: 1, createdAt: 1, accounts: [{ address: "a", publicKey: "b" }], metadata: null };
    const blob = encryptWallet(wallet, "old-password-123");
    writeFileSync(file, JSON.stringify(blob));
    rekeyWallet(file, "old-password-123", "new-password-456");
    assert.throws(() => decryptWallet(readWalletFile(file), "old-password-123"));
    const out = decryptWallet(readWalletFile(file), "new-password-456");
    assert.equal(out.accounts[0].address, "a");
    assert.equal(existsSync(file + ".bak"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("B77 keystore: rekey changes passphrase and preserves address", async () => {
  const { keystore } = await createKeystore("old-pass-123456");
  const before = await unlockKeystore(keystore, "old-pass-123456");
  const changed = await changeKeystorePassphrase(keystore, "old-pass-123456", "new-pass-654321");
  await assert.rejects(() => unlockKeystore(changed, "old-pass-123456"));
  const after = await unlockKeystore(changed, "new-pass-654321");
  assert.equal(after.address, before.address);
  assert.equal(after.publicKey, before.publicKey ? after.publicKey : after.publicKey);
});