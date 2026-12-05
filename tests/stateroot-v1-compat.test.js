import { test } from "node:test";
import assert from "node:assert/strict";
import { createGenesisConfig, genesisState } from "../chain/core.js";
import { compositeStateRoot } from "../chain/stateroot.js";

// Fixed V1 state-root fixture. Genesis hash compatibility is covered by replayChain tests
// and remains subject to a separately captured pre-V2 golden vector.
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
