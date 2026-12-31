import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

test("B121 evidence: three-node real socket mining share file is valid", () => {
  const p = join(process.cwd(), "evidence", "b121-mining-socket-evidence.json");
  assert.ok(existsSync(p), "evidence file missing");
  const json = JSON.parse(readFileSync(p, "utf8"));
  for (const k of ["generatedAt", "commit", "command", "scenario", "nodeCount", "pass", "lossRate", "nodeResults", "verified"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(json, k), `missing field ${k}`);
  }
  assert.equal(json.nodeCount, 3);
  assert.equal(json.pass, true);
  assert.equal(json.lossRate, 0.1);
  assert.equal(json.nodeResults.length, 3);
  for (const r of json.nodeResults) {
    assert.equal(r.first.accepted, true);
    assert.equal(r.duplicate.accepted, false);
  }
  assert.match(json.commit, /^[0-9a-f]{40}$/);
});
