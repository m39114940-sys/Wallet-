// Operational drills (B127, 1.0.0-rc3).
//
// The release checklist asks for the incident runbooks to be rehearsed. This
// harness runs the checks a person can run today, end to end, and writes one
// evidence file per run:
//
//   testnet-restart    a validator restarts and rejoins consensus
//   testnet-partition  a split network heals and converges
//   backup-restore     a backup verifies, restores, and a tampered copy is refused
//   metrics-auth       the scrape endpoint refuses a missing token and serves with it
//   hsm-fail-closed    production signing refuses software keys and a sick HSM
//
// What it does not do: it does not start a real HSM, does not touch Mainnet, and
// does not replace a human rehearsal of the runbooks. Those stay open items.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createBackup, restoreBackup, verifyBackup } from "./backup-retention.js";
import { createMetricsEndpoint } from "./metrics-endpoint.js";
import { enforceKeyProvider } from "./production-key-policy.js";
import { runLimitedTestnet } from "./limited-testnet-runbook.js";

export const DRILL_REPORT_SCHEMA = "snn-drill-report-v1";
export const DRILL_CHAIN_ID = "snn-testnet-drill";
export const REQUIRED_TESTNET_STEPS = Object.freeze(["restart-node-4", "partition-heal-sync"]);

export class DrillError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "DrillError";
    this.code = code;
    this.details = details;
  }
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function drillTestnet(ctx) {
  const outDir = join(ctx.workDir, "testnet");
  const evidenceDir = join(ctx.workDir, "testnet-evidence");
  const result = await runLimitedTestnet({
    chainId: DRILL_CHAIN_ID,
    networkName: "drill testnet",
    validators: 4,
    roundMs: 500,
    outDir,
    evidenceDir,
    fast: true,
    log: ctx.log,
  });
  const byName = new Map((result.steps ?? []).map((step) => [step.name, step.ok === true]));
  const restart = byName.get("restart-node-4") === true;
  const partition = byName.get("partition-heal-sync") === true;
  return [
    {
      name: "testnet-restart",
      ok: restart,
      detail: restart ? "validator restarted and rejoined" : "restart step missing or failed",
      evidence: result.evidence,
    },
    {
      name: "testnet-partition",
      ok: partition,
      detail: partition ? "network healed and converged" : "partition heal step missing or failed",
      evidence: result.evidence,
    },
  ];
}

function drillBackupRestore(ctx) {
  const dir = tempDir("snn-drill-backup-");
  try {
    const source = join(dir, "state.json");
    writeFileSync(source, JSON.stringify({ height: 42, tip: "ab" }));
    const backupDir = join(dir, "backups");
    const created = createBackup({ files: [source], backupDir, keepCount: 3 });
    const verified = verifyBackup(backupDir, created.id);
    const restored = restoreBackup({ backupDir, id: created.id, targetDir: join(dir, "restore") });
    const same = readFileSync(join(restored.targetDir, "state.json"), "utf8") === readFileSync(source, "utf8");
    writeFileSync(join(backupDir, created.id, "state.json"), "tampered");
    let refused = false;
    try {
      restoreBackup({ backupDir, id: created.id, targetDir: join(dir, "restore2") });
    } catch (err) {
      refused = err?.code === "BACKUP_CORRUPT";
    }
    const ok = verified.ok && same && refused;
    return {
      name: "backup-restore",
      ok,
      detail: ok
        ? "backup verified, restored byte for byte, tampered copy refused"
        : `verify=${verified.ok} restored=${same} tamperRefused=${refused}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function drillMetricsAuth() {
  const token = "d".repeat(32);
  const node = {
    status: () => ({ height: 7, tipHash: "aa", mempool: 1, peers: ["p"] }),
    healthSnapshot: () => ({ ok: true }),
  };
  const endpoint = await createMetricsEndpoint({ node, token, host: "127.0.0.1", port: 0 });
  try {
    const denied = await fetch(`${endpoint.url}/metrics`);
    const allowed = await fetch(`${endpoint.url}/metrics`, { headers: { authorization: `Bearer ${token}` } });
    const body = allowed.ok ? await allowed.text() : "";
    const ok = denied.status === 401 && allowed.status === 200 && body.includes("snn_block_height");
    return {
      name: "metrics-auth",
      ok,
      detail: ok ? "token refused and accepted as expected" : `denied=${denied.status} allowed=${allowed.status}`,
    };
  } finally {
    await endpoint.close();
  }
}

async function drillHsmFailClosed() {
  const healthy = {
    type: "pkcs11",
    publicKey: "cd".repeat(32),
    async sign() { return new Uint8Array(64); },
    health() { return { ok: true, detail: "ready" }; },
  };
  const sick = { ...healthy, health: () => ({ ok: false, detail: "token removed" }) };
  const software = { type: "memory", publicKey: "ef".repeat(32), async sign() { return new Uint8Array(64); } };
  const checks = {};
  try {
    const provider = enforceKeyProvider(healthy, { mode: "production" });
    await provider.sign(new Uint8Array([1]));
    checks.signs = true;
  } catch {
    checks.signs = false;
  }
  try {
    enforceKeyProvider(sick, { mode: "production" });
    checks.sickRefused = false;
  } catch (err) {
    checks.sickRefused = err?.code === "HSM_UNHEALTHY";
  }
  try {
    enforceKeyProvider(software, { mode: "production" });
    checks.softwareRefused = false;
  } catch (err) {
    checks.softwareRefused = err?.code === "HSM_REQUIRED";
  }
  const ok = checks.signs && checks.sickRefused && checks.softwareRefused;
  return {
    name: "hsm-fail-closed",
    ok,
    detail: ok ? "HSM signs, sick HSM refused, software key refused" : JSON.stringify(checks),
  };
}

// Run every drill and write one report. A failed drill does not stop the others.
export const DRILL_NAMES = Object.freeze(["testnet-restart", "testnet-partition", "backup-restore", "metrics-auth", "hsm-fail-closed"]);

export async function runDrills(options = {}) {
  const log = typeof options.log === "function" ? options.log : () => {};
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const workDir = tempDir("snn-drills-");
  const evidenceDir = resolve(options.evidenceDir ?? "evidence");
  const startedAt = Date.now();
  const results = [];
  const run = async (name, fn) => {
    log(`drill: ${name}`);
    try {
      const result = await fn();
      for (const item of Array.isArray(result) ? result : [result]) results.push(item);
    } catch (err) {
      results.push({ name, ok: false, detail: `${err?.code ?? "ERROR"}: ${err?.message ?? String(err)}` });
    }
  };
  const plan = Array.isArray(options.drills)
    ? options.drills.map((drill) => ({ name: drill.name, fn: drill.fn }))
    : [
      { name: "testnet", fn: () => drillTestnet({ workDir, log }) },
      { name: "backup-restore", fn: () => drillBackupRestore({ workDir, log }) },
      { name: "metrics-auth", fn: () => drillMetricsAuth() },
      { name: "hsm-fail-closed", fn: () => drillHsmFailClosed() },
    ];
  try {
    for (const drill of plan) await run(drill.name, drill.fn);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  const ok = results.length > 0 && results.every((result) => result.ok === true);
  const body = {
    schema: DRILL_REPORT_SCHEMA,
    startedAt,
    finishedAt: Date.now(),
    now,
    ok,
    failed: results.filter((result) => result.ok !== true).map((result) => result.name),
    drills: results,
  };
  mkdirSync(evidenceDir, { recursive: true });
  const stamp = new Date(now).toISOString().replace(/[-:.]/g, "");
  const jsonPath = join(evidenceDir, `drills-${stamp}.json`);
  writeFileSync(jsonPath, `${JSON.stringify(body, null, 2)}\n`);
  const markdownPath = join(evidenceDir, `drills-${stamp}.md`);
  const lines = [
    "# Operational drills",
    "",
    `- schema: ${DRILL_REPORT_SCHEMA}`,
    `- result: ${ok ? "PASS" : "FAIL"}`,
    `- failed: ${body.failed.length === 0 ? "none" : body.failed.join(", ")}`,
    `- evidence hash: ${createHash("sha256").update(JSON.stringify(body)).digest("hex")}`,
    "",
    ...results.map((result) => `- ${result.ok ? "PASS" : "FAIL"} ${result.name}: ${result.detail}`),
    "",
    "Not covered: real HSM hardware, Mainnet, a human rehearsal of every runbook.",
  ];
  writeFileSync(markdownPath, `${lines.join("\n")}\n`);
  return { ...body, evidence: jsonPath, markdown: markdownPath };
}

export {
  drillBackupRestore, drillMetricsAuth, drillHsmFailClosed,
};

export default { DRILL_REPORT_SCHEMA, DrillError, runDrills, REQUIRED_TESTNET_STEPS, DRILL_NAMES };
