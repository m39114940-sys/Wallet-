#!/usr/bin/env node
// Durable backup and restore for node data (B125).
//
//   node scripts/backup-node.mjs create  --backup-dir ./backups --keep 5 --max-age-days 7 \
//     --file ./data/chain.json --file ./data/validator-signer-journal.json
//   node scripts/backup-node.mjs list    --backup-dir ./backups
//   node scripts/backup-node.mjs verify  --backup-dir ./backups --id backup-20270101T010000000Z
//   node scripts/backup-node.mjs restore --backup-dir ./backups --id <id> --target ./restore --overwrite
//   node scripts/backup-node.mjs prune   --backup-dir ./backups --keep 5 --max-age-days 7
import {
  createBackup, listBackups, pruneBackups, restoreBackup, verifyBackup,
} from "../node/backup-retention.js";

const DAY_MS = 24 * 60 * 60 * 1000;

function parseArgs(argv) {
  const command = argv[0];
  const args = { files: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--backup-dir") args.backupDir = value();
    else if (item === "--id") args.id = value();
    else if (item === "--target") args.targetDir = value();
    else if (item === "--file") args.files.push(value());
    else if (item === "--keep") args.keepCount = Number(value());
    else if (item === "--max-age-days") args.maxAgeMs = Number(value()) * DAY_MS;
    else if (item === "--label") args.label = value();
    else if (item === "--overwrite") args.overwrite = true;
    else throw new Error(`unknown option: ${item}`);
  }
  if (!args.backupDir) throw new Error("--backup-dir is required");
  return { command, args };
}

const main = () => {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`backup-node: ${err.message}`);
    process.exit(2);
    return;
  }
  const { command, args } = parsed;
  try {
    if (command === "create") {
      const result = createBackup(args);
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (command === "list") {
      console.log(JSON.stringify(listBackups(args.backupDir).map((backup) => ({
        id: backup.id, createdAt: backup.createdAt, files: backup.manifest.files.length,
      })), null, 2));
      return;
    }
    if (command === "verify") {
      const result = verifyBackup(args.backupDir, args.id);
      console.log(JSON.stringify({ ok: result.ok, id: result.id, mismatches: result.mismatches }, null, 2));
      if (!result.ok) process.exit(1);
      return;
    }
    if (command === "restore") {
      console.log(JSON.stringify(restoreBackup(args), null, 2));
      return;
    }
    if (command === "prune") {
      console.log(JSON.stringify(pruneBackups(args.backupDir, args), null, 2));
      return;
    }
    throw new Error("command must be one of create, list, verify, restore, prune");
  } catch (err) {
    console.error(`backup-node: ${err?.code ?? "ERROR"}: ${err?.message ?? String(err)}`);
    process.exit(1);
  }
};

main();
