#!/usr/bin/env node
// Inspect bans and scores in the peer reputation store, or unban one peer id (B130).
//
//   node scripts/peer-reputation.mjs --store ./data/peer-reputation.json
//   node scripts/peer-reputation.mjs --store ./data/peer-reputation.json --unban <peerId>
//
// Exit codes: 0 ok, 1 store or peer error, 2 bad arguments.
import { resolve } from "node:path";
import { createPeerReputationLedger } from "../node/peer-reputation.js";

const MAX_LIST = 100;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${item}`);
      return next;
    };
    if (item === "--store") args.store = value();
    else if (item === "--unban") args.unban = value();
    else if (item === "--now") args.now = value();
    else if (item === "--json") args.json = true;
    else throw new Error(`unknown option: ${item}`);
  }
  if (!args.store) throw new Error("--store is required");
  if (args.now !== undefined) {
    const parsed = Number(args.now);
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("--now must be a non-negative integer");
    args.now = parsed;
  }
  return args;
}

function fail(args, code, message, exitCode = 1) {
  if (args?.json) console.log(JSON.stringify({ ok: false, code, message }));
  else console.error(`peer-reputation: FAIL ${code}: ${message}`);
  process.exit(exitCode);
}

const main = () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`peer-reputation: ${err.message}`);
    process.exit(2);
    return;
  }

  const fixedNow = args.now;
  const ledger = createPeerReputationLedger({
    store: resolve(args.store),
    now: fixedNow === undefined ? () => Date.now() : () => fixedNow,
  });

  try {
    ledger.load();
  } catch (err) {
    fail(args, err?.code ?? "PEER_REPUTATION_STORE_READ_FAILED", err?.message ?? String(err));
    return;
  }

  const now = fixedNow === undefined ? Date.now() : fixedNow;

  if (args.unban !== undefined) {
    const result = ledger.unban(args.unban, now);
    if (!result.ok) {
      fail(args, result.code ?? "PEER_UNBAN_FAILED", "peer id is invalid");
      return;
    }
    if (!result.removed) {
      fail(args, "PEER_NOT_TRACKED", "peer id is not in the reputation store");
      return;
    }
    const stats = ledger.stats(now);
    if (args.json) {
      console.log(JSON.stringify({ ok: true, unban: result, stats }));
    } else {
      console.log(`peer-reputation: unbanned ${result.peerId}`);
      console.log(`peer-reputation: tracked=${stats.tracked} banned=${stats.banned}`);
    }
    process.exit(0);
    return;
  }

  const stats = ledger.stats(now);
  const bans = ledger.bans(now).slice(0, MAX_LIST);
  const scores = ledger.snapshot(now).slice(0, MAX_LIST);
  if (args.json) {
    console.log(JSON.stringify({ ok: true, stats, bans, scores }));
  } else {
    console.log(`peer-reputation: tracked=${stats.tracked} warned=${stats.warned} temporaryBans=${stats.temporaryBans} hardBans=${stats.hardBans} banned=${stats.banned} offenses=${stats.totalOffenses}`);
    for (const ban of bans) {
      const until = ban.permanent ? "permanent" : new Date(ban.bannedUntil).toISOString();
      console.log(`  ban ${ban.peerId} level=${ban.level} until=${until} score=${ban.score}`);
    }
    for (const row of scores) {
      const bansText = row.banned ? ` banned=${row.banLevel}` : "";
      console.log(`  score ${row.peerId} score=${row.score} warned=${row.warned}${bansText}`);
    }
  }
  process.exit(0);
};

try {
  main();
} catch (err) {
  console.error(`peer-reputation: ERROR ${err?.code ?? ""} ${err?.message ?? String(err)}`.trim());
  process.exit(1);
}
