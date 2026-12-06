import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, TESTNET_FAUCET_UNITS } from "../js/ledger.js";
import { EvmAccounts } from "../evm/state.js";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { compositeStateRootV2, ledgerRootV2, validatorRootV2 } from "../chain/stateroot-v2.js";

const A = "snn1" + "a".repeat(40);
const B = "snn1" + "b".repeat(40);
const V1 = "1".repeat(64);
const V2 = "2".repeat(64);
const EVM = "0x" + "c".repeat(64);
const OTHER_EVM = "0x" + "d".repeat(64);

function ledgerWithWithdrawal(id) {
  const ledger = new Ledger("snn-v2-test");
  ledger.genesisMint(A, 10_000n);
  ledger.genesisMint(B, 20_000n);
  ledger.protocolMove({ from: A, to: B, amount: 1n, withdrawalId: id });
  return ledger;
}

test("V2 empty-state roots match fixed canonical SHA-256 vectors", () => {
  const emptyLedger = new Ledger("snn-v2-empty");
  const emptyValidators = new Map();
  const emptyJailed = new Set();
  const emptyEvmRoot = new EvmAccounts().root();
  assert.equal(ledgerRootV2(emptyLedger), "f52466f90e43a56f861b91ffdac64da40aab175783255f1d6bc8b02dfe6707fe");
  assert.equal(validatorRootV2(emptyValidators, emptyJailed), "b04152d10d23a89fd34831bb09fd306c9b5bf080358b3fa0aa6fe8828c7b9f05");
  assert.equal(emptyEvmRoot, "0xa5c38c36e22792f128306cf42641a0c4252f5fe66624f4f4111a5505831642c8");
  assert.equal(
    compositeStateRootV2(emptyLedger, emptyValidators, emptyJailed, emptyEvmRoot),
    "ef1b3b124934e78b1c1989805cc3109b5705ab81954523fa4692cec1adf41bba",
  );
});

test("canonical JSON uses stable key order, ECMAScript escaping, and UTF-8 hashing", () => {
  const encoded = canonicalJson({ z: "é", a: "line\nquote\"" });
  assert.equal(encoded, JSON.stringify({ a: "line\nquote\"", z: "é" }));
  assert.equal(sha256Hex(encoded), "6cb1733bb1b7423b523846d2347e8e9d62eacb4bab474e4d14b6f7d57814ec0d");
});

test("V2 ledger root changes when a balance changes", () => {
  const first = new Ledger("snn-v2-test");
  first.genesisMint(A, 10_000n);
  const second = new Ledger("snn-v2-test");
  second.genesisMint(A, 10_001n);
  assert.notEqual(ledgerRootV2(first), ledgerRootV2(second));
});

test("V2 ledger root is independent of account insertion order", () => {
  const first = new Ledger("snn-v2-test");
  first.genesisMint(A, 10_000n);
  first.genesisMint(B, 20_000n);
  const second = new Ledger("snn-v2-test");
  second.genesisMint(B, 20_000n);
  second.genesisMint(A, 10_000n);
  assert.equal(ledgerRootV2(first), ledgerRootV2(second));
});

test("V2 ledger root commits to account nonces even when balances return to their initial values", async () => {
  const chainId = "snn-v2-nonce-test";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const baseline = new Ledger(chainId);
  baseline.genesisMint(alice.address, 10_000n);
  baseline.genesisMint(bob.address, 20_000n);
  const moved = new Ledger(chainId);
  moved.genesisMint(alice.address, 10_000n);
  moved.genesisMint(bob.address, 20_000n);
  await moved.transfer(await signedTransfer(alice, bob.address, "0.000001", 0));
  await moved.transfer(await signedTransfer(bob, alice.address, "0.000001", 0));
  assert.equal(moved.balanceOf(alice.address), baseline.balanceOf(alice.address));
  assert.equal(moved.balanceOf(bob.address), baseline.balanceOf(bob.address));
  assert.notEqual(ledgerRootV2(moved), ledgerRootV2(baseline));
});

test("V2 ledger root commits to faucet replay markers independently of balances", () => {
  const faucet = new Ledger("snn-v2-test");
  faucet.credit(A, TESTNET_FAUCET_UNITS);
  const minted = new Ledger("snn-v2-test");
  minted.genesisMint(A, TESTNET_FAUCET_UNITS);
  assert.equal(faucet.balanceOf(A), minted.balanceOf(A));
  assert.notEqual(ledgerRootV2(faucet), ledgerRootV2(minted));
});

test("V2 ledger root commits to executed withdrawal replay markers", () => {
  assert.notEqual(ledgerRootV2(ledgerWithWithdrawal(1)), ledgerRootV2(ledgerWithWithdrawal(2)));
});

test("V2 validator root commits to stake and jailed status", () => {
  const stakes = new Map([[V1, 100n], [V2, 200n]]);
  const base = validatorRootV2(stakes, new Set());
  assert.notEqual(validatorRootV2(new Map([[V1, 101n], [V2, 200n]]), new Set()), base);
  assert.notEqual(validatorRootV2(stakes, new Set([V1])), base);
});

test("V2 validator root commits to validator identity and set membership", () => {
  const baseline = new Map([[V1, 100n], [V2, 200n]]);
  const replacedIdentity = new Map([[V1, 100n], ["3".repeat(64), 200n]]);
  const addedValidator = new Map([[V1, 100n], [V2, 200n], ["3".repeat(64), 300n]]);
  const removedValidator = new Map([[V1, 100n]]);
  const root = validatorRootV2(baseline, new Set());

  assert.notEqual(validatorRootV2(replacedIdentity, new Set()), root);
  assert.notEqual(validatorRootV2(addedValidator, new Set()), root);
  assert.notEqual(validatorRootV2(removedValidator, new Set()), root);
});

test("V2 validator root is independent of map insertion order", () => {
  const first = new Map([[V1, 100n], [V2, 200n]]);
  const second = new Map([[V2, 200n], [V1, 100n]]);
  assert.equal(validatorRootV2(first, new Set([V2])), validatorRootV2(second, new Set([V2])));
});

test("V2 composite root commits to each component", () => {
  const ledger = ledgerWithWithdrawal(1);
  const stakes = new Map([[V1, 100n], [V2, 200n]]);
  const base = compositeStateRootV2(ledger, stakes, new Set(), EVM);
  assert.notEqual(compositeStateRootV2(ledger, new Map([[V1, 101n], [V2, 200n]]), new Set(), EVM), base);
  assert.notEqual(compositeStateRootV2(ledger, stakes, new Set([V1]), EVM), base);
  assert.notEqual(compositeStateRootV2(ledger, stakes, new Set(), OTHER_EVM), base);
  assert.notEqual(compositeStateRootV2(ledgerWithWithdrawal(2), stakes, new Set(), EVM), base);
});

test("V2 roots reject malformed validator and EVM state", () => {
  assert.throws(() => validatorRootV2(new Map([[V1, 1n]]), new Set([V2])), (err) => err.code === "BAD_V2_VALIDATORS");
  assert.throws(() => validatorRootV2(new Map([["ABC", 1n]]), new Set()), (err) => err.code === "BAD_V2_VALIDATORS");
  assert.throws(() => compositeStateRootV2(new Ledger(), new Map([[V1, 1n]]), new Set(), "0xABC"), (err) => err.code === "BAD_V2_EVM_ROOT");
});
