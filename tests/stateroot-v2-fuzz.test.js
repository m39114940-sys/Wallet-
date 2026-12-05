// Deterministic property-style tests for V2 state-root canonicalization.
// No nondeterministic Math.random(): failures are reproducible from the fixed seed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, TESTNET_FAUCET_UNITS } from "../js/ledger.js";
import { EvmAccounts } from "../evm/state.js";
import { ledgerRootV2, validatorRootV2, compositeStateRootV2 } from "../chain/stateroot-v2.js";

const ADDRESS = (n) => "snn1" + n.toString(16).padStart(40, "0");
const KEY = (n) => n.toString(16).padStart(64, "0");
const EVM = "0x" + "a".repeat(64);

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function shuffled(items, random) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = random() % (i + 1);
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

test("V2 roots remain invariant across deterministic randomized insertion orders", () => {
  const random = rng(0x51a7e);
  for (let round = 0; round < 128; round++) {
    const count = 2 + (random() % 24);
    const entries = Array.from({ length: count }, (_, i) => ({
      address: ADDRESS(i + 1),
      amount: BigInt(1 + (random() % 1_000_000)),
      stake: BigInt(random() % 10_000_000),
    }));
    const orderA = shuffled(entries, random);
    const orderB = shuffled(entries, random);

    const ledgerA = new Ledger("snn-v2-fuzz");
    const ledgerB = new Ledger("snn-v2-fuzz");
    for (const entry of orderA) ledgerA.genesisMint(entry.address, entry.amount);
    for (const entry of orderB) ledgerB.genesisMint(entry.address, entry.amount);

    const stakesA = new Map(orderA.map((entry, i) => [KEY(entries.indexOf(entry) + 1), entry.stake]));
    const stakesB = new Map(orderB.map((entry, i) => [KEY(entries.indexOf(entry) + 1), entry.stake]));
    const jailed = new Set(round % 2 ? [KEY(1)] : []);

    assert.equal(ledgerRootV2(ledgerA), ledgerRootV2(ledgerB), `ledger order mismatch at round ${round}`);
    assert.equal(validatorRootV2(stakesA, jailed), validatorRootV2(stakesB, jailed), `validator order mismatch at round ${round}`);
    assert.equal(
      compositeStateRootV2(ledgerA, stakesA, jailed, EVM),
      compositeStateRootV2(ledgerB, stakesB, jailed, EVM),
      `composite order mismatch at round ${round}`,
    );
  }
});

test("V2 composite root changes for independently mutated faucet, stake, jail, and EVM components", () => {
  const baseLedger = new Ledger("snn-v2-fuzz");
  baseLedger.credit(ADDRESS(1), TESTNET_FAUCET_UNITS);
  const noFaucetMarker = new Ledger("snn-v2-fuzz");
  noFaucetMarker.genesisMint(ADDRESS(1), TESTNET_FAUCET_UNITS);
  assert.equal(baseLedger.balanceOf(ADDRESS(1)), noFaucetMarker.balanceOf(ADDRESS(1)));
  assert.equal(baseLedger.nonceOf(ADDRESS(1)), noFaucetMarker.nonceOf(ADDRESS(1)));
  const stakes = new Map([[KEY(1), 100n], [KEY(2), 200n]]);
  const base = compositeStateRootV2(baseLedger, stakes, new Set(), EVM);

  assert.notEqual(compositeStateRootV2(noFaucetMarker, stakes, new Set(), EVM), base);
  assert.notEqual(compositeStateRootV2(baseLedger, new Map([[KEY(1), 101n], [KEY(2), 200n]]), new Set(), EVM), base);
  assert.notEqual(compositeStateRootV2(baseLedger, stakes, new Set([KEY(1)]), EVM), base);
  assert.notEqual(compositeStateRootV2(baseLedger, stakes, new Set(), new EvmAccounts().root()), base);
});

test("V2 root functions reject malformed input rather than silently canonicalizing it", () => {
  const badLedger = { toJSON: () => ({ balances: { [ADDRESS(1)]: "01" }, nonces: {}, transactions: [] }) };
  assert.throws(() => ledgerRootV2(badLedger), (err) => err.code === "BAD_V2_LEDGER");
  assert.throws(() => validatorRootV2(new Map([[KEY(1), -1n]]), new Set()), (err) => err.code === "BAD_V2_VALIDATORS");
  assert.throws(() => validatorRootV2(new Map([[KEY(1), 1n]]), new Set([KEY(2)])), (err) => err.code === "BAD_V2_VALIDATORS");
});
