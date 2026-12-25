// Network initialization must never overwrite an existing Genesis or validator key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initNetwork, createValidatorNodeIdentityFile } from "../node/tools.js";
import { assembleGenesisFromPublicRoster } from "../node/genesis-roster.js";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createAccount } from "../js/signing.js";
import { decryptKeyfile, openValidatorKey } from "../node/keyfile.js";
import { loadNodeIdentity } from "../node/identity.js";
import { fingerprintOfPem } from "../node/tls.js";
import { parseJsonWithoutDuplicateKeys } from "../node/strict-json.js";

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

test("initNetwork refuses a pre-existing validator key and does not follow its symlink", { skip: process.platform === "win32" }, async () => {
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

test("node CLI refuses a symlinked validator key file", { skip: process.platform === "win32" }, async () => {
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

test("tools CLI accepts both explicit block-limit environment variables and rejects a partial pair", { skip: process.platform === "win32" }, async () => {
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


test("public validator roster assembles a deterministic candidate Genesis without private material", () => {
  const template = {
    chainId: "snn-roster-preview-test",
    timestamp: 1_800_000_000,
    allocations: [],
    maxShareBps: 5000,
  };
  const roster = [
    { publicKey: "b".repeat(64), stake: "1000000", tlsFingerprint: "2".repeat(64) },
    { publicKey: "a".repeat(64), stake: "2000000", tlsFingerprint: "1".repeat(64) },
  ];
  const first = assembleGenesisFromPublicRoster(template, roster);
  const second = assembleGenesisFromPublicRoster(template, [...roster].reverse());
  assert.deepEqual(first.config.validators.map((v) => v.publicKey), ["a".repeat(64), "b".repeat(64)]);
  assert.equal(first.genesisHash, second.genesisHash);
  assert.equal(first.enrollmentVerification, "not-performed");
  assert.equal(first.launchAuthorization, "not-granted");
  assert.equal(Object.hasOwn(first.config.validators[0], "privateKey"), false);
});

test("public validator roster rejects duplicate TLS identities and private-key fields", () => {
  const template = {
    chainId: "snn-roster-invalid-test",
    timestamp: 1_800_000_000,
    allocations: [],
    maxShareBps: 1000,
  };
  const one = { publicKey: "a".repeat(64), stake: "1000000", tlsFingerprint: "1".repeat(64) };
  const duplicateTls = { publicKey: "b".repeat(64), stake: "1000000", tlsFingerprint: "1".repeat(64) };
  assert.throws(
    () => assembleGenesisFromPublicRoster(template, [one, duplicateTls]),
    /VALIDATOR_ROSTER_DUPLICATE_TLS_FINGERPRINT/,
  );
  assert.throws(
    () => assembleGenesisFromPublicRoster(template, [{ ...one, privateKey: "never-accept-this" }]),
    /VALIDATOR_ROSTER_ENTRY_SCHEMA_INVALID/,
  );
  assert.throws(
    () => assembleGenesisFromPublicRoster({ ...template, validators: [one] }, [one]),
    /GENESIS_TEMPLATE_FIELD_NOT_ALLOWED:validators/,
  );
});

test("assemble-genesis CLI writes a candidate once and refuses to overwrite it", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  const templatePath = join(dir, "template.json");
  const rosterPath = join(dir, "roster.json");
  const outputPath = join(dir, "candidate-genesis.json");
  try {
    writeFileSync(templatePath, JSON.stringify({
      chainId: "snn-roster-cli-test",
      timestamp: 1_800_000_000,
      allocations: [],
      maxShareBps: 5000,
    }));
    writeFileSync(rosterPath, JSON.stringify([
      { publicKey: "c".repeat(64), stake: "1000000", tlsFingerprint: "3".repeat(64) },
      { publicKey: "d".repeat(64), stake: "1000000", tlsFingerprint: "4".repeat(64) },
    ]));
    const args = [TOOLS_CLI, "assemble-genesis", templatePath, rosterPath, outputPath];
    const first = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 20_000 });
    assert.equal(first.status, 0, first.stderr);
    const summary = JSON.parse(first.stdout);
    assert.equal(summary.validatorCount, 2);
    assert.equal(summary.enrollmentVerification, "not-performed");
    assert.equal(summary.launchAuthorization, "not-granted");
    const genesisBefore = readFileSync(outputPath, "utf8");
    const retry = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 20_000 });
    assert.equal(retry.status, 2);
    assert.equal(readFileSync(outputPath, "utf8"), genesisBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("public roster Genesis rejects duplicate or malformed initial allocations", () => {
  const template = {
    chainId: "snn-roster-allocation-validation",
    timestamp: 1_800_000_000,
    allocations: ["snn1" + "a".repeat(40), "snn1" + "a".repeat(40)],
    maxShareBps: 1000,
  };
  const roster = [
    { publicKey: "e".repeat(64), stake: "1000000", tlsFingerprint: "5".repeat(64) },
  ];
  assert.throws(
    () => assembleGenesisFromPublicRoster(template, roster),
    /GENESIS_TEMPLATE_BASE_FIELDS_INVALID/,
  );
  assert.throws(
    () => assembleGenesisFromPublicRoster({ ...template, allocations: [], timestamp: -1 }, roster),
    /GENESIS_TEMPLATE_BASE_FIELDS_INVALID/,
  );
});


test("public validator roster requires enough identities for the configured weight cap", () => {
  const template = {
    chainId: "snn-roster-weight-cap-test",
    timestamp: 1_800_000_000,
    allocations: [],
    maxShareBps: 1000,
  };
  const roster = [
    { publicKey: "f".repeat(64), stake: "1000000", tlsFingerprint: "6".repeat(64) },
    { publicKey: "0".repeat(64), stake: "1000000", tlsFingerprint: "7".repeat(64) },
  ];
  assert.throws(
    () => assembleGenesisFromPublicRoster(template, roster),
    /VALIDATOR_ROSTER_TOO_SMALL_FOR_WEIGHT_CAP:minimum=10/,
  );
});


test("validator-node-identity exports only a separate node key plus Genesis peer TLS identity", async () => {
  const dir = tempDir();
  const validatorPassphrase = "validator-node-export-test-passphrase";
  const identityPassphrase = "node-identity-export-test-passphrase";
  try {
    const account = await createAccount();
    const { genesis } = await initNetwork(dir, "snn-validator-node-identity-test", [account.address], {
      count: 1,
      maxShareBps: 10_000,
      passphrase: validatorPassphrase,
    });
    const validatorKeyPath = join(dir, "validator-1.json");
    const outputPath = join(dir, "validator-node-identity.json");
    const metadata = await createValidatorNodeIdentityFile(
      validatorKeyPath, outputPath, validatorPassphrase, identityPassphrase,
    );
    const validator = openValidatorKey(
      JSON.parse(readFileSync(validatorKeyPath, "utf8")), validatorPassphrase,
    );
    const nodeIdentity = loadNodeIdentity(outputPath, identityPassphrase);
    assert.equal(metadata.tlsFingerprint, genesis.validators[0].tlsFingerprint);
    assert.equal(nodeIdentity.tls.fingerprint, genesis.validators[0].tlsFingerprint);
    assert.notEqual(nodeIdentity.publicKey, validator.publicKey);
    assert.notEqual(nodeIdentity.privateKeyDer, validator.privateKeyDer);
    assert.equal(metadata.consensusPrivateKeyPersisted, false);
    if (process.platform !== "win32") assert.equal(statSync(outputPath).mode & 0o077, 0); // Windows has no POSIX mode bits
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validator-identity command creates one encrypted operator-local key without enrolling it", { skip: process.platform === "win32" }, async () => {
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
    assert.equal(typeof metadata.tlsCertificate, "string");
    assert.match(metadata.tlsCertificate, /-----BEGIN CERTIFICATE-----/);
    assert.equal(fingerprintOfPem(metadata.tlsCertificate), metadata.tlsFingerprint);
    assert.equal(sealed.tls.cert, metadata.tlsCertificate);
    assert.equal(metadata.enrollment, "not-enrolled");
    assert.equal(metadata.proofOfPossession, "not-generated");
    assert.equal(sealed.format, "snn-validator-key");
    assert.equal(Object.hasOwn(sealed, "privateKeyDer"), false);
    assert.equal(Object.hasOwn(sealed, "tlsKey"), false);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o077, 0); // Windows has no POSIX mode bits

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


test("validator identity export rejects a symlinked ancestor directory", { skip: process.platform === "win32" }, () => {
  const root = tempDir();
  const realParent = join(root, "real-parent");
  const realDir = join(realParent, "private");
  const alias = join(root, "alias");
  try {
    mkdirSync(realDir, { recursive: true, mode: 0o700 });
    chmodSync(realParent, 0o700);
    chmodSync(realDir, 0o700);
    symlinkSync(realParent, alias, "dir");
    const output = join(alias, "private", "validator.json");
    const result = spawnSync(process.execPath, [
      TOOLS_CLI, "validator-identity", output, "snn-validator-symlink-test",
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: "symlink-parent-test-passphrase" },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /VALIDATOR_KEY_DIR_UNSAFE/);
    assert.equal(existsSync(join(realDir, "validator.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("validator identity export rejects a writable non-sticky ancestor directory", { skip: process.platform === "win32" }, () => {
  const root = tempDir();
  const shared = join(root, "shared");
  const privateDir = join(shared, "private");
  try {
    mkdirSync(privateDir, { recursive: true, mode: 0o700 });
    chmodSync(shared, 0o777);
    chmodSync(privateDir, 0o700);
    const output = join(privateDir, "validator.json");
    const result = spawnSync(process.execPath, [
      TOOLS_CLI, "validator-identity", output, "snn-validator-writable-ancestor",
    ], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SNN_VALIDATOR_PASSPHRASE: "writable-ancestor-test-passphrase" },
    });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /VALIDATOR_KEY_DIR_UNSAFE/);
    assert.equal(existsSync(output), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("strict JSON parser rejects duplicate keys at every depth, including escaped-equivalent names", () => {
  assert.deepEqual(parseJsonWithoutDuplicateKeys('{\n  "outer": [{"safe": true}],\n  "text": "escaped quote: \\" ok"\n}'), {
    outer: [{ safe: true }],
    text: 'escaped quote: " ok',
  });
  assert.throws(() => parseJsonWithoutDuplicateKeys('{"chainId":"first","chainId":"second"}'), {
    code: "JSON_DUPLICATE_OBJECT_KEY",
  });
  assert.throws(() => parseJsonWithoutDuplicateKeys('{"outer":{"stake":"1","stake":"2"}}'), {
    code: "JSON_DUPLICATE_OBJECT_KEY",
  });
  assert.throws(() => parseJsonWithoutDuplicateKeys('{"chainId":"first","chain\\u0049d":"second"}'), {
    code: "JSON_DUPLICATE_OBJECT_KEY",
  });
  const deeplyNested = "[".repeat(258) + "0" + "]".repeat(258);
  assert.throws(() => parseJsonWithoutDuplicateKeys(deeplyNested), {
    code: "JSON_NESTING_TOO_DEEP",
  });
});

test("assemble-genesis CLI rejects duplicate keys in template and roster JSON", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  const templatePath = join(dir, "template.json");
  const rosterPath = join(dir, "roster.json");
  const outputPath = join(dir, "candidate-genesis.json");
  const invoke = () => spawnSync(process.execPath, [
    TOOLS_CLI, "assemble-genesis", templatePath, rosterPath, outputPath,
  ], { encoding: "utf8", timeout: 20_000 });
  try {
    writeFileSync(templatePath, '{"chainId":"first","chainId":"second","timestamp":1800000000,"allocations":[],"maxShareBps":5000}');
    writeFileSync(rosterPath, JSON.stringify([
      { publicKey: "a".repeat(64), stake: "1000000", tlsFingerprint: "1".repeat(64) },
      { publicKey: "b".repeat(64), stake: "1000000", tlsFingerprint: "2".repeat(64) },
    ]));
    const badTemplate = invoke();
    assert.equal(badTemplate.status, 2);
    assert.match(badTemplate.stderr, /JSON_DUPLICATE_OBJECT_KEY/);
    assert.equal(existsSync(outputPath), false);

    writeFileSync(templatePath, JSON.stringify({
      chainId: "snn-strict-json-cli",
      timestamp: 1_800_000_000,
      allocations: [],
      maxShareBps: 5000,
    }));
    writeFileSync(rosterPath, '[{"publicKey":"' + "a".repeat(64) + '","stake":"1000000","tlsFingerprint":"' + "1".repeat(64) + '","stake":"2000000"},{"publicKey":"' + "b".repeat(64) + '","stake":"1000000","tlsFingerprint":"' + "2".repeat(64) + '"}]');
    const badRoster = invoke();
    assert.equal(badRoster.status, 2);
    assert.match(badRoster.stderr, /JSON_DUPLICATE_OBJECT_KEY/);
    assert.equal(existsSync(outputPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
