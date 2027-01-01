import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runReleaseGate } from "../node/release-gate.js";

const CHECK_NAMES = [
  "version-consistency",
  "economy-baseline",
  "no-skipped-tests",
  "no-secret-material",
  "docs-index",
  "audit-package",
];

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b128-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("B128: release gate passes on a clean repository checkout", () => {
  const report = runReleaseGate({ root: process.cwd() });
  assert.equal(report.ok, true, JSON.stringify(report.checks.filter((c) => !c.ok)));
  assert.equal(report.checks.length, 6);
  for (const name of CHECK_NAMES) {
    const check = report.checks.find((c) => c.name === name);
    assert.ok(check, `missing check ${name}`);
    assert.equal(check.ok, true, `${name}: ${check.detail}`);
  }
});

test("B128: version check fails when versions disagree", (t) => {
  const root = tempDir(t);
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", version: "9.9.9" }));
  writeFileSync(join(root, "CHANGELOG.md"), "## 1.0.0 (2027-01-01)\n");
  writeFileSync(join(root, "RELEASE-CHECKLIST.md"), "# Release Checklist (1.0.0)\n");
  const report = runReleaseGate({ root });
  const check = report.checks.find((c) => c.name === "version-consistency");
  assert.ok(check);
  assert.equal(check.ok, false);
  assert.match(check.detail, /mismatch/);
});

test("B128: skipped-test check fails on a fixture using test.skip", (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, "tests"), { recursive: true });
  const skipCall = "test" + ".skip";
  writeFileSync(join(root, "tests", "x.test.js"), `import { test } from "node:test";\n${skipCall}("skipped", () => {});\n`);
  const report = runReleaseGate({ root });
  const check = report.checks.find((c) => c.name === "no-skipped-tests");
  assert.ok(check);
  assert.equal(check.ok, false);
  assert.match(check.detail, /x\.test\.js/);
});

test("B128: secret check fails on a fixture with a private key marker", (t) => {
  const root = tempDir(t);
  mkdirSync(join(root, "node"), { recursive: true });
  writeFileSync(join(root, "node", "secret.js"), "const x = `-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----`;\n");
  const report = runReleaseGate({ root });
  const check = report.checks.find((c) => c.name === "no-secret-material");
  assert.ok(check);
  assert.equal(check.ok, false);
  assert.match(check.detail, /secret\.js/);
});

test("B128: evidence JSON and Markdown are written with every check named", (t) => {
  const dir = tempDir(t);
  const report = runReleaseGate({ root: process.cwd(), evidenceDir: dir, now: 1_800_000_000_000 });
  assert.ok(report.evidence);
  assert.ok(report.markdown);
  const saved = JSON.parse(readFileSync(report.evidence, "utf8"));
  assert.equal(saved.ok, true);
  assert.equal(saved.checks.length, 6);
  for (const name of CHECK_NAMES) {
    assert.ok(saved.checks.some((c) => c.name === name), `missing ${name} in evidence`);
  }
  const md = readFileSync(report.markdown, "utf8");
  for (const name of CHECK_NAMES) {
    assert.match(md, new RegExp(name));
  }
  assert.match(md, /result: PASS/);
});
