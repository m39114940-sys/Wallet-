// Network initialization must never overwrite an existing Genesis or validator key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAccount } from "../js/signing.js";
import { decryptKeyfile } from "../node/keyfile.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));
const TOOLS_CLI = fileURLToPath(new URL("../node/tools.js", import.meta.url));

function tempDir() {
  return mkdtempSync(join(tmpdir(), "snn-tools-"));
}

test("initNetwork refuses to overwrite an existing Genesis file", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "genesis.json");
    writeFileSync(path, '{"existing":true}');
    await assert.rejects(initNetwork(dir, "replacement-chain", [], { count: 1 }), /Refusing to overwrite existing network file/);
    assert.equal(readFileSync(path, "utf8"), '{"existing":true}');
    assert.equal(readFileSync(join(dir, "genesis.json"), "utf8"), '{"existing":true}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initNetwork refuses a pre-existing validator key and does not follow its symlink", async () => {
  const dir = tempDir();
  const outside = join(dir, "..", `snn-tools-outside-${process.pid}`);
  try {
    writeFileSync(outside, "do not modify");
    symlinkSync(outside, join(dir, "validator-1.json"));
    await assert.rejects(initNetwork(dir, "replacement-chain", [], { count: 1 }), /Refusing to overwrite existing network file/);
    assert.equal(readFileSync(outside, "utf8"), "do not modify");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { force: true });
  }
});


test("node CLI refuses plaintext validator signing keys before starting", async () => {
  const dir = tempDir();
  try {
    const account = await createAccount();
    await initNetwork(dir, "snn-plaintext-cli-test", [account.address], { count: 1 });
    const result = spawnSync(process.execPath, [
      CLI,
      "--port", "18000",
      "--data", join(dir, "node-data"),
      "--genesis", join(dir, "genesis.json"),
      "--validator-key", join(dir, "validator-1.json"),
    ], { encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /plaintext validator key files are not accepted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("node CLI refuses a symlinked validator key file", async () => {
  const dir = tempDir();
  try {
    const account = await createAccount();
    await initNetwork(dir, "snn-symlink-cli-test", [account.address], {
      count: 1,
      passphrase: "test-passphrase-for-cli",
    });
    const keyLink = join(dir, "validator-link.json");
    symlinkSync(join(dir, "validator-1.json"), keyLink);
    const result = spawnSync(process.execPath, [
      CLI,
      "--port", "18000",
      "--data", join(dir, "node-data"),
      "--genesis", join(dir, "genesis.json"),
      "--validator-key", keyLink,
    ], {
      encoding: "utf8",
      timeout: 10_000,
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: "test-passphrase-for-cli" },
    });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /validator key file must be a regular file, not a symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("initNetwork writes explicitly configured block limits without inventing defaults", async () => {
  const dir = tempDir();
  try {
    const account = await createAccount();
    const { genesis } = await initNetwork(dir, "snn-explicit-limits-test", [account.address], {
      count: 1,
      blockLimits: { maxTxs: 250, maxBytes: 1_500_000 },
    });
    assert.deepEqual(genesis.blockLimits, { maxTxs: 250, maxBytes: 1_500_000 });
    const generated = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
    assert.deepEqual(generated.blockLimits, { maxTxs: 250, maxBytes: 1_500_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initNetwork rejects malformed block limits before generating validator keys", async () => {
  const dir = tempDir();
  try {
    const account = await createAccount();
    await assert.rejects(
      initNetwork(dir, "snn-invalid-limits-test", [account.address], {
        count: 1,
        blockLimits: { maxTxs: 0, maxBytes: 1_000_000 },
      }),
      { code: "BAD_LIMITS" },
    );
    assert.equal(existsSync(join(dir, "genesis.json")), false);
    assert.equal(existsSync(join(dir, "validator-1.json")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tools CLI accepts both explicit block-limit environment variables and rejects a partial pair", async () => {
  const dir = tempDir();
  try {
    const account = await createAccount();
    const env = {
      ...process.env,
      SNN_VALIDATOR_PASSPHRASE: "test-passphrase-for-genesis-limits",
      SNN_BLOCK_MAX_TXS: "300",
      SNN_BLOCK_MAX_BYTES: "2000000",
    };
    const result = spawnSync(process.execPath, [
      TOOLS_CLI, "init", dir, "snn-cli-explicit-limits-test", account.address,
    ], { encoding: "utf8", timeout: 20_000, env });
    assert.equal(result.status, 0, result.stderr);
    const genesis = JSON.parse(readFileSync(join(dir, "genesis.json"), "utf8"));
    assert.deepEqual(genesis.blockLimits, { maxTxs: 300, maxBytes: 2_000_000 });

    const secondDir = join(dir, "partial");
    const partialEnv = { ...env };
    delete partialEnv.SNN_BLOCK_MAX_BYTES;
    const partial = spawnSync(process.execPath, [
      TOOLS_CLI, "init", secondDir, "snn-cli-partial-limits-test", account.address,
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: partialEnv,
    });
    assert.equal(partial.status, 2, partial.stderr);
    assert.match(partial.stderr, /set both SNN_BLOCK_MAX_TXS and SNN_BLOCK_MAX_BYTES/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("validator-identity command creates one encrypted operator-local key without enrolling it", async () => {
  const dir = tempDir();
  const file = join(dir, "validator-identity.json");
  const passphrase = "independent-validator-test-passphrase";
  try {
    chmodSync(dir, 0o750);
    const unsafeDir = spawnSync(process.execPath, [
      TOOLS_CLI, "validator-identity", file, "snn-validator-operator-a",
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: passphrase },
    });
    assert.equal(unsafeDir.status, 2);
    assert.match(unsafeDir.stderr, /VALIDATOR_KEY_DIR_UNSAFE/);
    chmodSync(dir, 0o700);

    const result = spawnSync(process.execPath, [
      TOOLS_CLI, "validator-identity", file, "snn-validator-operator-a",
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: passphrase },
    });
    assert.equal(result.status, 0, result.stderr);
    const metadata = JSON.parse(result.stdout);
    const sealed = JSON.parse(readFileSync(file, "utf8"));
    const opened = decryptKeyfile(sealed, passphrase);
    assert.equal(metadata.publicKey, opened.publicKey);
    assert.match(metadata.publicKey, /^[0-9a-f]{64}$/);
    assert.match(metadata.tlsFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(metadata.enrollment, "not-enrolled");
    assert.equal(metadata.proofOfPossession, "not-generated");
    assert.equal(sealed.format, "snn-validator-key");
    assert.equal(Object.hasOwn(sealed, "privateKeyDer"), false);
    assert.equal(Object.hasOwn(sealed, "tlsKey"), false);
    assert.equal(statSync(file).mode & 0o077, 0);

    const before = readFileSync(file, "utf8");
    const retry = spawnSync(process.execPath, [
      TOOLS_CLI, "validator-identity", file, "snn-validator-operator-a",
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: passphrase },
    });
    assert.equal(retry.status, 2);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
