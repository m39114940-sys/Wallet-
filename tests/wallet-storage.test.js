import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as W from "../node/wallet-storage.js";

const wallet = { version: 1, createdAt: 1000, accounts: [{ address: "snn1abc", publicKey: "pk" }], metadata: null };

test("validateWalletInput accepts valid", () => {
  assert.equal(W.validateWalletInput(wallet), true);
});

test("validateWalletInput rejects secret leak", () => {
  assert.throws(() => W.validateWalletInput({ ...wallet, accounts: [{ address: "a", publicKey: "pk", privateKey: "x" }] }), (e) => e.code === "WALLET_SECRET_LEAK");
});

test("validateWalletInput rejects bad version", () => {
  assert.throws(() => W.validateWalletInput({ ...wallet, version: 2 }), (e) => e.code === "WALLET_VERSION_INVALID");
});

test("atomicWrite + readWalletFile round trip", () => {
  const dir = mkdtempSync(join(tmpdir(), "w-"));
  const p = join(dir, "wallet.json");
  W.atomicWrite(p, JSON.stringify(wallet));
  const r = W.readWalletFile(p);
  assert.equal(r.accounts[0].address, "snn1abc");
  rmSync(dir, { recursive: true, force: true });
});

test("atomicWrite creates backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "w-"));
  const p = join(dir, "wallet.json");
  W.atomicWrite(p, JSON.stringify(wallet));
  const w2 = { ...wallet, createdAt: 2000 };
  W.atomicWrite(p, JSON.stringify(w2));
  const bak = join(dir, "wallet.json.bak");
  assert.ok(existsSync(bak));
  rmSync(dir, { recursive: true, force: true });
});

test("recoverWallet from backup", () => {
  const dir = mkdtempSync(join(tmpdir(), "w-"));
  const p = join(dir, "wallet.json");
  W.atomicWrite(p, JSON.stringify(wallet));
  W.atomicWrite(p, JSON.stringify(wallet));
  writeFileSync(p, "{bad json");
  const res = W.recoverWallet(p);
  assert.equal(res.recovered, true);
  const r = W.readWalletFile(p);
  assert.equal(r.createdAt, 1000);
  rmSync(dir, { recursive: true, force: true });
});

test("encrypt/decrypt round trip", () => {
  const blob = W.encryptWallet(wallet, "password123");
  const out = W.decryptWallet(blob, "password123");
  assert.equal(out.accounts[0].address, "snn1abc");
});

test("decrypt wrong password fails", () => {
  const blob = W.encryptWallet(wallet, "password123");
  assert.throws(() => W.decryptWallet(blob, "wrongpass1"), (e) => e.code === "WALLET_DECRYPT_FAILED");
});

test("decrypt tampered fails", () => {
  const blob = W.encryptWallet(wallet, "password123");
  const tampered = { ...blob, ct: Buffer.from("x").toString("base64") + blob.ct.slice(4) };
  assert.throws(() => W.decryptWallet(tampered, "password123"));
});

test("external adapter requires consent", () => {
  const a = new W.ExternalWalletAdapter({ origin: "https://example.com", capabilities: ["sign"] });
  assert.throws(() => a.connect(false), (e) => e.code === "WALLET_ADAPTER_CONSENT_REQUIRED");
  assert.equal(a.connect(true), true);
  assert.equal(a.hasCapability("sign"), true);
});

test("external adapter requestSign requires chainId/domain", () => {
  const a = new W.ExternalWalletAdapter({ origin: "https://example.com" });
  a.connect(true);
  assert.throws(() => a.requestSign({}), (e) => e.code === "WALLET_ADAPTER_CHAIN_INVALID");
  assert.throws(() => a.requestSign({ chainId: "c" }), (e) => e.code === "WALLET_ADAPTER_DOMAIN_INVALID");
});
