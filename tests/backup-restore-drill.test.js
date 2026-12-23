import { test } from "node:test";
import assert from "node:assert/strict";
import { runBackupRestoreDrill } from "../scripts/backup-restore-drill.mjs";

test("backup restore drill passes", async () => {
  const r = await runBackupRestoreDrill({ writeEvidence: false });
  assert.equal(r.pass, true);
  assert.ok(r.steps.length >= 5);
});
