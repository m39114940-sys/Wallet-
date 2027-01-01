// Independent audit handoff package (B126, 1.0.0-rc2).
//
// An external reviewer needs to know exactly what was audited. This module builds
// a deterministic manifest of the release: every production source file with its
// size and SHA-256, a digest over the test suite and the docs set, the CI check
// results that were reported, and optional scope notes. Someone can later verify
// the manifest against the same commit and see if anything moved.
//
// It records facts about files. It does not claim a security result.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export const AUDIT_PACKAGE_SCHEMA = "snn-audit-package-v1";
export const PRODUCTION_DIRS = Object.freeze(["node", "chain", "js"]);
export const SKIP_DIRS = new Set(["node_modules", ".git", "wt-b115", "evidence", "testnet-run", "backups"]);

export class AuditPackageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AuditPackageError";
    this.code = code;
  }
}

function toPosix(path) {
  return path.split(sep).join("/");
}

function walk(dir, root, limit = 5000) {
  const out = [];
  if (!existsSync(dir)) return out;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const path = join(current, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) out.push(toPosix(relative(root, path)));
      if (out.length > limit) {
        throw new AuditPackageError("AUDIT_PACKAGE_TOO_MANY_FILES", `more than ${limit} files under ${toPosix(relative(root, dir))}`);
      }
    }
  }
  return out.sort();
}

export function sha256OfFile(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function digestLines(lines) {
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

// Build the manifest by reading files under `root`.
export function buildAuditPackage(options = {}) {
  const root = resolve(options.root ?? process.cwd());
  const version = typeof options.version === "string" && options.version.length > 0 ? options.version : null;
  const commit = typeof options.commit === "string" && options.commit.length > 0 ? options.commit : null;
  const generatedAt = Number.isFinite(options.generatedAt) ? options.generatedAt : Date.now();
  const checks = Array.isArray(options.checks)
    ? options.checks.map((check) => ({
      name: String(check?.name ?? ""),
      conclusion: String(check?.conclusion ?? "unknown"),
    })).sort((a, b) => a.name.localeCompare(b.name))
    : [];

  const productionFiles = [];
  for (const dir of PRODUCTION_DIRS) {
    for (const rel of walk(join(root, dir), root)) {
      if (!/\.(js|mjs)$/.test(rel)) continue;
      const absolute = join(root, rel);
      productionFiles.push({ path: rel, bytes: statSync(absolute).size, sha256: sha256OfFile(absolute) });
    }
  }
  productionFiles.sort((a, b) => a.path.localeCompare(b.path));
  if (productionFiles.length === 0) {
    throw new AuditPackageError("AUDIT_PACKAGE_EMPTY", "no production source files were found");
  }

  const testFiles = existsSync(join(root, "tests"))
    ? walk(join(root, "tests"), root).filter((rel) => rel.endsWith(".test.js"))
    : [];
  const testsDigest = digestLines(testFiles.map((rel) => `${rel}:${sha256OfFile(join(root, rel))}`));

  const docFiles = existsSync(join(root, "docs"))
    ? walk(join(root, "docs"), root).filter((rel) => rel.endsWith(".md"))
    : [];
  const docsDigest = digestLines(docFiles.map((rel) => `${rel}:${sha256OfFile(join(root, rel))}`));

  const body = {
    schema: AUDIT_PACKAGE_SCHEMA,
    version,
    commit,
    generatedAt,
    productionFileCount: productionFiles.length,
    productionFilesDigest: digestLines(productionFiles.map((file) => `${file.path}:${file.sha256}`)),
    tests: { count: testFiles.length, digest: testsDigest },
    docs: { count: docFiles.length, digest: docsDigest },
    checks,
    scope: options.scope === undefined ? null : options.scope,
    files: productionFiles,
  };
  const packageDigest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return { ...body, packageDigest };
}

// Recompute every hash and compare with the manifest. Any change is listed.
export function verifyAuditPackage(pkg, options = {}) {
  if (!pkg || pkg.schema !== AUDIT_PACKAGE_SCHEMA || !Array.isArray(pkg.files)) {
    throw new AuditPackageError("AUDIT_PACKAGE_INVALID", "not a valid audit package");
  }
  const root = resolve(options.root ?? process.cwd());
  const current = buildAuditPackage({
    root,
    version: pkg.version,
    commit: pkg.commit,
    generatedAt: pkg.generatedAt,
    checks: pkg.checks,
    scope: pkg.scope,
  });
  const mismatches = [];
  const before = new Map(pkg.files.map((file) => [file.path, file]));
  const after = new Map(current.files.map((file) => [file.path, file]));
  for (const [path, file] of before) {
    const now = after.get(path);
    if (!now) mismatches.push({ path, reason: "removed" });
    else if (now.sha256 !== file.sha256) mismatches.push({ path, reason: "changed" });
  }
  for (const path of after.keys()) {
    if (!before.has(path)) mismatches.push({ path, reason: "added" });
  }
  if (current.tests.digest !== pkg.tests?.digest) mismatches.push({ path: "tests/", reason: "digest" });
  if (current.docs.digest !== pkg.docs?.digest) mismatches.push({ path: "docs/", reason: "digest" });
  const recomputed = createHash("sha256").update(JSON.stringify({
    schema: current.schema,
    version: current.version,
    commit: current.commit,
    generatedAt: current.generatedAt,
    productionFileCount: current.productionFileCount,
    productionFilesDigest: current.productionFilesDigest,
    tests: current.tests,
    docs: current.docs,
    checks: current.checks,
    scope: current.scope,
    files: current.files,
  })).digest("hex");
  if (recomputed !== pkg.packageDigest) mismatches.push({ path: "packageDigest", reason: "mismatch" });
  return { ok: mismatches.length === 0, mismatches, productionFileCount: current.productionFileCount };
}

// A reviewer-facing page. Scope notes and open risks come from the caller so the
// document never invents findings.
export function renderAuditHandoffMarkdown(pkg, notes = {}) {
  if (!pkg || pkg.schema !== AUDIT_PACKAGE_SCHEMA) {
    throw new AuditPackageError("AUDIT_PACKAGE_INVALID", "not a valid audit package");
  }
  const lines = [
    "# Independent audit handoff package",
    "",
    `- schema: ${pkg.schema}`,
    `- version: ${pkg.version ?? "unknown"}`,
    `- commit: ${pkg.commit ?? "unknown"}`,
    `- generated at: ${new Date(pkg.generatedAt).toISOString()}`,
    `- production files: ${pkg.productionFileCount}`,
    `- production files digest: ${pkg.productionFilesDigest}`,
    `- test files: ${pkg.tests.count}, digest: ${pkg.tests.digest}`,
    `- docs files: ${pkg.docs.count}, digest: ${pkg.docs.digest}`,
    `- package digest: ${pkg.packageDigest}`,
    "",
    "## CI checks reported for this commit",
    "",
  ];
  if (pkg.checks.length === 0) lines.push("- none recorded at build time");
  for (const check of pkg.checks) lines.push(`- ${check.name}: ${check.conclusion}`);
  lines.push("", "## How to verify this package", "",
    "```", "node scripts/audit-package.mjs verify --package <path-to-json> --root <repo>", "```",
    "The command recomputes every hash in the manifest. A non-empty mismatch list means the tree moved after the package was built.");
  if (Array.isArray(notes.inScope) && notes.inScope.length > 0) {
    lines.push("", "## In scope for the reviewer", "");
    for (const item of notes.inScope) lines.push(`- ${item}`);
  }
  if (Array.isArray(notes.outOfScope) && notes.outOfScope.length > 0) {
    lines.push("", "## Out of scope", "");
    for (const item of notes.outOfScope) lines.push(`- ${item}`);
  }
  if (Array.isArray(notes.notChecked) && notes.notChecked.length > 0) {
    lines.push("", "## Not checked by the project team", "");
    for (const item of notes.notChecked) lines.push(`- ${item}`);
  }
  if (Array.isArray(notes.openRisks) && notes.openRisks.length > 0) {
    lines.push("", "## Open risks and owner decisions", "");
    for (const item of notes.openRisks) lines.push(`- ${item}`);
  }
  lines.push("", "## What this package does not say", "",
    "A manifest and a CI summary are facts about files and checks. They are not an audit result.",
    "Only the independent reviewer can state whether the system is safe to run with real funds.",
    "");
  return lines.join("\n");
}

export default {
  AUDIT_PACKAGE_SCHEMA,
  AuditPackageError,
  buildAuditPackage,
  verifyAuditPackage,
  renderAuditHandoffMarkdown,
  sha256OfFile,
};
