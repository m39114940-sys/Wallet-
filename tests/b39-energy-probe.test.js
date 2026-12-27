import { test } from "node:test";
import assert from "node:assert/strict";
import { runEnergyProbe } from "../tools/energy-probe.js";

test("energy probe returns joules per share estimate", async () => {
  const r = await runEnergyProbe({ samples: 2 });
  assert.equal(r.samples, 2);
  assert.ok(r.records.length === 2);
  assert.ok(r.methodology.length > 0);
  assert.ok(r.limits.length > 0);
});
