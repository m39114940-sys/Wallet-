import { test } from "node:test";
import assert from "node:assert/strict";
import { TESTNET_FAUCET_UNITS, UNITS_PER_SNN } from "../js/ledger.js";
import { createGenesisConfig, genesisState, validateGenesis } from "../chain/core.js";

const A = "snn1" + "a".repeat(40);
const B = "snn1" + "b".repeat(40);
const ONE_SNN = UNITS_PER_SNN;

test("genesis without faucetUnits is written exactly as before", () => {
  const config = createGenesisConfig({
    chainId: "snn-genesis-default",
    timestamp: 1_700_000_000,
    allocations: [A],
    validators: [{ publicKey: "1".repeat(64), stake: "1000000000" }],
    maxShareBps: 4000,
  });
  assert.equal("faucetUnits" in config, false);
  const state = genesisState(config);
  assert.equal(state.ledger.faucetUnits, TESTNET_FAUCET_UNITS);
  assert.equal(state.ledger.balanceOf(A), TESTNET_FAUCET_UNITS);
});

test("genesis faucetUnits sets the grant for every allocation", () => {
  const config = createGenesisConfig({
    chainId: "snn-genesis-one",
    timestamp: 1_700_000_000,
    allocations: [A, B],
    validators: [{ publicKey: "1".repeat(64), stake: "1000000000" }],
    maxShareBps: 4000,
    faucetUnits: ONE_SNN,
  });
  assert.equal(config.faucetUnits, "1000000");
  const state = genesisState(config);
  assert.equal(state.ledger.balanceOf(A), ONE_SNN);
  assert.equal(state.ledger.balanceOf(B), ONE_SNN);
  assert.equal(state.ledger.faucetUnits, ONE_SNN);
});

test("validateGenesis rejects malformed faucetUnits values", () => {
  // Built through createGenesisConfig, as real genesis files are (it sets tlsFingerprint: null on each validator).
  const base = createGenesisConfig({
    chainId: "snn-genesis-bad",
    timestamp: 1_700_000_000,
    maxShareBps: 4000,
    allocations: [A],
    validators: [{ publicKey: "1".repeat(64), stake: "1000000000" }],
  });
  for (const bad of ["0", "01", "100.0", "-1", "1000000000000000000", 1000000]) {
    assert.throws(() => validateGenesis({ ...base, faucetUnits: bad }), (err) => err.code === "BAD_GENESIS", String(bad));
  }
  assert.doesNotThrow(() => validateGenesis({ ...base, faucetUnits: "1000000" }));
});

test("genesis faucetMaxRecipients is written only when set, and bounds the allocations", () => {
  const input = {
    chainId: "snn-genesis-limit",
    timestamp: 1_700_000_000,
    maxShareBps: 4000,
    allocations: [A, B],
    validators: [{ publicKey: "1".repeat(64), stake: "1000000000" }],
    faucetUnits: ONE_SNN,
  };
  assert.equal("faucetMaxRecipients" in createGenesisConfig(input), false);

  const limited = createGenesisConfig({ ...input, faucetMaxRecipients: 2 });
  assert.equal(limited.faucetMaxRecipients, 2);
  const state = genesisState(limited);
  assert.equal(state.ledger.faucetMaxRecipients, 2);
  assert.equal(state.ledger.balanceOf(A), ONE_SNN);
  assert.equal(state.ledger.balanceOf(B), ONE_SNN);

  // More allocations than the limit allows: refused before any state is built.
  assert.throws(() => validateGenesis(createGenesisConfig({ ...input, faucetMaxRecipients: 1 })), (err) => err.code === "BAD_GENESIS");
  for (const bad of [0, -1, 1.5, "2"]) {
    assert.throws(() => validateGenesis({ ...limited, faucetMaxRecipients: bad }), (err) => err.code === "BAD_GENESIS", String(bad));
  }
});
