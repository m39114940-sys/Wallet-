#!/usr/bin/env node
// Build, write or verify a redacted node diagnostics bundle (B129).
//
//   node scripts/diagnostics.mjs --out ./evidence --log node.log --data ./data
//   node scripts/diagnostics.mjs --verify ./evidence/diagnostics-<stamp>.json
//
// Exit codes: 0 ok, 1 verification failed, 2 bad arguments.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  collectDiagnostics,
  readDiagnosticsBundle,
  renderDiagnosticsMarkdown,
  writeDiagnosticsBundle,
} from "../node/diagnostics-bundle.js";
import { runReleaseGate } from "../node/release-gate.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--out") args.out = value();
    else if (item === "--root") args.root = value();
    else if (item === "--log") args.log = value();
    else if (item === "--data") args.data = value();
    else if (item === "--verify") args.verify = value();
    else if (item === "--metrics") args.metrics = value();
    else if (item === "--health") args.health = value();
    else if (item === "--json") args.json = true;
    else throw new Error(`unknown option: ${item}`);
  }
  if (args.out && args.verify) throw new Error("use either --out or --verify");
  return args;
}

function toPosix(p) {
  return p.split(sep).join("/");
}

function readJsonFile(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function hashFile(path) {
  try {
    const data = readFileSync(path);
    if (data.length > 5 * 1024 * 1024) return { sha256: null, truncatedHash: true };
    return { sha256: createHash("sha256").update(data).digest("hex"), truncatedHash: false };
  } catch {
    return { sha256: null, unreadable: true };
  }
}

function dataInventory(dataDir) {
  const root = resolve(dataDir);
  if (!existsSync(root)) return null;
  const out = [];
  const stack = [root];
  while (stack.length > 0 && out.length < 2000) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile()) {
        const stat = statSync(path);
        const hashed = hashFile(path);
        out.push({
          path: toPosix(relative(root, path)),
          bytes: stat.size,
          modifiedAt: Math.round(stat.mtimeMs),
          sha256: hashed.sha256,
          truncatedHash: hashed.truncatedHash || undefined,
        });
      }
    }
  }
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

function readLogTail(path) {
  try {
    const raw = readFileSync(path, "utf8");
    const lines = raw.split(/\r?\n/);
    return lines.slice(-500).join("\n");
  } catch {
    return null;
  }
}

const main = () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`diagnostics: ${err.message}`);
    process.exit(2);
    return;
  }

  if (args.verify) {
    try {
      const bundle = readDiagnosticsBundle(resolve(args.verify));
      if (args.json) console.log(JSON.stringify({ ok: true, digest: bundle.digest, schema: bundle.schema }));
      else console.log(`diagnostics: OK ${bundle.digest}`);
      process.exit(0);
    } catch (err) {
      if (args.json) console.log(JSON.stringify({ ok: false, code: err?.code ?? "ERROR", message: err?.message ?? String(err) }));
      else console.error(`diagnostics: FAIL ${err?.code ?? "ERROR"}: ${err?.message ?? String(err)}`);
      process.exit(1);
      return;
    }
  }

  const root = resolve(args.root ?? process.cwd());
  const gate = runReleaseGate({ root });
  const metrics = args.metrics ? resolve(args.metrics) : null;
  const health = args.health ? resolve(args.health) : null;
  const bundle = collectDiagnostics({
    root,
    logText: args.log ? readLogTail(resolve(args.log)) ?? undefined : undefined,
    storage: args.data ? dataInventory(args.data) : undefined,
    metrics: metrics && existsSync(metrics) ? readJsonFile(metrics) ?? undefined : undefined,
    health: health && existsSync(health) ? readJsonFile(health) ?? undefined : undefined,
    releaseGate: { ok: gate.ok, checks: gate.checks },
  });

  const outDir = resolve(args.out ?? join(root, "evidence"));
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date(bundle.generatedAt).toISOString().replace(/[-:.]/g, "");
  const jsonPath = writeDiagnosticsBundle(join(outDir, `diagnostics-${stamp}.json`), bundle);
  const mdPath = join(outDir, `diagnostics-${stamp}.md`);
  writeFileSync(mdPath, renderDiagnosticsMarkdown(bundle));

  if (args.json) {
    console.log(JSON.stringify({ ok: true, digest: bundle.digest, json: jsonPath, markdown: mdPath, gate: gate.ok }));
  } else {
    console.log(`diagnostics: bundle written (${bundle.digest})`);
    console.log(`  json: ${jsonPath}`);
    console.log(`  markdown: ${mdPath}`);
    console.log(`  release gate: ${gate.ok ? "PASS" : "FAIL"}`);
  }
  process.exit(0);
};

try {
  main();
} catch (err) {
  console.error(`diagnostics: ERROR ${err?.code ?? ""} ${err?.message ?? String(err)}`.trim());
  process.exit(1);
}
