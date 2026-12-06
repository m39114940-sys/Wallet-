// Network initialization must never overwrite an existing Genesis or validator key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork } from "../node/tools.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAccount } from "../js/signing.js";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));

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
