import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Issue #211 (acceptance item 6): the Witness prototype must not become active
// in the production validator or signer by configuration alone. These checks
// freeze the production boundary so wiring any Witness prototype, test-only
// authorization, or experimental ABCI application into a production entry point
// fails CI and requires an explicit, reviewed change to this file.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRODUCTION_ENTRY_POINTS = ["node/cli.js", "node/signer-cli.js"];

// The only Witness-related modules the production entry points may load today.
// Each is verification-only: it checks pinned trust-anchor material and never
// issues an authorization. Adding to this list is a security-review decision.
const ALLOWED_WITNESS_MODULES = new Set([
  "node/signer-witness-trust-anchor.js", // loads the pinned Witness trust anchor
  "node/signer-witness-record-proof.js", // verifies Witness record/commit proofs
  // Anti-rollback witness client (issue #206): pinned-mTLS HTTPS client that only
  // reads and compare-and-sets the external journal generation/digest and verifies
  // receipts. It issues no authorization; the reference service, HTTPS server and
  // test backends stay outside the production graph. Added with the signOne()/CLI
  // wiring and requires security review before any production signing.
  "node/signer-anti-rollback-witness.js",
  // Phase 1 P0 (issue #239): the composed Witness v2 signer runtime is now the
  // only v2 signing path reachable from the signer CLI (--witness-v2-module).
  // The runtime enforces durable startup evidence, durable replay refusal, and
  // the INTENT -> key -> RESULT pipeline. The signing gate is now also allow-listed
  // because B25 wires it into the production journal path (remote signer service),
  // so every signature passes the gate before it is written.
  "node/witness-v2-signing-gate.js",
  "node/witness-v2-signer-runtime.js",
  "node/witness-v2-signing-pipeline.js",
  "node/witness-v2-file-checkpoint-store.js",
  "node/witness-safe-record.js",
  // P0-B: local durable journal of this validator's own signing intents
  // ((height, round) per proposal/vote, appended and fsynced before signing).
  // It talks to no network, loads no remote material and issues no authorization;
  // it only refuses a slot at or below the recorded high-water mark, including
  // after a restart. Wired into ChainNode and chain/consensus.js as a fail-closed
  // safety fence; review required before any production signing.
  "node/witness-highwater-store.js",
]);

function staticImports(file) {
  const source = readFileSync(join(ROOT, file), "utf8");
  const specifiers = [];
  const pattern = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']/gm;
  for (const match of source.matchAll(pattern)) specifiers.push(match[1] ?? match[2]);
  return specifiers.filter((s) => s.startsWith("."))
    .map((s) => relative(ROOT, resolve(ROOT, dirname(file), s)).split("\\").join("/"));
}

function productionGraph() {
  const seen = new Set();
  const queue = [...PRODUCTION_ENTRY_POINTS];
  while (queue.length > 0) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    assert.ok(existsSync(join(ROOT, file)), `production import does not exist: ${file}`);
    seen.add(file);
    queue.push(...staticImports(file));
  }
  return seen;
}

test("production entry points never statically load Witness prototypes, tools, or tests", () => {
  const graph = productionGraph();
  assert.ok(graph.has("node/node.js"), "graph walk must reach the production node");
  assert.ok(graph.has("node/validator-signer-journal.js"), "graph walk must reach the signer journal");
  const forbidden = [...graph].filter((file) =>
    file.startsWith("tools/") || file.startsWith("tests/") || file.startsWith("witness/") ||
    (/witness/i.test(file) && !ALLOWED_WITNESS_MODULES.has(file)));
  assert.deepEqual(forbidden, [], "Witness prototype or test-scoped code reached a production entry point");
});

test("every node/ Witness module stays outside the production import graph unless allow-listed", () => {
  const graph = productionGraph();
  const witnessModules = readdirSync(join(ROOT, "node"))
    .filter((name) => name.endsWith(".js") && /witness/i.test(name))
    .map((name) => `node/${name}`);
  assert.ok(witnessModules.length > 1, "expected Witness modules under node/");
  for (const file of witnessModules) {
    if (ALLOWED_WITNESS_MODULES.has(file)) continue;
    assert.equal(graph.has(file), false, `${file} must not be reachable from production entry points`);
  }
});

test("production code has no dynamic import other than the signer's operator-supplied modules", () => {
  const allowed = new Map([["node/signer-cli.js", 3], ["node/remote-validator-signer-service.js", 1]]);
  for (const file of productionGraph()) {
    const count = (readFileSync(join(ROOT, file), "utf8").match(/\bimport\s*\(/g) ?? []).length;
    assert.equal(count, allowed.get(file) ?? 0, `${file}: unexpected dynamic import count`);
  }
});

test("the experimental Witness ABCI application is not selected by any non-test Go code", () => {
  const dir = join(ROOT, "witness");
  const offenders = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".go") || name.endsWith("_test.go")) continue;
    const source = readFileSync(join(dir, name), "utf8");
    if (/^package\s+main\b/m.test(source)) offenders.push(`${name}: package main`);
    if (name !== "abci_experimental.go" && /NewExperimentalABCIApplication|ExperimentalABCIApplication\s*\{/.test(source)) {
      offenders.push(`${name}: constructs ExperimentalABCIApplication`);
    }
  }
  assert.deepEqual(offenders, []);
  assert.match(readFileSync(join(dir, "abci_experimental.go"), "utf8"), /opt-in, disposable/);
});
