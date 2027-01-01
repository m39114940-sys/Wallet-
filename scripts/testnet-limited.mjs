#!/usr/bin/env node
// One command to run the limited testnet and leave evidence behind (B125).
//
//   node scripts/testnet-limited.mjs --chain-id snn-testnet-limited --name "limited testnet" \
//     --validators 4 --round-ms 500 --out ./testnet-run --evidence ./evidence
//
// Exits 0 only when every step of the run passed. Exits 2 when preflight refuses
// the configuration (mainnet id, bad validator count, economics on).
import { runLimitedTestnet } from "../node/limited-testnet-runbook.js";

function parseArgs(argv) {
  const args = { validators: 4, roundMs: 500 };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--chain-id") args.chainId = value();
    else if (item === "--name") args.networkName = value();
    else if (item === "--validators") args.validators = Number(value());
    else if (item === "--round-ms") args.roundMs = Number(value());
    else if (item === "--out") args.outDir = value();
    else if (item === "--evidence") args.evidenceDir = value();
    else if (item === "--economics") args.economicsEnabled = true;
    else if (item === "--allow-economics") args.allowEconomics = true;
    else if (item === "--keep-artifacts") args.keepArtifacts = true;
    else if (item === "--real-time") args.fast = false;
    else throw new Error(`unknown option: ${item}`);
  }
  return args;
}

const main = async () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`testnet-limited: ${err.message}`);
    process.exit(2);
    return;
  }
  try {
    const result = await runLimitedTestnet({ ...args, log: (line) => console.log(line) });
    console.log(`limited testnet PASS; ${result.stepCount} steps; evidence ${result.evidence}`);
    process.exit(0);
  } catch (err) {
    const details = err?.details ? ` ${JSON.stringify(err.details)}` : "";
    console.error(`limited testnet FAIL (${err?.code ?? "UNKNOWN"}): ${err?.message ?? String(err)}${details}`);
    process.exit(err?.code === "RUNBOOK_PREFLIGHT_FAILED" ? 2 : 1);
  }
};

main();
