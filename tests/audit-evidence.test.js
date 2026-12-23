import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

test("audit evidence passes", { timeout: 60_000 }, () => {
  const r = spawnSync(process.execPath, [join(process.cwd(), "scripts", "audit-evidence.mjs")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ALL PASS/);
});
