#!/usr/bin/env node
import { resolve } from "node:path";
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
    if (item === "--evidence") args.evidenceDir = value();
    else if (item === "--json") args.json = true;
    else if (item === "--root") args.root = value();
    else throw new Error(`unknown option: ${item}`);
  }
  return args;
}

const main = async () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`release-gate: ${err.message}`);
    process.exit(2);
    return;
  }
  const root = resolve(args.root ?? process.cwd());
  const options = { root };
  if (args.evidenceDir) options.evidenceDir = args.evidenceDir;
  if (args.json) options.json = true;
  try {
    const report = runReleaseGate(options);
    if (args.json) {
      console.log(JSON.stringify(report));
    } else {
      for (const check of report.checks) {
        console.log(`${check.ok ? "PASS" : "FAIL"} ${check.name}: ${check.detail}`);
      }
      console.log(`release-gate: ${report.ok ? "PASS" : "FAIL"}`);
      if (report.evidence) console.log(`evidence: ${report.evidence}`);
      if (report.markdown) console.log(`markdown: ${report.markdown}`);
    }
    process.exit(report.ok ? 0 : 1);
  } catch (err) {
    console.error(`release-gate: ${err?.code ?? "ERROR"}: ${err?.message ?? String(err)}`);
    process.exit(1);
  }
};

main();
