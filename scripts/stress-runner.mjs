import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const ci = process.argv.includes("--ci");
const rounds = ci
  ? { "tests/long-outage-load.test.js": 2, "tests/lossy.test.js": 1, "tests/hybrid-network.test.js": 1 }
  : { "tests/long-outage-load.test.js": 30, "tests/lossy.test.js": 15, "tests/hybrid-network.test.js": 15 };

const results = [];
for (const [file, count] of Object.entries(rounds)) {
  for (let i = 1; i <= count; i++) {
    const started = Date.now();
    const run = spawnSync(process.execPath, ["--test", "--test-concurrency=1", file], {
      stdio: "inherit",
      env: process.env,
    });
    const durationMs = Date.now() - started;
    const ok = run.status === 0;
    results.push({ file, round: i, pass: ok, exitCode: run.status, signal: run.signal, durationMs });
    console.log(`${file} round ${i}/${count}: ${ok ? "PASS" : "FAIL"} (${durationMs}ms)`);
    if (!ok) {
      console.error(`round failed; continuing to collect remaining results`);
    }
  }
}

const summary = {
  generatedAt: new Date().toISOString(),
  mode: ci ? "ci" : "full",
  totals: {
    runs: results.length,
    pass: results.filter((r) => r.pass).length,
    fail: results.filter((r) => !r.pass).length,
  },
  byFile: Object.keys(rounds).map((file) => ({
    file,
    rounds: rounds[file],
    pass: results.filter((r) => r.file === file && r.pass).length,
    fail: results.filter((r) => r.file === file && !r.pass).length,
    avgDurationMs: Math.round(
      results.filter((r) => r.file === file).reduce((sum, r) => sum + r.durationMs, 0) / rounds[file]
    ),
  })),
  results,
};
try {
  summary.commit = execFileSync("git", ["rev-parse", "HEAD"]).toString().trim();
} catch {}

mkdirSync("evidence", { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const evidencePath = join("evidence", `stress-runner-${stamp}.json`);
writeFileSync(evidencePath, JSON.stringify(summary, null, 2) + "\n");

console.log("\n=== stress runner summary ===");
console.log(`mode=${summary.mode} runs=${summary.totals.runs} pass=${summary.totals.pass} fail=${summary.totals.fail}`);
for (const item of summary.byFile) {
  console.log(`${item.file}: pass=${item.pass} fail=${item.fail} avg=${item.avgDurationMs}ms`);
}
console.log(`evidence: ${evidencePath}`);
if (summary.totals.fail > 0) process.exitCode = 1;
