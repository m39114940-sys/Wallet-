import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyFaucetClaim,
  closeFaucetDay,
  createFaucetState,
  validateFaucetParams,
  verifyFaucetAudit,
  MICRO_PER_SNN,
} from "../node/faucet-policy.js";

// Test parameters only. These are not the approved production values.
const PARAMS = Object.freeze({
  totalStockMicro: 10n * MICRO_PER_SNN,
  grantMicro: 1n * MICRO_PER_SNN,
  dailyCapMicro: 4n * MICRO_PER_SNN,
  perAddressCapMicro: 3n * MICRO_PER_SNN,
  cooldownBlocks: 100,
  blocksPerDay: 1000,
  startHeight: 0,
  endHeight: 5000,
});

const claim = (address, height, amount = 1n * MICRO_PER_SNN, kind = "grant") =>
  ({ address, height, amountMicro: amount, kind });

function assertCode(fn, code) {
  assert.throws(fn, (error) => error.code === code, `expected ${code}`);
}

test("parameters are required and validated, nothing is defaulted", () => {
  assert.doesNotThrow(() => validateFaucetParams(PARAMS));
  const { cooldownBlocks, ...missing } = PARAMS;
  assertCode(() => validateFaucetParams(missing), "FAUCET_PARAMS_INVALID");
  assertCode(() => validateFaucetParams({ ...PARAMS, extra: 1 }), "FAUCET_PARAMS_INVALID");
  assertCode(() => validateFaucetParams({ ...PARAMS, grantMicro: 0n }), "FAUCET_PARAMS_INVALID");
  assertCode(() => validateFaucetParams({ ...PARAMS, perAddressCapMicro: 0n }), "FAUCET_PARAMS_INVALID");
  assertCode(() => validateFaucetParams({ ...PARAMS, endHeight: 0 }), "FAUCET_PARAMS_INVALID");
  assertCode(() => validateFaucetParams({ ...PARAMS, grantMicro: 1 }), "FAUCET_PARAMS_INVALID");
});

test("a valid claim moves stock to issued and appends one log entry", () => {
  const s0 = createFaucetState(PARAMS);
  const s1 = applyFaucetClaim(PARAMS, s0, claim("snn1a", 10));
  assert.equal(s1.stockMicro, 9n * MICRO_PER_SNN);
  assert.equal(s1.issuedMicro, 1n * MICRO_PER_SNN);
  assert.equal(s1.log.length, 1);
  assert.equal(verifyFaucetAudit(PARAMS, s1), true);
  // The input state is never modified.
  assert.equal(s0.stockMicro, 10n * MICRO_PER_SNN);
  assert.equal(s0.log.length, 0);
});

test("per-address total cap is enforced across claims", () => {
  let s = createFaucetState(PARAMS);
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 0));
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 100));
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 200));
  assertCode(() => applyFaucetClaim(PARAMS, s, claim("snn1a", 300)), "FAUCET_ADDRESS_CAP");
  // Another address is unaffected.
  assert.doesNotThrow(() => applyFaucetClaim(PARAMS, s, claim("snn1b", 300)));
});

test("cooldown blocks repeat claims until the interval has passed", () => {
  const s1 = applyFaucetClaim(PARAMS, createFaucetState(PARAMS), claim("snn1a", 50));
  assertCode(() => applyFaucetClaim(PARAMS, s1, claim("snn1a", 149)), "FAUCET_COOLDOWN");
  assert.doesNotThrow(() => applyFaucetClaim(PARAMS, s1, claim("snn1a", 150)));
});

test("daily cap is enforced and resets on the next day", () => {
  let s = createFaucetState(PARAMS);
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 10));
  s = applyFaucetClaim(PARAMS, s, claim("snn1b", 20));
  s = applyFaucetClaim(PARAMS, s, claim("snn1c", 30));
  s = applyFaucetClaim(PARAMS, s, claim("snn1d", 40));
  assertCode(() => applyFaucetClaim(PARAMS, s, claim("snn1e", 50)), "FAUCET_DAILY_CAP");
  assert.doesNotThrow(() => applyFaucetClaim(PARAMS, s, claim("snn1e", 1010)));
});

test("claims outside the activation window are rejected", () => {
  const s = createFaucetState(PARAMS);
  assertCode(() => applyFaucetClaim({ ...PARAMS, startHeight: 100 }, s, claim("snn1a", 99)), "FAUCET_INACTIVE");
  assertCode(() => applyFaucetClaim(PARAMS, s, claim("snn1a", 5000)), "FAUCET_INACTIVE");
});

test("issuance stops when stock is exhausted, even inside the window", () => {
  const small = { ...PARAMS, totalStockMicro: 1n * MICRO_PER_SNN, dailyCapMicro: 1n * MICRO_PER_SNN };
  const s1 = applyFaucetClaim(small, createFaucetState(small), claim("snn1a", 1));
  assertCode(() => applyFaucetClaim(small, s1, claim("snn1b", 2)), "FAUCET_EXHAUSTED");
});

test("closing a day burns the unspent allowance and keeps the total conserved", () => {
  let s = createFaucetState(PARAMS);
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 10));
  s = closeFaucetDay(PARAMS, s, 0);
  assert.equal(s.burnedMicro, 3n * MICRO_PER_SNN);
  assert.equal(s.stockMicro, 6n * MICRO_PER_SNN);
  assert.equal(verifyFaucetAudit(PARAMS, s), true);
  assertCode(() => closeFaucetDay(PARAMS, s, 0), "FAUCET_DAY_ALREADY_CLOSED");
});

test("unspent allowance is not carried into the next day", () => {
  let s = createFaucetState(PARAMS);
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 10));
  s = closeFaucetDay(PARAMS, s, 0);
  s = applyFaucetClaim(PARAMS, s, claim("snn1b", 1010));
  s = applyFaucetClaim(PARAMS, s, claim("snn1c", 1020));
  s = applyFaucetClaim(PARAMS, s, claim("snn1d", 1030));
  s = applyFaucetClaim(PARAMS, s, claim("snn1e", 1040));
  // Day 1 allows exactly the daily cap (4 SNN), not the cap plus the burned remainder of day 0.
  assertCode(() => applyFaucetClaim(PARAMS, s, claim("snn1f", 1050)), "FAUCET_DAILY_CAP");
});

test("the audit log is a hash chain: any edit is detected", () => {
  let s = createFaucetState(PARAMS);
  s = applyFaucetClaim(PARAMS, s, claim("snn1a", 10));
  s = applyFaucetClaim(PARAMS, s, claim("snn1b", 20));
  assert.equal(verifyFaucetAudit(PARAMS, s), true);
  const tampered = { ...s, log: s.log.map((item, i) => (i === 0 ? { ...item, address: "snn1evil" } : item)) };
  assert.equal(verifyFaucetAudit(PARAMS, tampered), false);
  const truncated = { ...s, log: s.log.slice(0, 1) };
  assert.equal(verifyFaucetAudit(PARAMS, truncated), false);
});

test("replaying the same claims yields the same state and log head", () => {
  const claims = [claim("snn1a", 10), claim("snn1b", 20), claim("snn1a", 200)];
  const run = () => claims.reduce((state, c) => applyFaucetClaim(PARAMS, state, c), createFaucetState(PARAMS));
  assert.equal(run().logHead, run().logHead);
});

test("malformed claims are rejected before any state change", () => {
  const s = createFaucetState(PARAMS);
  assertCode(() => applyFaucetClaim(PARAMS, s, { ...claim("snn1a", 1), kind: "airdrop" }), "FAUCET_CLAIM_INVALID");
  assertCode(() => applyFaucetClaim(PARAMS, s, { ...claim("snn1a", 1), amountMicro: 1 }), "FAUCET_CLAIM_INVALID");
  assertCode(() => applyFaucetClaim(PARAMS, s, { ...claim("snn1a", 1), ip: "1.2.3.4" }), "FAUCET_CLAIM_INVALID");
  assertCode(() => applyFaucetClaim(PARAMS, s, claim("", 1)), "FAUCET_CLAIM_INVALID");
});

test("the state carries no network or IP data", () => {
  const s = applyFaucetClaim(PARAMS, createFaucetState(PARAMS), claim("snn1a", 10));
  const serialized = JSON.stringify(s, (_, v) => (typeof v === "bigint" ? v.toString() : v));
  assert.doesNotMatch(serialized, /ip|userAgent|cookie/i);
});
