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
  "--startup-reconciliation-module", "./startup-reconciliation.mjs",
  "--witness-trust-anchor", "./witness-trust-anchor.json",
];

test("signer CLI requires a startup reconciliation module before it can open a signer", () => {
  const withoutGate = required.filter((value, index, all) =>
    value !== "--startup-reconciliation-module" && value !== "./startup-reconciliation.mjs"
  );
  const result = runCli([...withoutGate, "--client-fingerprint", "a".repeat(64)]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--startup-reconciliation-module is required/);
});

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

test("signer CLI accepts exactly one external provider mode with a Genesis validator public key", () => {
  const providerArgs = required.filter((value, index, all) =>
    value !== "--validator-key" && value !== "./validator.json"
  );
  const missingKey = runCli([
    ...providerArgs,
    "--provider-module", "./trusted-provider.mjs",
    "--validator-public-key", "a".repeat(64),
  ]);
  assert.equal(missingKey.status, 2);
  assert.match(missingKey.stderr, /unique lowercase --client-fingerprint values are required/,
    "provider mode must pass argument validation without a software keyfile");

  const mixed = runCli([
    ...required,
    "--provider-module", "./trusted-provider.mjs",
    "--validator-public-key", "a".repeat(64),
  ]);
  assert.equal(mixed.status, 2);
  assert.match(mixed.stderr, /exactly one of --validator-key or --provider-module is required/);

  const missingPublicKey = runCli([
    ...providerArgs,
    "--provider-module", "./trusted-provider.mjs",
  ]);
  assert.equal(missingPublicKey.status, 2);
  assert.match(missingPublicKey.stderr, /requires a valid --validator-public-key/);
});

test("signer CLI rejects a duplicated first-enrollment flag before opening key material", () => {
  const result = runCli([
    ...required, "--client-fingerprint", "a".repeat(64),
    "--initialize-signer-journal", "--initialize-signer-journal",
  ]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /duplicate option: --initialize-signer-journal/);
});
