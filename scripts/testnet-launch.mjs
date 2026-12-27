#!/usr/bin/env node
// Limited testnet launcher: runs an in-process 4-7 validator network with smoke tests.
// Usage: node scripts/testnet-launch.mjs [--nodes 4] [--chain-id snn-testnet] [--fast]
import { runTestnetDryRun } from "../node/dryrun-testnet.js";

const args = process.argv.slice(2);
function get(k, d) { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; }
const nodes = Math.max(4, Math.min(7, Number(get("--nodes", "4"))));
const chainId = get("--chain-id", "snn-testnet");
const fast = args.includes("--fast");

const main = async () => {
  console.log(`[testnet] launching ${nodes} validators (chainId=${chainId}, fast=${fast})`);
  const report = await runTestnetDryRun({ fast, chainId, nodes, validatorCount: nodes, roundMs: fast ? 500 : 1000 });
  const ok = report.ok && (report.steps || []).every((s) => s.ok);
  console.log(`[testnet] ${ok ? "PASS" : "FAIL"} steps=${(report.steps || []).length}`);
  if (!ok) process.exitCode = 1;
};
main().catch((err) => { console.error(err); process.exit(1); });
