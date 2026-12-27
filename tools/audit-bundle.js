#!/usr/bin/env node
// Generates an independent-review evidence bundle (JSON) for the SNN repository.
// Usage: node tools/audit-bundle.js [--out path]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outArgIndex = process.argv.indexOf("--out");
const outPath = outArgIndex >= 0 && process.argv[outArgIndex + 1]
  ? resolve(process.argv[outArgIndex + 1])
  : join(ROOT, "docs", "evidence", "audit-bundle-v2.json");

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();
}

function countTests() {
  try {
    return readdirSync(join(ROOT, "tests")).filter((f) => f.endsWith(".test.js")).length;
  } catch {
    return 0;
  }
}

function sha256File(p) {
  if (!existsSync(p)) return null;
  const { createHash } = require("node:crypto");
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}

const bundle = {
  generatedAt: new Date().toISOString(),
  repository: "m39114940-sys/Wallet-",
  commit: git(["rev-parse", "HEAD"]),
  branch: git(["rev-parse", "--abbrev-ref", "HEAD"]),
  treeHash: git(["rev-parse", "HEAD^{tree}"]),
  testFileCount: countTests(),
  documents: {
    gapMatrix: "docs/AUDIT-2026-12-17-gap-matrix.md",
    threatModel: "docs/security/audit-package-v2.md",
    testnetRunbook: "docs/testnet-runbook.md",
  },
  scope: {
    inScope: [
      "consensus and finality logic",
      "transaction lifecycle and replay protection",
      "mining proof-of-work and reward accounting",
      "signer and HSM key providers",
      "network admission and rate limiting",
    ],
    outOfScope: [
      "mainnet deployment",
      "production key material",
      "third-party service internals",
    ],
  },
  notes: "No secrets or private keys are included. Evidence is derived from repository state only.",
};

mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(bundle, null, 2) + "\n");
console.log(`audit bundle written: ${outPath}`);
console.log(JSON.stringify(bundle, null, 2));
