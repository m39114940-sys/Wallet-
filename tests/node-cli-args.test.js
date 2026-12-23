import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("node CLI validates the wallet API listener options", () => {
  let result = runCli(["--port", "8000", "--wallet-api-port", "8000", "--data", "./unused", "--genesis", "./missing-genesis.json", "--validator-key", "./missing-key.json"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--wallet-api-port must be an integer between 1 and 65535 and differ from --port/);
  result = runCli(["--port", "8000", "--wallet-api-host", "127.0.0.1", "--data", "./unused", "--genesis", "./missing-genesis.json", "--validator-key", "./missing-key.json"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--wallet-api-host requires --wallet-api-port/);
});

test("node CLI refuses non-loopback plaintext wallet API binds", () => {
  for (const host of ["0.0.0.0", "::", "192.168.1.20", "8.8.8.8", "::ffff:127.0.0.1"]) {
    const result = runCli(["--port", "8000", "--wallet-api-port", "8545", "--wallet-api-host", host,
      "--data", "./unused", "--genesis", "./missing-genesis.json", "--validator-key", "./missing-key.json"]);
    assert.equal(result.status, 2, host);
    assert.ok(result.stderr.includes("--wallet-api-host must be localhost, 127.0.0.0/8, or ::1"), host);
  }
});

test("node CLI accepts explicit loopback wallet API binds", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) {
    const result = runCli(["--port", "8000", "--wallet-api-port", "8545", "--wallet-api-host", host,
      "--data", "./unused", "--genesis", "./missing-genesis.json", "--validator-key", "./missing-key.json"]);
    assert.equal(result.status, 2, host);
    assert.match(result.stderr, /cannot read Genesis file/, host);
    assert.doesNotMatch(result.stderr, /--wallet-api-host must be/, host);
  }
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

test("rollback guard is opt-in and requires its checkpoint and policy files", () => {
  let result = runCli([
    "--mode", "relay", "--port", "8001", "--data", "./unused",
    "--genesis", "./missing-genesis.json", "--rollback-guard",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--rollback-guard requires --rollback-guard-checkpoint and --rollback-guard-policy/);
  result = runCli([
    "--mode", "relay", "--port", "8001", "--data", "./unused",
    "--genesis", "./missing-genesis.json", "--rollback-guard-checkpoint", "./checkpoint.json",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /rollback guard options require --rollback-guard/);
});

test("node CLI rejects an invalid P2P abuse config before reading Genesis", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p2p-abuse-config-"));
  try {
    const config = join(dir, "abuse.json");
    writeFileSync(config, JSON.stringify({ maxMessageBytes: 9_000_000 }));
    const result = runCli([
      "--mode", "relay", "--port", "8001", "--data", "./unused",
      "--genesis", "./missing-genesis.json", "--p2p-abuse-config", config,
    ]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /invalid P2P abuse config/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("relay mode rejects remote validator signer configuration", () => {
  const result = runCli([
    "--mode", "relay", "--port", "8001", "--data", "./unused",
    "--genesis", "./missing-genesis.json", "--signer-endpoint", "https://localhost",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /relay mode cannot be configured/);
});
