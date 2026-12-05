import { test } from "node:test";
import assert from "node:assert/strict";
import { createGenesisConfig, genesisBlock, genesisState } from "../chain/core.js";
import { compositeStateRoot } from "../chain/stateroot.js";

// The Genesis config constructor (for this fixture), Genesis block builder, block hash, Merkle root,
// canonical JSON, and SHA-256 helpers were compared with the pre-V2 base commit; this is its captured hash.
const CONFIG_INPUT = {
  chainId: "snn-v1-compat-golden",
  timestamp: 1_700_000_000,
  allocations: ["snn1" + "a".repeat(40)],
  validators: [{ publicKey: "1".repeat(64), stake: "1000000000" }],
  maxShareBps: 4000,
  rules: "hybrid-v1",
  powTarget: "0000ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
  stateRootV1: true,
};

test("legacy V1 composite state root remains byte-for-byte compatible with the pre-V2 baseline", async () => {
  const config = createGenesisConfig(CONFIG_INPUT);
  const state = genesisState(config);
  assert.equal(
    compositeStateRoot(state.ledger, state.evm.root()),
    "9967b01a0790e126ffdf3ff449ef3823c03bf36094b040eac9db2c72b7b2c0cc",
  );
});

test("legacy V1 Genesis hash matches the pre-V2 base-commit golden vector", () => {
  const config = createGenesisConfig(CONFIG_INPUT);
  assert.equal(genesisBlock(config).hash, "b9959185fe5471c6a672d58504d18d617748a1b75023430914bc4d432d8ccbd7");
});
