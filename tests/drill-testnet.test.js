import { test } from "node:test";
import assert from "node:assert/strict";
import { runDrill } from "../scripts/drill-testnet.mjs";

test("reduced testnet drill passes", { timeout: 180_000 }, async () => {
  const report = await runDrill({ validators: 3, roundMs: 1000, writeEvidence: false });
  assert.equal(report.pass, true);
  for (const a of report.assertions) assert.equal(a.pass, true, a.name);
});
