import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  InMemoryKeyProvider,
  LocalFileKeyProvider,
  ExternalKeyProvider,
  createKeyProvider,
  verifyWithPublicKey,
  KeyProviderError,
} from "../node/key-provider.js";

const SEED = "11".repeat(32);
const DIGEST = new Uint8Array(createHash("sha256").update("smartnode-key-provider").digest());

test("in-memory provider signs bytes that its public key verifies", async () => {
  const provider = new InMemoryKeyProvider(SEED);
  const signature = await provider.sign(DIGEST);
  assert.equal(signature.length, 64);
  assert.equal(verifyWithPublicKey(provider.publicKey, DIGEST, signature), true);
  assert.deepEqual(provider.health(), { ok: true, detail: "in-memory ed25519" });
});

test("a different digest or key does not verify", async () => {
  const provider = new InMemoryKeyProvider(SEED);
  const other = new InMemoryKeyProvider("22".repeat(32));
  const signature = await provider.sign(DIGEST);
  assert.equal(verifyWithPublicKey(provider.publicKey, new Uint8Array(32).fill(7), signature), false);
  assert.equal(verifyWithPublicKey(other.publicKey, DIGEST, signature), false);
});

test("the private seed is not exposed by the provider", () => {
  const provider = new InMemoryKeyProvider(SEED);
  const values = Object.getOwnPropertyNames(provider).map((name) => String(provider[name]));
  assert.equal(values.some((value) => value.includes(SEED)), false);
});

test("local file provider accepts a 0600 seed file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-"));
  try {
    const path = join(dir, "seed.hex");
    writeFileSync(path, SEED + "\n", { mode: 0o600 });
    const provider = new LocalFileKeyProvider(path);
    const signature = await provider.sign(DIGEST);
    assert.equal(verifyWithPublicKey(provider.publicKey, DIGEST, signature), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local file provider rejects a permissive seed file", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "kp-"));
  try {
    const path = join(dir, "seed.hex");
    writeFileSync(path, SEED, { mode: 0o644 });
    assert.throws(() => new LocalFileKeyProvider(path), (err) => err instanceof KeyProviderError && err.code === "BAD_PERMISSIONS");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("external provider fails closed when the agent is missing", async () => {
  const provider = new ExternalKeyProvider("/nonexistent/snn-signer-agent");
  assert.throws(() => provider.publicKey, (err) => err instanceof KeyProviderError && err.code === "UNAVAILABLE");
  await assert.rejects(provider.sign(DIGEST), (err) => err.code === "UNAVAILABLE" || err.code === "SIGN_FAILED");
  assert.equal(provider.health().ok, false);
});

test("unknown provider type and bad digest are rejected", async () => {
  assert.throws(() => createKeyProvider("bogus", {}), (err) => err.code === "BAD_TYPE");
  const provider = createKeyProvider("memory", { seedHex: SEED });
  await assert.rejects(provider.sign("not-hex"), (err) => err.code === "BAD_DIGEST");
  await assert.rejects(provider.sign(new Uint8Array(0)), (err) => err.code === "BAD_DIGEST");
  assert.equal((await provider.sign("00ff")).length, 64);
});
