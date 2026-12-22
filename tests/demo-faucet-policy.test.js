import { test } from "node:test";
import assert from "node:assert/strict";
import { demoFaucetEnabled, DEMO_FAUCET_QUERY_PARAM } from "../js/faucet-policy.js";

test("the local demo faucet is disabled by default", () => {
  assert.equal(DEMO_FAUCET_QUERY_PARAM, "demoFaucet");
  assert.equal(demoFaucetEnabled(), false);
  assert.equal(demoFaucetEnabled({}), false);
  assert.equal(demoFaucetEnabled({ search: "" }), false);
  assert.equal(demoFaucetEnabled({ search: "?foo=bar" }), false);
});

test("the local demo faucet is enabled only by the exact explicit development flag", () => {
  assert.equal(demoFaucetEnabled({ search: "?demoFaucet=1" }), true);
  assert.equal(demoFaucetEnabled({ search: "?foo=bar&demoFaucet=1" }), true);
  assert.equal(demoFaucetEnabled({ search: "demoFaucet=1" }), true);
  assert.equal(demoFaucetEnabled({ search: "?demoFaucet=0" }), false);
  assert.equal(demoFaucetEnabled({ search: "?demoFaucet=true" }), false);
  assert.equal(demoFaucetEnabled({ search: "?demoFaucet=1&demoFaucet=1" }), false);
  assert.equal(demoFaucetEnabled({ search: "?demoFaucet=1&demoFaucet=0" }), false);
});

test("a connected node never enables the local demo faucet", () => {
  assert.equal(demoFaucetEnabled({ nodeConnected: true, search: "?demoFaucet=1" }), false);
});

test("malformed or oversized search strings do not enable the faucet", () => {
  assert.equal(demoFaucetEnabled({ search: null }), false);
  assert.equal(demoFaucetEnabled({ search: 1 }), false);
  assert.equal(demoFaucetEnabled({ search: "?demoFaucet=1&" + "a".repeat(3000) }), false);
});
