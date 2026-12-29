import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealSecret, openSecret } from "../../node/keyfile.js";
import { Pkcs11KeyProvider } from "../../node/key-provider-pkcs11.js";
import { LocalFileKeyProvider, KeyProviderError } from "../../node/key-provider.js";

const FAST = 100000;
const SEED = "11".repeat(32);
const PASS = "owner-passphrase-1";

test("owner key at rest: sealed file does not contain the plaintext seed", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-owner-atrest-"));
  try {
    const sealed = sealSecret(SEED, "snn-owner-key-v1", PASS, FAST);
    const path = join(dir, "owner-key.sealed.json");
    writeFileSync(path, JSON.stringify(sealed), { mode: 0o600 });
    const raw = readFileSync(path, "utf8");
    assert.equal(raw.includes(SEED), false, "sealed file must not contain plaintext seed");
    assert.equal(openSecret(JSON.parse(raw), "snn-owner-key-v1", PASS), SEED);
    assert.throws(() => openSecret(JSON.parse(raw), "snn-owner-key-v1", "wrong-passphrase"), (err) => err?.code === "BAD_PASSPHRASE" || err instanceof Error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owner key at rest: wrong passphrase and missing file fail closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-owner-atrest-"));
  try {
    assert.throws(() => new LocalFileKeyProvider(join(dir, "missing.hex")), (err) => err instanceof KeyProviderError && err.code === "NOT_FOUND");
    const path = join(dir, "seed.hex");
    writeFileSync(path, SEED, { mode: 0o600 });
    const lines = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args) => lines.push(args.join(" "));
    console.error = (...args) => lines.push(args.join(" "));
    try {
      const provider = new LocalFileKeyProvider(path);
      assert.ok(provider.publicKey);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    assert.equal(lines.some((line) => line.includes(SEED)), false, "plaintext seed must not be logged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PKCS#11: missing module fails closed with no default key", () => {
  const provider = new Pkcs11KeyProvider({ module: null, modulePath: null, pin: "pin", keyLabel: "owner" });
  assert.equal(provider.health().ok, false);
  assert.throws(() => provider.publicKey, (err) => err instanceof Error);
});

test("PKCS#11: wrong PIN fails closed", () => {
  const mod = {
    C_Initialize() { return 0; },
    C_OpenSession() { return 1; },
    C_Login(s, u, pin) { if (pin !== "right") throw new Error("bad pin"); return 0; },
    C_FindObjects() { return []; },
  };
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "wrong", keyLabel: "owner" });
  assert.equal(provider.health().ok, false);
  assert.throws(() => provider.publicKey, (err) => err instanceof Error);
});

test("PKCS#11: missing token objects fail closed", () => {
  const mod = {
    C_Initialize() { return 0; },
    C_OpenSession() { return 1; },
    C_Login() { return 0; },
    C_FindObjects() { return []; },
    C_GetAttributeValue() { return []; },
  };
  const provider = new Pkcs11KeyProvider({ module: mod, pin: "pin", keyLabel: "owner" });
  assert.equal(provider.health().ok, false);
  assert.throws(() => provider.publicKey, (err) => err instanceof Error);
});
