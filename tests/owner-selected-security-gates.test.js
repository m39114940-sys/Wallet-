import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("owner-selected security scope is recorded without authorizing activation", () => {
  const decisions = read("../docs/owner-decisions.md");
  const scope = read("../docs/security/2026-12-19-owner-selected-security-scope.md");
  assert.match(decisions, /الخيار C/);
  assert.match(decisions, /Hybrid/);
  assert.match(decisions, /Testnet فقط/);
  assert.match(scope, /No consensus, Genesis, or Mainnet economics activation/);
  assert.match(scope, /not authorized/i);
});

test("VRF option C remains a design gate and current consensus remains deterministic", () => {
  const gate = read("../docs/vrf-proposer-safety-gate.md");
  const consensus = read("../chain/consensus.js");
  assert.match(gate, /option C/i);
  assert.match(gate, /NOT IMPLEMENTED \/ NOT ACTIVE/);
  assert.doesNotMatch(consensus, /from\s+["'][^"']*vrf(?:\.js)?["']/);
  assert.match(consensus, /proposerFor\(this\.vset\.weights/);
});

test("hybrid checkpoint policy requires both independent trust domains and stays inactive", () => {
  const design = read("../docs/security/trusted-snapshot-pruning-design.md");
  assert.match(design, /both domains/i);
  assert.match(design, /fail closed/i);
  assert.match(design, /does not activate snapshot import/i);
  assert.match(design, /not implemented/i);
});

test("wallet scope remains Testnet-only and the public API stays narrow", () => {
  const app = read("../js/app.js");
  const api = read("../node/wallet-api.js");
  assert.match(app, /const TESTNET_CHAIN_ID = "snn-testnet"/);
  assert.match(api, /route === "\/status"/);
  assert.match(api, /route === "\/account"/);
  assert.match(api, /route === "\/history"/);
  assert.match(api, /route === "\/tx"/);
  assert.doesNotMatch(api, /route === "\/(?:withdraw|payment|card|bank)"/);
});
