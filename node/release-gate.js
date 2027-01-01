import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import { buildAuditPackage, verifyAuditPackage } from "./audit-package.js";
import {
  GENESIS_PREV_HASH,
  SLASH_PERCENT,
  MAX_CLOCK_DRIFT_MS,
  BLOCK_GAS_LIMIT,
  RULES_HYBRID,
  ECON_MAX_SUPPLY,
} from "../chain/core.js";
import { MICRO_SNN_PER_SNN, DEFAULT_MINING_PARAMS } from "../econ/mining-emission.js";
import {
  ECON_MAX_SUPPLY_MICRO,
  ECON_MINING_BUDGET_MICRO,
  ECON_HALVING_BLOCKS,
  ECON_INITIAL_REWARD_MICRO,
  ECON_FEE_SPLIT_VALIDATORS_BPS,
  ECON_FEE_SPLIT_TREASURY_BPS,
  ECON_FEE_SPLIT_BURN_BPS,
} from "../chain/ledger-invariants.js";
import { DEFAULT_BURN_RATE_BPS } from "./economic-rewards.js";
import { feeBounds } from "./fee-bounds.js";
import { PROTOCOL_CONFIG } from "./protocol-config.js";
import {
  ECONOMY_BASELINE_HASH,
  RELEASE_BASELINE,
  BASELINE_HASH,
} from "./release-baseline.js";

const CHECK_NAMES = Object.freeze([
  "version-consistency",
  "economy-baseline",
  "no-skipped-tests",
  "no-secret-material",
  "docs-index",
  "audit-package",
]);

function toPosix(p) { return p.split(sep).join("/"); }

function safeRead(path) {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function walkFiles(rootDir) {
  const out = [];
  if (!existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) stack.push(path);
      else if (entry.isFile()) out.push(path);
    }
  }
  return out;
}

function gitHead(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function checkVersionConsistency(root) {
  const name = "version-consistency";
  try {
    const pkgRaw = safeRead(join(root, "package.json"));
    if (pkgRaw === null) return { name, ok: false, detail: "package.json not found" };
    const pkg = JSON.parse(pkgRaw);
    const pkgVersion = String(pkg.version ?? "");

    const changelog = safeRead(join(root, "CHANGELOG.md"));
    if (changelog === null) return { name, ok: false, detail: "CHANGELOG.md not found" };
    const clMatch = changelog.match(/^##\s+(\S+)/m);
    const changelogVersion = clMatch ? clMatch[1].trim() : "";

    const checklist = safeRead(join(root, "RELEASE-CHECKLIST.md"));
    if (checklist === null) return { name, ok: false, detail: "RELEASE-CHECKLIST.md not found" };
    const headingLine = checklist.split(/\r?\n/).find((line) => /^#\s/.test(line)) ?? "";
    const paren = headingLine.match(/\(([^)]+)\)/);
    const checklistVersion = paren
      ? paren[1].trim()
      : (headingLine.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/)?.[1] ?? "");

    const ok = pkgVersion.length > 0 && pkgVersion === changelogVersion && pkgVersion === checklistVersion;
    const detail = ok
      ? `package.json, CHANGELOG.md and RELEASE-CHECKLIST.md all at ${pkgVersion}`
      : `mismatch: package.json=${pkgVersion || "<missing>"}, CHANGELOG.md=${changelogVersion || "<missing>"}, RELEASE-CHECKLIST.md=${checklistVersion || "<missing>"}`;
    return { name, ok, detail };
  } catch (err) {
    return { name, ok: false, detail: `error: ${err?.message ?? String(err)}` };
  }
}

function bigintToString(v) { return typeof v === "bigint" ? v.toString() : v; }

function economyConstants() {
  return {
    chain: {
      GENESIS_PREV_HASH,
      SLASH_PERCENT: SLASH_PERCENT.toString(),
      MAX_CLOCK_DRIFT_MS,
      BLOCK_GAS_LIMIT: BLOCK_GAS_LIMIT.toString(),
      RULES_HYBRID,
      ECON_MAX_SUPPLY: ECON_MAX_SUPPLY.toString(),
    },
    mining: {
      MICRO_SNN_PER_SNN: MICRO_SNN_PER_SNN.toString(),
      DEFAULT_MINING_PARAMS: {
        initialRewardMicro: DEFAULT_MINING_PARAMS.initialRewardMicro.toString(),
        halvingBlocks: DEFAULT_MINING_PARAMS.halvingBlocks.toString(),
        budgetMicro: DEFAULT_MINING_PARAMS.budgetMicro.toString(),
        tailRewardMicro: DEFAULT_MINING_PARAMS.tailRewardMicro.toString(),
        tailBlocks: DEFAULT_MINING_PARAMS.tailBlocks.toString(),
        maxPeriods: DEFAULT_MINING_PARAMS.maxPeriods.toString(),
      },
    },
    ledgerInvariants: {
      ECON_MAX_SUPPLY_MICRO: ECON_MAX_SUPPLY_MICRO.toString(),
      ECON_MINING_BUDGET_MICRO: ECON_MINING_BUDGET_MICRO.toString(),
      ECON_HALVING_BLOCKS,
      ECON_INITIAL_REWARD_MICRO: ECON_INITIAL_REWARD_MICRO.toString(),
      ECON_FEE_SPLIT_VALIDATORS_BPS,
      ECON_FEE_SPLIT_TREASURY_BPS,
      ECON_FEE_SPLIT_BURN_BPS,
    },
    economicRewards: {
      DEFAULT_BURN_RATE_BPS: DEFAULT_BURN_RATE_BPS.toString(),
    },
    fees: feeBounds(),
    protocol: {
      fees: PROTOCOL_CONFIG.fees,
      hybrid: PROTOCOL_CONFIG.hybrid,
    },
  };
}

function checkEconomyBaseline() {
  const name = "economy-baseline";
  try {
    const constants = economyConstants();
    const computed = sha256Hex(canonicalJson(constants));
    const expected = String(ECONOMY_BASELINE_HASH ?? RELEASE_BASELINE ?? BASELINE_HASH ?? "");
    const ok = expected.length > 0 && computed === expected;
    const detail = ok
      ? `economy/genesis constants match baseline ${computed}`
      : `drift: expected ${expected || "<missing>"}, got ${computed}`;
    return { name, ok, detail, computed, expected };
  } catch (err) {
    return { name, ok: false, detail: `error: ${err?.message ?? String(err)}` };
  }
}

const SKIP_PATTERNS = [
  /\btest\.skip\b/,
  /\bit\.skip\b/,
  /\bdescribe\.skip\b/,
  /\{\s*skip\s*:\s*true\s*\}/,
];

function checkNoSkippedTests(root) {
  const name = "no-skipped-tests";
  try {
    const testsDir = join(root, "tests");
    const files = walkFiles(testsDir);
    const hits = [];
    for (const file of files) {
      const content = safeRead(file);
      if (content === null) continue;
      const stripped = content.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|`[^`\\]*(?:\\.[^`\\]*)*`/g, "\"\"");
      if (SKIP_PATTERNS.some((re) => re.test(stripped))) {
        hits.push(toPosix(relative(root, file)));
      }
    }
    const ok = hits.length === 0;
    const detail = ok
      ? `scanned ${files.length} test files, no skipped tests`
      : `skipped tests found in: ${hits.join(", ")}`;
    return { name, ok, detail };
  } catch (err) {
    return { name, ok: false, detail: `error: ${err?.message ?? String(err)}` };
  }
}

const SECRET_MARKERS = [
  "BEGIN " + "PRIVATE KEY",
  "BEGIN " + "EC PRIVATE KEY",
  "BEGIN " + "RSA PRIVATE KEY",
];
const FIXED_KEY_LITERAL = /\b(?:private|secret|signing)[A-Za-z0-9_]*\s*[:=]\s*["'`][A-Za-z0-9+/=_-]{32,}["'`]/i;

function checkNoSecretMaterial(root) {
  const name = "no-secret-material";
  try {
    const dirs = ["node", "chain", "js", "scripts"].map((d) => join(root, d));
    const files = dirs.flatMap(walkFiles);
    const hits = [];
    for (const file of files) {
      const content = safeRead(file);
      if (content === null) continue;
      let hit = false;
      for (const marker of SECRET_MARKERS) {
        if (content.includes(marker)) { hit = true; break; }
      }
      if (!hit && FIXED_KEY_LITERAL.test(content)) hit = true;
      if (hit) hits.push(toPosix(relative(root, file)));
    }
    const ok = hits.length === 0;
    const detail = ok
      ? `scanned ${files.length} files, no secret material`
      : `secret material found in: ${hits.join(", ")}`;
    return { name, ok, detail };
  } catch (err) {
    return { name, ok: false, detail: `error: ${err?.message ?? String(err)}` };
  }
}

function checkDocsIndex(root) {
  const name = "docs-index";
  try {
    const docsDir = join(root, "docs");
    const index = safeRead(join(docsDir, "README.md"));
    if (index === null) return { name, ok: false, detail: "docs/README.md not found" };
    const listed = new Set([...index.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]));
    const auditFiles = [];
    const walk = (dir) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && /^AUDIT-.*\.md$/.test(entry.name)) {
          auditFiles.push(toPosix(relative(docsDir, path)));
        }
      }
    };
    walk(docsDir);
    const missing = auditFiles.filter((f) => !listed.has(f));
    const ok = missing.length === 0;
    const detail = ok
      ? `all ${auditFiles.length} docs/AUDIT-*.md files are linked from docs/README.md`
      : `unlinked audit docs: ${missing.join(", ")}`;
    return { name, ok, detail };
  } catch (err) {
    return { name, ok: false, detail: `error: ${err?.message ?? String(err)}` };
  }
}

function checkAuditPackage(root) {
  const name = "audit-package";
  try {
    const pkgRaw = safeRead(join(root, "package.json"));
    const version = pkgRaw ? (JSON.parse(pkgRaw).version ?? null) : null;
    const commit = gitHead(root);
    const pkg = buildAuditPackage({ root, version, commit, checks: [] });
    const result = verifyAuditPackage(pkg, { root });
    const ok = result.ok === true;
    const detail = ok
      ? `audit package verified (${result.productionFileCount} production files)`
      : `audit package mismatch: ${result.mismatches.map((m) => `${m.path}:${m.reason}`).join(", ")}`;
    return { name, ok, detail };
  } catch (err) {
    return { name, ok: false, detail: `error: ${err?.code ?? ""} ${err?.message ?? String(err)}`.trim() };
  }
}

const CHECKS = {
  "version-consistency": checkVersionConsistency,
  "economy-baseline": () => checkEconomyBaseline(),
  "no-skipped-tests": checkNoSkippedTests,
  "no-secret-material": checkNoSecretMaterial,
  "docs-index": checkDocsIndex,
  "audit-package": checkAuditPackage,
};

export function runReleaseGate(options = {}) {
  const root = resolve(options.root ?? options.cwd ?? process.cwd());
  const results = CHECK_NAMES.map((name) => {
    const fn = CHECKS[name];
    if (name === "version-consistency" || name === "no-skipped-tests" || name === "no-secret-material" || name === "docs-index" || name === "audit-package") {
      return fn(root);
    }
    return fn();
  });
  const checks = results.map((r) => ({ name: r.name, ok: r.ok === true, detail: String(r.detail ?? "") }));
  const ok = checks.every((c) => c.ok);

  const evidenceDir = options.evidenceDir ?? options.evidence;
  let evidence = null;
  let markdown = null;
  if (evidenceDir) {
    const dir = resolve(root, evidenceDir);
    mkdirSync(dir, { recursive: true });
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const stamp = new Date(now).toISOString().replace(/[-:.]/g, "");
    const jsonPath = join(dir, `release-gate-${stamp}.json`);
    const mdPath = join(dir, `release-gate-${stamp}.md`);
    const body = {
      schema: "snn-release-gate-v1",
      generatedAt: now,
      ok,
      checks,
    };
    writeFileSync(jsonPath, `${JSON.stringify(body, null, 2)}\n`);
    const lines = [
      "# Release gate",
      "",
      `- result: ${ok ? "PASS" : "FAIL"}`,
      `- checks: ${checks.length}`,
      "",
      ...checks.map((c) => `- ${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`),
      "",
    ];
    writeFileSync(mdPath, `${lines.join("\n")}\n`);
    evidence = jsonPath;
    markdown = mdPath;
  }

  const result = { ok, checks };
  if (evidence) {
    result.evidence = evidence;
    result.markdown = markdown;
    result.jsonPath = evidence;
    result.markdownPath = markdown;
    result.evidenceJson = evidence;
    result.evidenceMarkdown = markdown;
  }
  return result;
}

export default { runReleaseGate, CHECK_NAMES };
