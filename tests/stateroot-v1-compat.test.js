import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createGenesisConfig,
  genesisBlock,
  genesisState,
} from "../chain/core.js";
import { compositeStateRoot } from "../chain/stateroot.js";

// Golden values independently derived from the pre-V2 base commit
// b8cc774d92285e8c4f9529626fc66fbfb641a6a8.
// Keep this fixture fixed: it detects accidental V1 Genesis/root reinterpretation.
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

test("legacy V1 Genesis hash remains byte-for-byte compatible with the pre-V2 baseline", () => {
  const config = createGenesisConfig(CONFIG_INPUT);
  assert.equal(
    genesisBlock(config).hash,
    "31184fa96f113729f94d7bc316a314819cbb712a25acb9dadcad92368ae10ed8",
  );
});

test("legacy V1 composite state root remains byte-for-byte compatible with the pre-V2 baseline", async () => {
  const config = createGenesisConfig(CONFIG_INPUT);
  const state = genesisState(config);
  assert.equal(
    compositeStateRoot(state.ledger, state.evm.root()),
    "9967b01a0790e126ffdf3ff449ef3823c03bf36094b040eac9db2c72b7b2c0cc",
  );
});
