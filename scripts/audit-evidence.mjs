#!/usr/bin/env node
// Regenerates (with --regenerate) and checks all Stage 9 evidence files.
// Prints a pass/fail table. Exit 0 iff all pass.
import { existsSync, readFileSync } from "node:fs";
import { execSync } from "node:child_process";

const REGEN = process.argv.includes("--regenerate");
const HEAD = execSync("git rev-parse HEAD").toString().trim();

const checks = [];
function record(name, pass, detail = "") { checks.push({ name, pass, detail }); }

const evidenceFiles = [
  { path: "docs/evidence/stage9-testnet-drill.json", required: ["pass", "assertions", "heights", "commit"] },
  { path: "docs/evidence/stage9-bench.json", required: ["metrics", "bounds", "commit"] },
];

if (REGEN) {
  console.log("Regenerating drill evidence...");
  const { runDrill } = await import("./drill-testnet.mjs");
  await runDrill({ writeEvidence: true });
  console.log("Regenerating bench evidence...");
  const { runBench } = await import("./bench.mjs");
  await runBench({ writeEvidence: true });
}

for (const ef of evidenceFiles) {
  if (!existsSync(ef.path)) { record(ef.path, false, "missing"); continue; }
  let json;
  try { json = JSON.parse(readFileSync(ef.path, "utf8")); }
  catch (e) { record(ef.path, false, "invalid json"); continue; }
  const missing = ef.required.filter((k) => !(k in json));
  if (missing.length) { record(ef.path, false, "missing fields: " + missing.join(",")); continue; }
  if (json.commit && json.commit !== HEAD) { record(ef.path, false, `stale commit ${json.commit} != ${HEAD}`); continue; }
  if (ef.path.includes("drill") && json.pass !== true) { record(ef.path, false, "drill did not pass"); continue; }
  record(ef.path, true, "ok");
}

console.log("\nEvidence audit:");
console.log("FILE".padEnd(46), "STATUS", "DETAIL");
for (const c of checks) {
  console.log(c.name.padEnd(46), (c.pass ? "PASS" : "FAIL"), c.detail);
}
const allPass = checks.every((c) => c.pass);
console.log("\n" + (allPass ? "ALL PASS" : "FAILURES PRESENT"));
if (!allPass) process.exitCode = 1;
