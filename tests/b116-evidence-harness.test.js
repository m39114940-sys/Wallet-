import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

test("B116 evidence: three-node evidence file is valid", () => {
  const p = join(process.cwd(), "evidence", "b116-three-node-evidence.json");
  assert.ok(existsSync(p), "evidence file missing");
  const json = JSON.parse(readFileSync(p, "utf8"));
  for (const k of ["generatedAt", "commit", "command", "scenario", "nodeCount", "pass", "heightsBefore", "heightsAfter", "hashesBefore", "hashesAfter", "roundsBefore", "roundsAfter", "lockStates", "converged"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(json, k), `missing field ${k}`);
  }
  assert.equal(json.nodeCount, 3);
  assert.equal(json.pass, true);
  assert.equal(json.converged, true);
  assert.match(json.commit, /^[0-9a-f]{40}$/);
  assert.equal(json.heightsBefore.length, 3);
  assert.equal(json.heightsAfter.length, 3);
  assert.equal(json.hashesBefore.length, 3);
  assert.equal(json.hashesAfter.length, 3);
  assert.equal(json.lockStates.length, 3);
  assert.equal(new Set(json.hashesAfter).size, 1, "nodes did not converge");
  assert.ok(json.heightsBefore.every((h) => h >= 2), "evidence did not produce real blocks");
  assert.ok(json.heightsAfter.every((h) => h >= 2), "evidence did not preserve height");
});
