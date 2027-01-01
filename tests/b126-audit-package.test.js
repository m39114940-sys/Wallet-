import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUDIT_PACKAGE_SCHEMA,
  AuditPackageError,
  buildAuditPackage,
  renderAuditHandoffMarkdown,
  verifyAuditPackage,
} from "../node/audit-package.js";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "snn-b126-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "node"), { recursive: true });
  mkdirSync(join(root, "chain"), { recursive: true });
  mkdirSync(join(root, "tests"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "node", "a.js"), "export const a = 1;\n");
  writeFileSync(join(root, "chain", "b.js"), "export const b = 2;\n");
  writeFileSync(join(root, "node", "notes.md"), "not source\n");
  writeFileSync(join(root, "tests", "a.test.js"), "// test\n");
  writeFileSync(join(root, "docs", "x.md"), "# doc\n");
  return root;
}

test("B126: audit package lists production files with stable hashes", (t) => {
  const root = fixture(t);
  const pkg = buildAuditPackage({ root, version: "1.0.0-rc2", commit: "abc", generatedAt: 1000, checks: [{ name: "test", conclusion: "success" }] });
  assert.equal(pkg.schema, AUDIT_PACKAGE_SCHEMA);
  assert.equal(pkg.productionFileCount, 2);
  assert.deepEqual(pkg.files.map((file) => file.path), ["chain/b.js", "node/a.js"]);
  assert.match(pkg.packageDigest, /^[0-9a-f]{64}$/);
  assert.equal(pkg.tests.count, 1);
  assert.equal(pkg.docs.count, 1);
  const again = buildAuditPackage({ root, version: "1.0.0-rc2", commit: "abc", generatedAt: 1000, checks: [{ name: "test", conclusion: "success" }] });
  assert.equal(again.packageDigest, pkg.packageDigest);
});

test("B126: verify passes on an unchanged tree and reports any change", (t) => {
  const root = fixture(t);
  const pkg = buildAuditPackage({ root, version: "1.0.0-rc2", commit: "abc", generatedAt: 1000 });
  assert.equal(verifyAuditPackage(pkg, { root }).ok, true);

  writeFileSync(join(root, "node", "a.js"), "export const a = 2;\n");
  writeFileSync(join(root, "node", "added.js"), "export const c = 3;\n");
  rmSync(join(root, "chain", "b.js"));
  const result = verifyAuditPackage(pkg, { root });
  assert.equal(result.ok, false);
  const reasons = Object.fromEntries(result.mismatches.map((m) => [m.path, m.reason]));
  assert.equal(reasons["node/a.js"], "changed");
  assert.equal(reasons["node/added.js"], "added");
  assert.equal(reasons["chain/b.js"], "removed");
  assert.equal(reasons.packageDigest, "mismatch");

  assert.throws(() => verifyAuditPackage({ schema: "other" }, { root }), { code: "AUDIT_PACKAGE_INVALID" });
});

test("B126: an empty tree is refused and the handoff page states what it does not claim", (t) => {
  const empty = mkdtempSync(join(tmpdir(), "snn-b126-empty-"));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.throws(() => buildAuditPackage({ root: empty }), { code: "AUDIT_PACKAGE_EMPTY" });

  const root = fixture(t);
  const pkg = buildAuditPackage({ root, version: "1.0.0-rc2", commit: "abc", generatedAt: 1000, checks: [{ name: "test", conclusion: "success" }] });
  const page = renderAuditHandoffMarkdown(pkg, { notChecked: ["real HSM"], openRisks: ["external audit pending"] });
  assert.match(page, /Independent audit handoff package/);
  assert.match(page, /- test: success/);
  assert.match(page, /real HSM/);
  assert.match(page, /external audit pending/);
  assert.match(page, /They are not an audit result/);
  assert.throws(() => renderAuditHandoffMarkdown({ schema: "bad" }), { code: "AUDIT_PACKAGE_INVALID" });
});
