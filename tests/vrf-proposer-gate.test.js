// Regression tests for the VRF proposer safety gate (review item 14, docs/vrf-proposer-safety-gate.md).
// They check that the VRF module is NOT wired into consensus, that the current proposer rule is unchanged
// for Testnet, and that no proposerSelection field is accepted. They do not implement VRF selection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { proposerFor } from "../chain/weights.js";

const ROOT = process.cwd();

function sourceFiles(dir) {
  const found = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const path = join(ROOT, dir, name);
    if (statSync(path).isDirectory()) found.push(...sourceFiles(join(dir, name)));
    else if (name.endsWith(".js")) found.push(join(dir, name));
  }
  return found;
}

const SOURCES = [...sourceFiles("chain"), ...sourceFiles("node"), ...sourceFiles("evm"), ...sourceFiles("econ")];

test("consensus does not import the VRF module", () => {
  const consensus = readFileSync(join(ROOT, "chain/consensus.js"), "utf8");
  assert.doesNotMatch(consensus, /from\s+["'][^"']*vrf(\.js)?["']/);
  assert.doesNotMatch(consensus, /vrfProve|vrfVerify|vrfPublicKey/);
});

test("no runtime module references a proposerSelection rule", () => {
  for (const file of SOURCES) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.doesNotMatch(text, /proposerSelection/, `${file} mentions proposerSelection`);
  }
});

test("the proposer rule still uses the deterministic selector", () => {
  const consensus = readFileSync(join(ROOT, "chain/consensus.js"), "utf8");
  assert.match(consensus, /proposerFor\(this\.vset\.weights/);
});

// Pinned outputs of the current Testnet rule. If these change, Testnet consensus has changed.
test("current Testnet proposer outputs are pinned", () => {
  const weights = new Map([
    ["val-a", 3n],
    ["val-b", 2n],
    ["val-c", 2n],
    ["val-d", 1n],
  ]);
  const got = [];
  for (let h = 1; h <= 3; h++) for (let r = 0; r < 3; r++) got.push(`${h}/${r}=${proposerFor(weights, h, r)}`);
  assert.equal(
    got.join(" "),
    "1/0=val-c 1/1=val-d 1/2=val-a 2/0=val-c 2/1=val-d 2/2=val-b 3/0=val-b 3/1=val-a 3/2=val-a",
  );
});

test("proposer is always a known validator and the same for the same inputs", () => {
  const weights = new Map([
    ["x", 5n],
    ["y", 1n],
  ]);
  for (let h = 1; h < 50; h++) {
    const first = proposerFor(weights, h, 0);
    assert.ok(weights.has(first));
    assert.equal(proposerFor(weights, h, 0), first);
  }
});
