// Cross-platform test entry point.
//
// `node --test tests/*.test.js` works on POSIX shells, but Windows runners do
// not expand the glob (the shell passes it through literally), and directory
// arguments are not handled the same way on every Node release. This script
// expands the pattern itself and then hands an explicit file list to the Node
// test runner, so the same command works on Linux and Windows, Node 20 and 22.
//
// Sharding (CI parallelism):
//   node scripts/run-tests.mjs --shard 0/4
//   TEST_SHARD=0/4 node scripts/run-tests.mjs
//   SHARD_INDEX=0 SHARD_TOTAL=4 node scripts/run-tests.mjs
// A shard selects files by their sorted index modulo the shard total, so the
// partition is deterministic and reproducible on every runner. Every test file
// belongs to exactly one shard; the union of all shards is the full suite.
//
// Useful flags:
//   --list            print shard counts and exit
//   --list-files      print the selected file list and exit
//   --verify          verify that 1..N shards partition the full suite exactly
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const TESTS_DIR = "tests";
const SUFFIX = ".test.js";

function collect(directory) {
  const found = [];
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    console.error(`cannot read ${directory}/: ${error.message}`);
    process.exit(1);
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...collect(path));
    else if (entry.isFile() && entry.name.endsWith(SUFFIX)) found.push(path);
  }
  return found;
}

const files = collect(TESTS_DIR).sort();

if (files.length === 0) {
  console.error(`no ${SUFFIX} files found in ${TESTS_DIR}/`);
  process.exit(1);
}

// --- parse shard selection ---
const argv = process.argv.slice(2);
let shardSpec = process.env.TEST_SHARD || process.env.SHARD || null;
let list = false;
let listFiles = false;
let verify = false;
let shardIndexArg = process.env.SHARD_INDEX;
let shardTotalArg = process.env.SHARD_TOTAL;

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--list" || a === "--list-shards") { list = true; continue; }
  if (a === "--list-files") { listFiles = true; continue; }
  if (a === "--verify") { verify = true; continue; }
  if (a === "--shard") { shardSpec = argv[++i]; continue; }
  if (a.startsWith("--shard=")) { shardSpec = a.slice("--shard=".length); continue; }
  if (a === "--shard-index") { shardIndexArg = argv[++i]; continue; }
  if (a.startsWith("--shard-index=")) { shardIndexArg = a.slice("--shard-index=".length); continue; }
  if (a === "--shard-total") { shardTotalArg = argv[++i]; continue; }
  if (a.startsWith("--shard-total=")) { shardTotalArg = a.slice("--shard-total=".length); continue; }
}

let shardIndex = null;
let shardTotal = null;

if (shardIndexArg !== undefined && shardTotalArg !== undefined) {
  shardIndex = Number(shardIndexArg);
  shardTotal = Number(shardTotalArg);
} else if (shardSpec) {
  const parts = String(shardSpec).split("/");
  if (parts.length !== 2) {
    console.error(`invalid shard spec "${shardSpec}" (expected i/N)`);
    process.exit(2);
  }
  shardIndex = Number(parts[0]);
  shardTotal = Number(parts[1]);
}

let sharding = false;
if (shardIndex !== null || shardTotal !== null) {
  if (!Number.isInteger(shardIndex) || !Number.isInteger(shardTotal) ||
      shardTotal < 1 || shardIndex < 0 || shardIndex >= shardTotal) {
    console.error(`invalid shard ${shardIndex}/${shardTotal}`);
    process.exit(2);
  }
  sharding = true;
}

if (verify) {
  const n = shardTotal && shardTotal > 0 ? shardTotal : 4;
  const seen = new Set();
  let total = 0;
  for (let s = 0; s < n; s++) {
    const part = files.filter((_, idx) => idx % n === s);
    total += part.length;
    for (const f of part) {
      if (seen.has(f)) { console.error(`DUPLICATE across shards: ${f}`); process.exit(1); }
      seen.add(f);
    }
  }
  if (total !== files.length || seen.size !== files.length) {
    console.error(`partition mismatch: ${seen.size}/${files.length}`);
    process.exit(1);
  }
  console.log(`verify ok: ${n} shards, ${files.length} files, no duplicates, full coverage`);
  process.exit(0);
}

if (list) {
  const n = sharding ? shardTotal : 4;
  for (let s = 0; s < n; s++) {
    const part = files.filter((_, idx) => idx % n === s);
    console.log(`shard ${s}/${n}: ${part.length} files`);
  }
  console.log(`total: ${files.length} files`);
  process.exit(0);
}

let selected = files;
if (sharding) {
  selected = files.filter((_, idx) => idx % shardTotal === shardIndex);
  console.error(`shard ${shardIndex}/${shardTotal}: ${selected.length} of ${files.length} files`);
}

if (listFiles) {
  for (const f of selected) console.log(f);
  process.exit(0);
}

const args = ["--test", "--test-concurrency=1", ...selected];
const result = spawnSync(process.execPath, args, { stdio: "inherit" });

if (result.error) {
  console.error(`failed to start the test runner: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);
