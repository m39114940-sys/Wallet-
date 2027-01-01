#!/usr/bin/env node
// Inspect or recover the node's durable JSON stores (B131).
//
//   node scripts/store-recovery.mjs --data-dir ./data
//   node scripts/store-recovery.mjs --data-dir ./data --dry-run --json
//
// Exit codes: 0 healthy or recovered, 1 a required store is unrecoverable,
// 2 bad arguments.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  createStoreRecovery,
  formatStoreRecoveryReport,
  nodeStoreDefinitions,
  StoreRecoveryError,
} from "../node/store-recovery.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--data-dir") args.dataDir = value();
    else if (item === "--quarantine-dir") args.quarantineDir = value();
    else if (item === "--now") args.now = value();
    else if (item === "--dry-run") args.dryRun = true;
    else if (item === "--json") args.json = true;
    else throw new Error(`unknown option: ${item}`);
  }
  if (!args.dataDir) throw new Error("--data-dir is required");
  if (args.now !== undefined) {
    const parsed = Number(args.now);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("--now must be a non-negative integer");
    args.now = parsed;
  }
  return args;
}

function fail(args, code, message, exitCode) {
  if (args?.json) console.log(JSON.stringify({ ok: false, code, message }));
  else console.error(`store-recovery: FAIL ${code}: ${message}`);
  process.exit(exitCode);
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`store-recovery: ${error.message}`);
    process.exit(2);
    return;
  }

  const dataDir = resolve(args.dataDir);
  let isDir = false;
  try {
    isDir = existsSync(dataDir) && statSync(dataDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    fail(args, "STORE_RECOVERY_DATA_DIR_INVALID", "data directory does not exist or is not a directory", 2);
    return;
  }

  const fixedNow = args.now;
  let recovery;
  try {
    recovery = createStoreRecovery({
      dataDir,
      stores: nodeStoreDefinitions({ dataDir }),
      quarantineDir: args.quarantineDir ? resolve(args.quarantineDir) : undefined,
      dryRun: args.dryRun === true,
      now: fixedNow === undefined ? () => Date.now() : () => fixedNow,
    });
  } catch (error) {
    if (error instanceof StoreRecoveryError) {
      fail(args, error.code, error.message, 2);
      return;
    }
    throw error;
  }

  let report;
  try {
    report = recovery.recover();
  } catch (error) {
    fail(args, error?.code ?? "STORE_RECOVERY_FAILED", error?.message ?? String(error), 1);
    return;
  }

  if (args.json) {
    console.log(JSON.stringify(report));
  } else {
    console.log(formatStoreRecoveryReport(report));
    for (const entry of report.stores) {
      let line = `  ${entry.store}: status=${entry.status} action=${entry.action} classification=${entry.classification}`;
      if (entry.quarantinePath) line += ` quarantine=${entry.quarantinePath}`;
      if (entry.restoredFrom) line += ` restoredFrom=${entry.restoredFrom}`;
      if (entry.errorCode) line += ` code=${entry.errorCode}`;
      console.log(line);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

try {
  main();
} catch (error) {
  console.error(`store-recovery: ERROR ${error?.code ?? ""} ${error?.message ?? String(error)}`.trim());
  process.exit(1);
}
