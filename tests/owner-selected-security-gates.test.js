import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("owner-selected VRF, checkpoint and wallet security gates remain documented and inactive", () => {
  const decisions = read("../docs/owner-decisions.md");
  const scope = read("../docs/security/2026-12-19-owner-selected-security-scope.md");
  const gate = read("../docs/vrf-proposer-safety-gate.md");
  const consensus = read("../chain/consensus.js");
  const checkpoint = read("../docs/security/trusted-snapshot-pruning-design.md");
  const app = read("../js/app.js");
  const api = read("../node/wallet-api.js");

  // Owner choices are recorded as design scope, not activation approval.
  assert.match(decisions, /الخيار C/);
  assert.match(decisions, /Hybrid/);
  assert.match(decisions, /Testnet فقط/);
  assert.match(scope, /No consensus, Genesis, or Mainnet economics activation/);
  assert.match(scope, /not authorized/i);

  // Current consensus stays deterministic; VRF remains an inactive design gate.
  assert.match(gate, /option C/i);
  assert.match(gate, /NOT IMPLEMENTED \/ NOT ACTIVE/);
  assert.doesNotMatch(consensus, /from\s+["'][^"']*vrf(?:\.js)?["']/);
  assert.match(consensus, /proposerFor\(this\.vset\.weights/);

  // Hybrid trust requires both domains and cannot activate snapshot import.
  assert.match(checkpoint, /both domains/i);
  assert.match(checkpoint, /fail closed/i);
  assert.match(checkpoint, /does not activate snapshot import/i);
  assert.match(checkpoint, /not implemented/i);

  // Browser wallet remains Testnet-only and exposes only the narrow API routes.
  assert.match(app, /const TESTNET_CHAIN_ID = "snn-testnet"/);
  for (const route of ["/status", "/account", "/history", "/tx"]) {
    assert.ok(api.includes(`route === "${route}"`), `missing approved route ${route}`);
  }
  assert.doesNotMatch(api, /route === "\/(?:withdraw|payment|card|bank)"/);
});
