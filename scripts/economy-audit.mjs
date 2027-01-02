#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { auditEconomy, runEconomyAudit } from "../node/economy-audit.js";

export { auditEconomy, runEconomyAudit };

function parseArgs(argv) {
  const args = { file: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === "--json") args.json = true;
    else if (item === "--file" || item === "-f") args.file = argv[++i];
    else if (!item.startsWith("--") && args.file === null) args.file = item;
    else throw new Error(`unknown option: ${item}`);
  }
  return args;
}

function loadState(file) {
  if (!file) return {};
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(`state file not found: ${path}`);
  const raw = readFileSync(path, "utf8");
  return JSON.parse(raw);
}

export async function main(argv = process.argv.slice(2)) {
  let args;
  try { args = parseArgs(argv); }
  catch (err) { console.error(`economy-audit: ${err.message}`); process.exitCode = 2; return; }

  let state;
  try { state = loadState(args.file); }
  catch (err) { console.error(`economy-audit: ${err.message}`); process.exitCode = 2; return; }

  try {
    auditEconomy(state);
    if (args.json) console.log(JSON.stringify({ status: "PASS", violation: null }));
    else console.log("PASS");
    process.exitCode = 0;
  } catch (err) {
    const violation = err && err.code ? err.code : "ECON_AUDIT_FAILED";
    const message = err && err.message ? err.message : String(err);
    if (args.json) console.log(JSON.stringify({ status: "FAIL", violation, message, details: err?.details ?? {} }));
    else console.log(`FAIL ${violation}: ${message}`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) main();
