// B131: crash-consistent durable store recovery.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { recordGeneration } from "../node/store-generations.js";
import {
  createStoreRecovery,
  StoreRecoveryError,
} from "../node/store-recovery.js";

const SCHEMA = "snn-test-store-v1";
const ROOT = process.cwd();
const CLI = resolve(ROOT, "scripts/store-recovery.mjs");

function payload(value) {
  return JSON.stringify({ schema: SCHEMA, version: 1, value });
}

const definition = (overrides = {}) => ({
  schema: SCHEMA,
  version: 1,
  validator: (document) => document.schema === SCHEMA && document.version === 1 && typeof document.value === "string",
  ...overrides,
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b131-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("corrupt store file is quarantined and recovered from the newest valid generation", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "store.json");
  const genOptions = { schema: SCHEMA, version: 1, now: () => 1_000 };
  writeFileSync(path, payload("one"));
  recordGeneration(path, payload("one"), { ...genOptions, now: () => 1_000 });
  writeFileSync(path, payload("two"));
  recordGeneration(path, payload("two"), { ...genOptions, now: () => 2_000 });
  writeFileSync(path, "{ broken json");
  assert.equal(existsSync(`${path}.bak`), true);

  const recovery = createStoreRecovery({
    dataDir: dir,
    stores: { "test-store": definition({ file: "store.json" }) },
    now: () => 1_767_225_600_000,
  });
  const report = recovery.recover();
  assert.equal(report.ok, true);
  assert.equal(report.summary.recovered, 1);
  const entry = report.stores[0];
  assert.equal(entry.store, "test-store");
  assert.equal(entry.status, "recovered");
  assert.equal(entry.action, "restore");
  assert.equal(entry.errorCode, null);
  assert.equal(entry.restoredFrom, `${path}.bak`);
  assert.ok(entry.quarantinePath.includes(".corrupt-"));
  // The quarantine name must stay valid on Windows (no ':' or '.' in the stamp).
  assert.equal(/[:.]/.test(entry.quarantinePath.split(".corrupt-")[1]), false);
  assert.equal(readFileSync(entry.quarantinePath, "utf8"), "{ broken json");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).value, "two");
  assert.equal(readFileSync(`${path}.bak.1`, "utf8").includes(SCHEMA), true);
});

test("truncated generation is detected by the sha256 header and recovery uses the next valid generation", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "store.json");
  const genOptions = { schema: SCHEMA, version: 1 };
  writeFileSync(path, payload("one"));
  recordGeneration(path, payload("one"), { ...genOptions, now: () => 1 });
  writeFileSync(path, payload("two"));
  recordGeneration(path, payload("two"), { ...genOptions, now: () => 2 });
  writeFileSync(path, payload("three"));
  recordGeneration(path, payload("three"), { ...genOptions, now: () => 3 });
  writeFileSync(path, "{");
  // Truncate the newest generation inside its payload: the header hash no
  // longer matches, so recovery must skip it before any JSON parse.
  truncateSync(`${path}.bak`, 32);

  const recovery = createStoreRecovery({
    dataDir: dir,
    stores: [{ name: "test-store", file: "store.json", ...definition() }],
    now: () => 1_767_225_600_000,
  });
  const report = recovery.recover();
  assert.equal(report.ok, true);
  const entry = report.stores[0];
  assert.equal(entry.status, "recovered");
  assert.equal(entry.restoredFrom, `${path}.bak.1`);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).value, "two");
});

test("required store with no valid generation fails closed and stays quarantined", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "store.json");
  writeFileSync(path, "{ corrupt");
  const recovery = createStoreRecovery({
    dataDir: dir,
    stores: { "test-store": definition({ file: "store.json", required: true }) },
    now: () => 1_767_225_600_000,
  });
  const report = recovery.recover();
  assert.equal(report.ok, false);
  assert.equal(report.summary.requiredFailed, 1);
  const entry = report.stores[0];
  assert.equal(entry.status, "unrecoverable");
  assert.equal(entry.action, "quarantine");
  assert.equal(entry.errorCode, "STORE_RECOVERY_NO_VALID_GENERATION");
  assert.equal(existsSync(path), false);
  assert.ok(existsSync(entry.quarantinePath));
  assert.equal(readFileSync(entry.quarantinePath, "utf8"), "{ corrupt");

  writeFileSync(path, "{ corrupt again");
  assert.throws(
    () => recovery.recoverOrThrow(),
    (error) => error instanceof StoreRecoveryError && error.code === "STORE_RECOVERY_NO_VALID_GENERATION" && error.report.ok === false,
  );
});

test("CLI exits 0 for healthy or recovered stores, 1 for required unrecoverable, 2 for bad arguments", (t) => {
  const healthyDir = tempDir(t);
  const healthy = spawnSync(process.execPath, [CLI, "--data-dir", healthyDir], { encoding: "utf8" });
  assert.equal(healthy.status, 0, healthy.stderr);

  const recoveredDir = tempDir(t);
  const chainPath = join(recoveredDir, "chain.json");
  const validChain = JSON.stringify({ blocks: [{ hash: "genesis-hash" }] });
  recordGeneration(chainPath, validChain, { schema: "snn-chain-json-v1", version: 1, now: () => 1 });
  writeFileSync(chainPath, "{ truncated");
  const recovered = spawnSync(
    process.execPath,
    [CLI, "--data-dir", recoveredDir, "--json", "--now", "1767225600000"],
    { encoding: "utf8" },
  );
  assert.equal(recovered.status, 0, recovered.stderr);
  const recoveredReport = JSON.parse(recovered.stdout);
  assert.equal(recoveredReport.ok, true);
  assert.equal(recoveredReport.stores.find((entry) => entry.store === "chain").status, "recovered");
  assert.equal(JSON.parse(readFileSync(chainPath, "utf8")).blocks[0].hash, "genesis-hash");

  const badDir = tempDir(t);
  writeFileSync(join(badDir, "chain.json"), "{ corrupt");
  const failed = spawnSync(
    process.execPath,
    [CLI, "--data-dir", badDir, "--json", "--now", "1767225600000"],
    { encoding: "utf8" },
  );
  assert.equal(failed.status, 1, failed.stderr);
  const failedReport = JSON.parse(failed.stdout);
  assert.equal(failedReport.ok, false);
  assert.equal(failedReport.stores.find((entry) => entry.store === "chain").errorCode, "STORE_RECOVERY_NO_VALID_GENERATION");
  assert.equal(existsSync(join(badDir, "chain.json")), false);

  const missingArg = spawnSync(process.execPath, [CLI], { encoding: "utf8" });
  assert.equal(missingArg.status, 2);
  const unknownOption = spawnSync(process.execPath, [CLI, "--data-dir", healthyDir, "--bogus"], { encoding: "utf8" });
  assert.equal(unknownOption.status, 2);
});
