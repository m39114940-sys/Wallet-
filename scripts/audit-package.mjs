#!/usr/bin/env node
// Build or verify an independent audit handoff package (B126).
//
//   node scripts/audit-package.mjs build --root . --out evidence/audit-package.json \
//     --markdown docs/audit-handoff.md --version 1.0.0-rc2 --commit <sha> \
//     --check "test=success" --check "hybrid-crypto=success"
//   node scripts/audit-package.mjs verify --package evidence/audit-package.json --root .
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AuditPackageError, buildAuditPackage, renderAuditHandoffMarkdown, verifyAuditPackage,
} from "../node/audit-package.js";

function parseArgs(argv) {
  const command = argv[0];
  const args = { checks: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--root") args.root = value();
    else if (item === "--out") args.out = value();
    else if (item === "--package") args.pkg = value();
    else if (item === "--markdown") args.markdown = value();
    else if (item === "--version") args.version = value();
    else if (item === "--commit") args.commit = value();
    else if (item === "--check") {
      const raw = value();
      const index = raw.indexOf("=");
      if (index <= 0) throw new Error("--check must look like name=conclusion");
      args.checks.push({ name: raw.slice(0, index), conclusion: raw.slice(index + 1) });
    } else if (item === "--note") args.notes = [...(args.notes ?? []), value()];
    else throw new Error(`unknown option: ${item}`);
  }
  if (command !== "build" && command !== "verify") throw new Error("command must be build or verify");
  return { command, args };
}

function gitHead(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

const main = () => {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`audit-package: ${err.message}`);
    process.exit(2);
    return;
  }
  const { command, args } = parsed;
  const root = resolve(args.root ?? process.cwd());
  try {
    if (command === "build") {
      if (!args.out) throw new Error("--out is required");
      const pkg = buildAuditPackage({
        root,
        version: args.version ?? null,
        commit: args.commit ?? gitHead(root),
        checks: args.checks,
        scope: args.notes ?? null,
      });
      mkdirSync(dirname(resolve(args.out)), { recursive: true });
      writeFileSync(resolve(args.out), `${JSON.stringify(pkg, null, 2)}\n`);
      if (args.markdown) {
        const handoffNotes = {
          inScope: [
            "consensus and finality rules, signed message formats and replay protection",
            "key handling: HSM path, signer journal, startup reconciliation",
            "transaction lifecycle, storage durability, crash recovery",
            "fee bounds, burn and reward split as configured in this release",
            "P2P mining share transport and phone mining limits",
            "backup, restore and monitoring paths added in 1.0.0-rc1",
          ],
          outOfScope: [
            "Mainnet activation (not proposed)",
            "shielded/private transactions (frozen by owner)",
            "the Go witness and PostgreSQL deployment (separate review needed)",
          ],
          notChecked: [
            "real PKCS#11 hardware token ceremony",
            "independent cryptographic proof for the hybrid suite",
            "long soak beyond the documented stress runs",
            "Android real-device behaviour",
          ],
          openRisks: [
            "owner decisions listed in docs/MAINNET-DECISION.md are still pending",
            "the external audit itself has not happened",
          ],
        };
        mkdirSync(dirname(resolve(args.markdown)), { recursive: true });
        writeFileSync(resolve(args.markdown), renderAuditHandoffMarkdown(pkg, handoffNotes));
      }
      console.log(JSON.stringify({
        ok: true, out: args.out, productionFileCount: pkg.productionFileCount,
        tests: pkg.tests.count, docs: pkg.docs.count, packageDigest: pkg.packageDigest,
      }));
      return;
    }
    if (!args.pkg) throw new Error("--package is required");
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(resolve(args.pkg), "utf8"));
    } catch (err) {
      throw new AuditPackageError("AUDIT_PACKAGE_INVALID", `cannot read package: ${err?.message ?? String(err)}`);
    }
    const result = verifyAuditPackage(pkg, { root });
    console.log(JSON.stringify({ ok: result.ok, productionFileCount: result.productionFileCount, mismatches: result.mismatches }));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.error(`audit-package: ${err?.code ?? "ERROR"}: ${err?.message ?? String(err)}`);
    process.exit(1);
  }
};

main();
