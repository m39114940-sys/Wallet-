// Cross-platform test entry point.
//
// `node --test tests/*.test.js` works on POSIX shells, but Windows runners do
// not expand the glob (the shell passes it through literally), and directory
// arguments are not handled the same way on every Node release. This script
// expands the pattern itself and then hands an explicit file list to the Node
// test runner, so the same command works on Linux and Windows, Node 20 and 22.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const TESTS_DIR = "tests";
const SUFFIX = ".test.js";

let entries;
try {
  entries = readdirSync(TESTS_DIR, { withFileTypes: true });
} catch (error) {
  console.error(`cannot read ${TESTS_DIR}/: ${error.message}`);
  process.exit(1);
}

const files = entries
  .filter((entry) => entry.isFile() && entry.name.endsWith(SUFFIX))
  .map((entry) => join(TESTS_DIR, entry.name))
  .sort();

if (files.length === 0) {
  console.error(`no ${SUFFIX} files found in ${TESTS_DIR}/`);
  process.exit(1);
}

const args = ["--test", "--test-concurrency=1", ...files];
const result = spawnSync(process.execPath, args, { stdio: "inherit" });

if (result.error) {
  console.error(`failed to start the test runner: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);
