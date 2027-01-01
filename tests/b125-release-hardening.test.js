import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { createGenesisConfig } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount } from "./helpers.js";
import {
  KEY_POLICY_MODE_PRODUCTION,
  ProductionKeyPolicyError,
  FailClosedKeyProvider,
  assertProductionKeyProvider,
  createEnforcedKeyProvider,
  enforceKeyProvider,
  normalizeKeyPolicyMode,
} from "../node/production-key-policy.js";
import {
  DEFAULT_BACKUP_KEEP_COUNT,
  BackupError,
  createBackup,
  listBackups,
  pruneBackups,
  restoreBackup,
  verifyBackup,
} from "../node/backup-retention.js";
import { resolveMetricsConfig } from "../node/monitoring-config.js";
import {
  RunbookError,
  preflightLimitedTestnet,
  runLimitedTestnet,
  summarizeRunbookReport,
} from "../node/limited-testnet-runbook.js";

const SEED = "11".repeat(32);

function fakeHsm({ healthy = true, failSign = false } = {}) {
  return {
    type: "pkcs11",
    publicKey: "ab".repeat(32),
    async sign() {
      if (failSign) {
        const err = new Error("CKR_DEVICE_ERROR");
        err.code = "HSM_SIGN_FAILED";
        throw err;
      }
      return new Uint8Array(64);
    },
    health() {
      if (!healthy) return { ok: false, detail: "token removed", code: "HSM_UNAVAILABLE" };
      return { ok: true, detail: "pkcs11 ready" };
    },
  };
}

function tmp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("B125: production key policy refuses software providers before they load", () => {
  assert.throws(
    () => createEnforcedKeyProvider("memory", { seedHex: SEED }, { mode: KEY_POLICY_MODE_PRODUCTION }),
    (err) => err instanceof ProductionKeyPolicyError && err.code === "HSM_REQUIRED",
  );
  assert.throws(
    () => createEnforcedKeyProvider("local-file", { path: "/nonexistent" }, { mode: "production" }),
    { code: "HSM_REQUIRED" },
  );
  assert.throws(() => normalizeKeyPolicyMode("prod-ish"), { code: "KEY_POLICY_MODE_INVALID" });
  assert.equal(normalizeKeyPolicyMode(undefined), "development");

  const dev = createEnforcedKeyProvider("memory", { seedHex: SEED });
  assert.equal(dev.mode, "development");
});

test("B125: production key policy requires a healthy HSM and never falls back", async () => {
  const hsm = fakeHsm();
  const enforced = enforceKeyProvider(hsm, { mode: "production" });
  assert.equal(enforced.type, "pkcs11");
  assert.equal(enforced.stats().mode, "production");
  assert.equal((await enforced.sign(new Uint8Array([1, 2, 3]))).length, 64);

  assert.throws(() => assertProductionKeyProvider(fakeHsm({ healthy: false }), { mode: "production" }), { code: "HSM_UNHEALTHY" });
  assert.throws(
    () => assertProductionKeyProvider(fakeHsm(), { mode: "production", allowSoftwareKeys: true }),
    { code: "HSM_SOFTWARE_FALLBACK_FORBIDDEN" },
  );
  assert.throws(() => assertProductionKeyProvider({ type: "memory", publicKey: SEED, sign: () => {} }, { mode: "production" }), { code: "HSM_REQUIRED" });

  const broken = new FailClosedKeyProvider(fakeHsm({ failSign: true }), { mode: "production" });
  await assert.rejects(() => broken.sign(new Uint8Array([1])), { code: "HSM_SIGN_FAILED" });
  assert.equal(broken.stats().signFailures, 1);
  assert.equal(broken.stats().signAttempts, 1);

  const sick = new FailClosedKeyProvider({ type: "pkcs11", publicKey: SEED, sign: () => {}, health() { throw new Error("bus down"); } });
  assert.equal(sick.health().ok, false);
});

test("B125: backup creates a checksummed manifest, lists, verifies and restores", (t) => {
  const root = tmp(t, "snn-b125-backup-");
  const sourceDir = join(root, "data");
  const backupDir = join(root, "backups");
  const now = 1_800_000_000_000;
  const store = (name, body) => {
    const path = join(sourceDir, name);
    mkdirSync(sourceDir, { recursive: true });
    writeFileSync(path, body);
    return path;
  };
  const chainPath = store("chain.json", JSON.stringify({ height: 10 }));
  const journalPath = store("validator-signer-journal.json", "{\"generation\":1}");

  const created = createBackup({ files: [chainPath, journalPath], backupDir, now, keepCount: DEFAULT_BACKUP_KEEP_COUNT });
  assert.equal(created.ok, true);
  assert.equal(created.files.length, 2);
  assert.ok(created.id.startsWith("backup-"));

  const listed = listBackups(backupDir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, created.id);
  assert.match(listed[0].manifest.files[0].sha256, /^[0-9a-f]{64}$/);

  const verified = verifyBackup(backupDir, created.id);
  assert.equal(verified.ok, true);

  const targetDir = join(root, "restore");
  const restored = restoreBackup({ backupDir, id: created.id, targetDir });
  assert.equal(restored.ok, true);
  assert.equal(readFileSync(join(targetDir, "chain.json"), "utf8"), JSON.stringify({ height: 10 }));
  assert.throws(() => restoreBackup({ backupDir, id: created.id, targetDir }), { code: "BACKUP_RESTORE_CONFLICT" });
  assert.doesNotThrow(() => restoreBackup({ backupDir, id: created.id, targetDir, overwrite: true }));

  // A changed byte after the backup must fail verification and block a restore.
  writeFileSync(join(backupDir, created.id, "chain.json"), "tampered");
  assert.equal(verifyBackup(backupDir, created.id).ok, false);
  assert.throws(() => restoreBackup({ backupDir, id: created.id, targetDir: join(root, "restore2") }), { code: "BACKUP_CORRUPT" });
  assert.throws(() => verifyBackup(backupDir, "backup-missing"), { code: "BACKUP_NOT_FOUND" });
  assert.throws(() => createBackup({ files: [], backupDir }), { code: "BACKUP_INVALID_CONFIG" });
  assert.throws(() => createBackup({ files: [join(root, "nope.json")], backupDir }), { code: "BACKUP_SOURCE_MISSING" });
});

test("B125: retention keeps the newest backups and drops old ones", (t) => {
  const root = tmp(t, "snn-b125-retention-");
  const source = join(root, "state.json");
  writeFileSync(source, "{}");
  const backupDir = join(root, "backups");
  const day = 24 * 60 * 60 * 1000;
  const base = 1_800_000_000_000;
  for (let index = 0; index < 4; index += 1) {
    createBackup({ files: [source], backupDir, now: base + index * day, keepCount: 10, maxAgeMs: 30 * day });
  }
  const pruned = pruneBackups(backupDir, { keepCount: 2, maxAgeMs: 30 * day, now: base + 3 * day });
  assert.equal(listedLength(backupDir), 2);
  assert.equal(pruned.removed.length, 2);
  const last = pruneBackups(backupDir, { keepCount: 1, maxAgeMs: 1, now: base + 3 * day });
  assert.equal(listedLength(backupDir), 1);
  assert.ok(last.kept.length === 1);

  function listedLength(dir) {
    return listBackups(dir).length;
  }
});

test("B125: monitoring config needs a port, a loopback host and a strong token", (t) => {
  assert.equal(resolveMetricsConfig({}), null);
  assert.throws(() => resolveMetricsConfig({ port: 9090 }), { code: "METRICS_CONFIG_INCOMPLETE" });
  assert.throws(() => resolveMetricsConfig({ port: 9090, tokenFile: join(tmp(t, "snn-b125-m0-"), "missing") }), { code: "METRICS_TOKEN_UNREADABLE" });
  const readToken = () => "t".repeat(32);
  assert.deepEqual(
    resolveMetricsConfig({ port: "9090", tokenFile: "/x" }, { readToken }),
    { port: 9090, host: "127.0.0.1", token: "t".repeat(32) },
  );
  assert.throws(() => resolveMetricsConfig({ port: 0, tokenFile: "/x" }, { readToken }), { code: "METRICS_PORT_INVALID" });
  assert.throws(() => resolveMetricsConfig({ port: 8545, tokenFile: "/x", walletApiPort: 8545 }, { readToken }), { code: "METRICS_PORT_INVALID" });
  assert.throws(() => resolveMetricsConfig({ port: 9090, tokenFile: "/x", host: "0.0.0.0" }, { readToken }), { code: "METRICS_HOST_INVALID" });

  const dir = tmp(t, "snn-b125-metrics-");
  const tokenPath = join(dir, "token");
  writeFileSync(tokenPath, "k".repeat(40) + "\n");
  assert.equal(resolveMetricsConfig({ port: 9090, tokenFile: tokenPath }).token, "k".repeat(40));
  writeFileSync(tokenPath, "short");
  assert.throws(() => resolveMetricsConfig({ port: 9090, tokenFile: tokenPath }), { code: "METRICS_TOKEN_INVALID" });
  writeFileSync(tokenPath, "has space in the token value");
  assert.throws(() => resolveMetricsConfig({ port: 9090, tokenFile: tokenPath }), { code: "METRICS_TOKEN_INVALID" });
  assert.throws(() => resolveMetricsConfig({ port: 9090, tokenFile: join(dir, "missing") }), { code: "METRICS_TOKEN_UNREADABLE" });
});

test("B125: limited testnet preflight blocks mainnet ids and unsafe settings", () => {
  const good = preflightLimitedTestnet({ chainId: "snn-testnet-limited", networkName: "limited", validators: 4, roundMs: 500 });
  assert.equal(good.ok, true);
  assert.equal(good.plan.steps.length, 6);

  const mainnet = preflightLimitedTestnet({ chainId: "snn-mainnet", networkName: "x", validators: 4, roundMs: 500 });
  assert.equal(mainnet.ok, false);
  assert.ok(mainnet.errors.some((error) => error.code === "RUNBOOK_MAINNET_FORBIDDEN"));
  assert.equal(mainnet.plan, null);

  const badCount = preflightLimitedTestnet({ chainId: "snn-testnet-limited", networkName: "x", validators: 2, roundMs: 500 });
  assert.ok(badCount.errors.some((error) => error.code === "RUNBOOK_VALIDATORS_INVALID"));

  const economics = preflightLimitedTestnet({ chainId: "snn-testnet-limited", networkName: "x", validators: 4, roundMs: 500, economicsEnabled: true });
  assert.ok(economics.errors.some((error) => error.code === "RUNBOOK_ECONOMICS_FORBIDDEN"));
  const allowed = preflightLimitedTestnet({ chainId: "snn-testnet-limited", networkName: "x", validators: 4, roundMs: 500, economicsEnabled: true, allowEconomics: true });
  assert.equal(allowed.ok, true);
});

test("B125: limited testnet runbook writes evidence and fails on a failed step", async (t) => {
  const root = tmp(t, "snn-b125-runbook-");
  const passing = async () => ({
    ok: true,
    chainId: "snn-testnet-limited",
    startedAt: 1,
    finishedAt: 2,
    reportHash: "ab".repeat(32),
    steps: [{ name: "consensus", ok: true }, { name: "transfer", ok: true }],
  });
  const result = await runLimitedTestnet({
    chainId: "snn-testnet-limited",
    networkName: "limited testnet",
    validators: 4,
    roundMs: 500,
    outDir: root,
    evidenceDir: join(root, "evidence"),
    run: passing,
  });
  assert.equal(result.ok, true);
  assert.equal(result.stepCount, 2);
  const evidence = JSON.parse(readFileSync(result.evidence, "utf8"));
  assert.equal(evidence.runbookVersion, "snn-limited-testnet-runbook-v1");
  assert.match(evidence.evidenceHash, /^[0-9a-f]{64}$/);
  assert.match(readFileSync(result.markdown, "utf8"), /result: PASS/);

  const failing = async () => ({ ok: false, chainId: "snn-testnet-limited", finishedAt: 3, steps: [{ name: "partition-heal", ok: false }] });
  await assert.rejects(
    () => runLimitedTestnet({
      chainId: "snn-testnet-limited", networkName: "limited testnet", validators: 4, roundMs: 500,
      outDir: root, evidenceDir: join(root, "evidence"), run: failing,
    }),
    (err) => err instanceof RunbookError && err.code === "RUNBOOK_STEPS_FAILED",
  );
  await assert.rejects(
    () => runLimitedTestnet({ chainId: "snn-mainnet", networkName: "x", outDir: root }),
    { code: "RUNBOOK_PREFLIGHT_FAILED" },
  );
  const summary = summarizeRunbookReport({ ok: true, steps: [{ name: "a", ok: true }], chainId: "c" });
  assert.equal(summary.ok, true);
  assert.equal(summary.failedSteps.length, 0);
});
