import { test } from "node:test";
import assert from "node:assert/strict";
import { validateRoster, AUTHORITIES } from "../node/authority-roster.js";

test("valid roster passes", () => {
  const cfg = {
    CONSENSUS: { key: "k1", host: "h1" },
    NETWORK: { key: "k2", host: "h2" },
    WALLET: { key: "k3", host: "h3" },
    TREASURY: { key: "k4", host: "h4" },
  };
  assert.equal(validateRoster(cfg).ok, true);
});

test("shared key fails", () => {
  const cfg = {
    CONSENSUS: { key: "k1", host: "h1" },
    NETWORK: { key: "k1", host: "h2" },
    WALLET: { key: "k3", host: "h3" },
    TREASURY: { key: "k4", host: "h4" },
  };
  assert.throws(() => validateRoster(cfg));
});

test("missing authority fails", () => {
  const cfg = {
    CONSENSUS: { key: "k1", host: "h1" },
    NETWORK: { key: "k2", host: "h2" },
    WALLET: { key: "k3", host: "h3" },
  };
  assert.throws(() => validateRoster(cfg));
});

test("array form works", () => {
  const arr = [
    { role: "CONSENSUS", key: "a", host: "h1" },
    { role: "NETWORK", key: "b", host: "h2" },
    { role: "WALLET", key: "c", host: "h3" },
    { role: "TREASURY", key: "d", host: "h4" },
  ];
  assert.equal(validateRoster(arr).ok, true);
});

test("AUTHORITIES has four", () => {
  assert.equal(AUTHORITIES.length, 4);
});
