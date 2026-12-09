import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../node/signer-cli.js", import.meta.url));

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 5000 });
}

const required = [
  "--port", "9443",
  "--data", "./signer-data",
  "--genesis", "./genesis.json",
  "--validator-key", "./validator.json",
  "--identity", "./signer-server-identity.json",
  "--client-ca", "./client-ca.pem",
];

test("signer CLI requires at least one explicitly authorized client certificate fingerprint", () => {
  const result = runCli(required);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unique lowercase --client-fingerprint values are required/);
});

test("signer CLI rejects malformed and duplicate client certificate fingerprints", () => {
  const malformed = runCli([...required, "--client-fingerprint", "not-a-fingerprint"]);
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /unique lowercase --client-fingerprint values are required/);

  const fingerprint = "a".repeat(64);
  const duplicate = runCli([
    ...required,
    "--client-fingerprint", fingerprint,
    "--client-fingerprint", fingerprint,
  ]);
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /unique lowercase --client-fingerprint values are required/);
});

test("signer CLI rejects unknown options before opening key material", () => {
  const result = runCli([...required, "--client-fingerprint", "a".repeat(64), "--disable-tls"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option: --disable-tls/);
});
