#!/usr/bin/env node
// Run the operational drills and write evidence (B127).
//
//   node scripts/drills.mjs --evidence ./evidence
//
// Exits 0 only when every drill passed. This does not replace a human rehearsal
// of the runbooks and does not touch a real HSM or Mainnet.
import { runDrills } from "../node/operational-drills.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--evidence") args.evidenceDir = value();
    else if (item === "--skip-testnet") args.drills = "skip-testnet";
    else throw new Error(`unknown option: ${item}`);
  }
  return args;
}

const main = async () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`drills: ${err.message}`);
    process.exit(2);
    return;
  }
  const options = { evidenceDir: args.evidenceDir, log: (line) => console.log(line) };
  if (args.drills === "skip-testnet") {
    const { drillBackupRestore, drillMetricsAuth, drillHsmFailClosed } = await import("../node/operational-drills.js");
    options.drills = [
      { name: "backup-restore", fn: () => drillBackupRestore({}) },
      { name: "metrics-auth", fn: () => drillMetricsAuth() },
      { name: "hsm-fail-closed", fn: () => drillHsmFailClosed() },
    ];
  }
  try {
    const report = await runDrills(options);
    console.log(JSON.stringify({ ok: report.ok, failed: report.failed, evidence: report.evidence }));
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(`drills: ${err?.code ?? "ERROR"}: ${err?.message ?? String(err)}`);
    process.exit(1);
  }
};

main();
