import { test } from "node:test";
import assert from "node:assert/strict";
import { EvmAccounts, EVM_STATE_DOMAIN } from "../evm/state.js";

const A = "0x" + "1".repeat(40);
const B = "0x" + "2".repeat(40);

test("EVM state snapshot round-trips balances, nonces, and the deterministic root", () => {
  const original = EvmAccounts.fromAllocations({ [B]: "900", [A]: "1200" });
  original.debit(A, 200n);
  original.bumpNonce(A);
  original.credit(B, 25n);
  const snapshot = original.toJSON();
  const restored = EvmAccounts.fromSnapshot(snapshot);
  assert.deepEqual(restored.toJSON(), snapshot);
  assert.equal(restored.root(), original.root());
  assert.deepEqual(restored.get(A), { nonce: 1, balance: 1000n });
});

test("EVM snapshot rejects unsupported domains, extra fields, duplicates, and unsorted accounts", () => {
  const snapshot = { domain: EVM_STATE_DOMAIN, accounts: [[A, 0, "1"]] };
  assert.throws(() => EvmAccounts.fromSnapshot({ ...snapshot, domain: "other" }), (e) => e.code === "BAD_STATE_SNAPSHOT");
  assert.throws(() => EvmAccounts.fromSnapshot({ ...snapshot, extra: true }), (e) => e.code === "BAD_STATE_SNAPSHOT");
  assert.throws(() => EvmAccounts.fromSnapshot({ ...snapshot, accounts: [[A, 0, "1"], [A, 1, "2"]] }), (e) => e.code === "BAD_STATE_SNAPSHOT");
  assert.throws(() => EvmAccounts.fromSnapshot({ ...snapshot, accounts: [[B, 0, "1"], [A, 0, "2"]] }), (e) => e.code === "BAD_STATE_SNAPSHOT");
});

test("EVM snapshot rejects malformed address, nonce, and amount", () => {
  assert.throws(() => EvmAccounts.fromSnapshot({ domain: EVM_STATE_DOMAIN, accounts: [["0xBAD", 0, "1"]] }), (e) => e.code === "BAD_STATE_SNAPSHOT");
  assert.throws(() => EvmAccounts.fromSnapshot({ domain: EVM_STATE_DOMAIN, accounts: [[A, -1, "1"]] }), (e) => e.code === "BAD_STATE_SNAPSHOT");
  assert.throws(() => EvmAccounts.fromSnapshot({ domain: EVM_STATE_DOMAIN, accounts: [[A, 0, "01"]] }), (e) => e.code === "BAD_STATE_SNAPSHOT");
});

test("EVM allocations and snapshots enforce the uint256 balance ceiling", () => {
  const max = ((1n << 256n) - 1n).toString();
  const above = (1n << 256n).toString();
  assert.equal(EvmAccounts.fromAllocations({ [A]: max }).get(A).balance, (1n << 256n) - 1n);
  assert.throws(() => EvmAccounts.fromAllocations({ [A]: above }), (e) => e.code === "BAD_AMOUNT");
  assert.throws(() => EvmAccounts.fromAllocations({ [A]: "9".repeat(79) }), (e) => e.code === "BAD_AMOUNT");
  assert.throws(() => EvmAccounts.fromSnapshot({ domain: EVM_STATE_DOMAIN, accounts: [[A, 0, above]] }), (e) => e.code === "BAD_STATE_SNAPSHOT");
});

test("EVM credit/debit reject invalid amounts and credit overflow atomically", () => {
  const max = (1n << 256n) - 1n;
  const state = EvmAccounts.fromAllocations({ [A]: max.toString() });
  const before = state.root();
  assert.throws(() => state.credit(A, 1n), (e) => e.code === "BALANCE_OVERFLOW");
  assert.throws(() => state.credit(A, -1n), (e) => e.code === "BAD_AMOUNT");
  assert.throws(() => state.debit(A, -1n), (e) => e.code === "BAD_AMOUNT");
  assert.equal(state.root(), before);
});

test("EVM account nonce cannot overflow the safe integer representation", () => {
  const state = EvmAccounts.fromSnapshot({
    domain: EVM_STATE_DOMAIN,
    accounts: [[A, Number.MAX_SAFE_INTEGER, "1"]],
  });
  const before = state.root();
  assert.throws(() => state.bumpNonce(A), (e) => e.code === "NONCE_OVERFLOW");
  assert.equal(state.root(), before);
});

test("EVM account mutation methods reject malformed addresses", () => {
  const state = EvmAccounts.fromAllocations({ [A]: "1" });
  const before = state.root();
  assert.throws(() => state.credit("0xBAD", 1n), (e) => e.code === "BAD_ADDRESS");
  assert.throws(() => state.debit("0xBAD", 1n), (e) => e.code === "BAD_ADDRESS");
  assert.throws(() => state.bumpNonce("0xBAD"), (e) => e.code === "BAD_ADDRESS");
  assert.equal(state.root(), before);
});
