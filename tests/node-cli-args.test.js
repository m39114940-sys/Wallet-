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

test("node CLI validates the wallet API listener options", () => {
  let result = runCli(["--port", "8000", "--wallet-api-port", "8000", "--data", "./unused", "--genesis", "./missing-genesis.json"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--wallet-api-port must be an integer between 1 and 65535 and differ from --port/);
  result = runCli(["--port", "8000", "--wallet-api-host", "127.0.0.1", "--data", "./unused", "--genesis", "./missing-genesis.json"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--wallet-api-host requires --wallet-api-port/);
});

test("node CLI refuses non-loopback plaintext wallet API binds", () => {
  for (const host of ["0.0.0.0", "::", "192.168.1.20", "8.8.8.8", "::ffff:127.0.0.1"]) {
    const result = runCli(["--port", "8000", "--wallet-api-port", "8545", "--wallet-api-host", host,
      "--data", "./unused", "--genesis", "./missing-genesis.json"]);
    assert.equal(result.status, 2, host);
    assert.match(result.stderr, /--wallet-api-host must be localhost, 127\\.0\\.0\\.0\\/8, or ::1/, host);
  }
});

test("node CLI accepts explicit loopback wallet API binds", () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) {
    const result = runCli(["--port", "8000", "--wallet-api-port", "8545", "--wallet-api-host", host,
      "--data", "./unused", "--genesis", "./missing-genesis.json"]);
    assert.equal(result.status, 2, host);
    assert.match(result.stderr, /cannot read Genesis file/, host);
    assert.doesNotMatch(result.stderr, /--wallet-api-host must be/, host);
  }
});
