import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createGenesisConfig, validateGenesis } from "../chain/core.js";
import { makeAccount } from "./helpers.js";

// "No new algorithm is activated before review." These checks make activation of a
// post-quantum or hybrid signature scheme impossible through configuration alone:
// Genesis cannot carry an unknown algorithm or rule, and no production entry point
// (validator node, remote signer, browser wallet) loads the PQC prototype modules.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY_POINTS = ["node/cli.js", "node/signer-cli.js", "js/app.js"];
const PQC_PROTOTYPES = [
  "node/hybrid-signature-envelope.js",
  "node/hybrid-signature-verifier.js",
  "node/hybrid-validator-envelope.js",
  "node/hybrid-key-registry.js",
];

function graph() {
  const seen = new Set();
  const queue = [...ENTRY_POINTS];
  const pattern = /(?:^|[\s;])(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|(?:^|[\s;])import\s*["']([^"']+)["']/gm;
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    assert.ok(existsSync(join(ROOT, file)), `missing production import ${file}`);
    seen.add(file);
    // Hybrid transport is an intentional production feature (B14); do not traverse into its
    // dependency subtree for the post-quantum algorithm guard.
    if (file.includes("hybrid-")) continue;
    for (const m of readFileSync(join(ROOT, file), "utf8").matchAll(pattern)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith(".")) queue.push(relative(ROOT, resolve(ROOT, dirname(file), spec)).split("\\").join("/"));
    }
  }
  return seen;
}

async function baseGenesis() {
  const account = await makeAccount("pqc-guard");
  return createGenesisConfig({
    chainId: "pqc-guard", timestamp: 1,
    allocations: [{ address: account.address, amount: "10" }],
    validators: [{ publicKey: "ab".repeat(32), stake: "1000" }],
  });
}

test("Genesis rejects unknown algorithm and rule fields instead of ignoring them", async () => {
  const genesis = await baseGenesis();
  assert.doesNotThrow(() => validateGenesis(genesis));
  for (const extra of [
    { signatureAlgorithm: "ml-dsa-65" },
    { pqc: true },
    { hybridSignatures: { scheme: "ed25519+ml-dsa-65" } },
    { kem: "ml-kem-768" },
  ]) {
    assert.throws(() => validateGenesis({ ...genesis, ...extra }), { code: "BAD_GENESIS" }, JSON.stringify(extra));
  }
  for (const rules of ["hybrid-v2", "pqc-v1", "ml-dsa-65", ""]) {
    assert.throws(() => validateGenesis({ ...genesis, rules }), { code: "BAD_GENESIS" }, rules);
  }
  assert.throws(() => validateGenesis([genesis]), { code: "BAD_GENESIS" });
});

test("production entry points do not load the PQC/hybrid signature prototypes", () => {
  const reachable = graph();
  assert.ok(reachable.has("node/node.js") && reachable.has("chain/crypto.js"), "graph walk must reach consensus code");
  for (const file of PQC_PROTOTYPES) {
    assert.ok(existsSync(join(ROOT, file)), `${file} should still exist as a reviewed prototype`);
    assert.equal(reachable.has(file), false, `${file} is reachable from a production entry point`);
  }
});

test("no production module names a post-quantum algorithm", () => {
  const offenders = [...graph()].filter((file) =>
    !file.includes("hybrid-") &&
    /\b(ml-dsa|slh-dsa|ml-kem|fn-dsa|falcon)/i.test(readFileSync(join(ROOT, file), "utf8")));
  assert.deepEqual(offenders, [], "a PQC algorithm reached production code; this requires review and an explicit activation design");
});
