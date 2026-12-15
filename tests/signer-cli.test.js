import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../node/signer-cli.js", import.meta.url));

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 5000, env });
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
  "--signer-instance-id", "signer-01",
  "--anti-rollback-witness-endpoint", "https://witness.example",
  "--anti-rollback-witness-fingerprint", "e".repeat(64),
  "--anti-rollback-witness-identity", "./witness-client-identity.json",
];

const without = (list, option) => {
  const index = list.indexOf(option);
  return [...list.slice(0, index), ...list.slice(index + 2)];
};

test("signer CLI requires the anti-rollback witness configuration before it can open a signer", () => {
  for (const option of [
    "--signer-instance-id", "--anti-rollback-witness-endpoint",
    "--anti-rollback-witness-fingerprint", "--anti-rollback-witness-identity",
  ]) {
    const result = runCli([...without(required, option), "--client-fingerprint", "a".repeat(64)]);
    assert.equal(result.status, 2, option);
    assert.match(result.stderr, new RegExp(`${option} is required`));
  }
});

test("signer CLI rejects a malformed witness fingerprint or signer instance id", () => {
  const badFingerprint = runCli([
    ...without(required, "--anti-rollback-witness-fingerprint"),
    "--anti-rollback-witness-fingerprint", "NOT-HEX",
    "--client-fingerprint", "a".repeat(64),
  ]);
  assert.equal(badFingerprint.status, 2);
  assert.match(badFingerprint.stderr, /--anti-rollback-witness-fingerprint must be a lowercase SHA-256/);

  const badInstance = runCli([
    ...without(required, "--signer-instance-id"),
    "--signer-instance-id", "bad id with spaces",
    "--client-fingerprint", "a".repeat(64),
  ]);
  assert.equal(badInstance.status, 2);
  assert.match(badInstance.stderr, /--signer-instance-id must be/);
});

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


test("signer CLI blocks legacy Witness v1 signing unless explicitly opted in", () => {
  const blocked = runCli([...required, "--client-fingerprint", "a".repeat(64)]);
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /SIGNER_WITNESS_V2_RUNTIME_REQUIRED/);

  const explicitLegacyOptIn = runCli([
    ...required, "--client-fingerprint", "a".repeat(64), "--allow-legacy-witness-v1",
  ], { ...process.env, NODE_ENV: "test" });
  assert.equal(explicitLegacyOptIn.status, 2);
  assert.doesNotMatch(explicitLegacyOptIn.stderr, /SIGNER_WITNESS_V2_RUNTIME_REQUIRED/);
  assert.match(explicitLegacyOptIn.stderr, /Genesis file|ENOENT|no such file/i);

  const productionOverride = runCli([
    ...required, "--client-fingerprint", "a".repeat(64), "--allow-legacy-witness-v1",
  ], { ...process.env, NODE_ENV: "production" });
  assert.equal(productionOverride.status, 2);
  assert.match(productionOverride.stderr, /LEGACY_WITNESS_V1_FORBIDDEN_IN_PRODUCTION/);

  const developmentOverride = runCli([
    ...required, "--client-fingerprint", "a".repeat(64), "--allow-legacy-witness-v1",
  ], { ...process.env, NODE_ENV: "development" });
  assert.equal(developmentOverride.status, 2);
  assert.match(developmentOverride.stderr, /LEGACY_WITNESS_V1_TEST_ONLY/);
});
