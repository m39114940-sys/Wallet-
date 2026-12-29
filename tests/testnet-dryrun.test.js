import test from "node:test";
import assert from "node:assert/strict";
import { runTestnetDryRun } from "../node/dryrun-testnet.js";
import { tmpdir } from "node:os";

test("testnet dry-run (fast) passes", async () => {
  const report = await runTestnetDryRun({ fast: true, keepArtifacts: false, outDir: process.env.TMPDIR || tmpdir() });
  assert.equal(report.ok, true);
  assert.ok(Array.isArray(report.steps) && report.steps.length > 0);
  assert.ok(report.steps.every((s) => s.ok), report.steps.filter((s) => !s.ok).map((s) => s.name).join(","));
});
