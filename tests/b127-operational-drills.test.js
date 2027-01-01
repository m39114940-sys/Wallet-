import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DRILL_NAMES,
  DRILL_REPORT_SCHEMA,
  drillBackupRestore,
  drillHsmFailClosed,
  drillMetricsAuth,
  runDrills,
} from "../node/operational-drills.js";

function evidenceDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b127-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("B127: backup, metrics and HSM drills pass on their own", async (t) => {
  const dir = evidenceDir(t);
  const backup = drillBackupRestore({ workDir: join(dir, "work") });
  assert.equal(backup.ok, true, backup.detail);
  assert.equal(backup.name, "backup-restore");

  const metrics = await drillMetricsAuth();
  assert.equal(metrics.ok, true, metrics.detail);

  const hsm = await drillHsmFailClosed();
  assert.equal(hsm.ok, true, hsm.detail);
});

test("B127: a drill run writes evidence and reports each result", async (t) => {
  const dir = evidenceDir(t);
  const report = await runDrills({
    evidenceDir: dir,
    now: 1_800_000_000_000,
    drills: [
      { name: "backup-restore", fn: () => drillBackupRestore({}) },
      { name: "metrics-auth", fn: () => drillMetricsAuth() },
      { name: "hsm-fail-closed", fn: () => drillHsmFailClosed() },
    ],
  });
  assert.equal(report.schema, DRILL_REPORT_SCHEMA);
  assert.equal(report.ok, true);
  assert.deepEqual(report.failed, []);
  assert.equal(report.drills.length, 3);
  const saved = JSON.parse(readFileSync(report.evidence, "utf8"));
  assert.equal(saved.ok, true);
  assert.equal(saved.drills.length, 3);
  assert.match(readFileSync(report.markdown, "utf8"), /result: PASS/);
  assert.equal(DRILL_NAMES.length, 5);
});

test("B127: a failing drill fails the run and is named", async (t) => {
  const dir = evidenceDir(t);
  const report = await runDrills({
    evidenceDir: dir,
    now: 1_800_000_000_001,
    drills: [
      { name: "backup-restore", fn: () => drillBackupRestore({}) },
      {
        name: "broken",
        fn: () => {
          const err = new Error("drill exploded");
          err.code = "DRILL_BROKEN";
          throw err;
        },
      },
    ],
  });
  assert.equal(report.ok, false);
  assert.deepEqual(report.failed, ["broken"]);
  assert.match(report.drills[1].detail, /DRILL_BROKEN/);
  assert.match(readFileSync(report.markdown, "utf8"), /result: FAIL/);
});
