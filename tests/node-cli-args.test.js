import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../node/cli.js", import.meta.url));

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 5000 });
}

test("node CLI rejects unknown options instead of silently ignoring them", () => {
  const result = runCli(["--mdoe", "relay"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option: --mdoe/);
});

test("node CLI rejects port zero because the advertised peer URL must be reachable", () => {
  const result = runCli(["--port", "0", "--data", "./unused", "--genesis", "./missing-genesis.json"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--port must be an integer between 1 and 65535/);
});

test("node CLI requires the complete remote signer configuration", () => {
  const result = runCli([
    "--mode", "validator", "--port", "8001", "--data", "./unused",
    "--genesis", "./missing-genesis.json", "--signer-endpoint", "https://localhost",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /remote signer mode requires/);
});

test("node CLI forbids local-key fallback when remote signer mode is selected", () => {
  const result = runCli([
    "--mode", "validator", "--port", "8001", "--data", "./unused",
    "--genesis", "./missing-genesis.json", "--validator-key", "./local-key.json",
    "--signer-endpoint", "https://localhost", "--signer-ca", "./ca.pem",
    "--signer-fingerprint", "a".repeat(64), "--signer-identity", "./signer-identity.json",
    "--validator-public-key", "b".repeat(64),
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /mutually exclusive; local fallback is not permitted/);
});

test("relay mode rejects remote validator signer configuration", () => {
  const result = runCli([
    "--mode", "relay", "--port", "8001", "--data", "./unused",
    "--genesis", "./missing-genesis.json", "--signer-endpoint", "https://localhost",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /relay mode cannot be configured/);
});
