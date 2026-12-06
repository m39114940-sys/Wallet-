import { test } from "node:test";
import assert from "node:assert/strict";
import { createGenesisConfig, genesisBlock, RULES_HYBRID } from "../chain/core.js";
import { createLocalStateCache, verifyLocalStateCache } from "../chain/local-state-cache.js";
import { Ledger, TESTNET_FAUCET_UNITS } from "../js/ledger.js";
import { EvmAccounts } from "../evm/state.js";

const ADDRESS = "snn1" + "a".repeat(40);
const SECOND_ADDRESS = "snn1" + "b".repeat(40);
const EVM_A = "0x" + "1".repeat(40);
const EVM_B = "0x" + "2".repeat(40);
const VALIDATOR_A = "1".repeat(64);
const VALIDATOR_B = "2".repeat(64);

function fixture() {
  const config = createGenesisConfig({
    chainId: "snn-unified-local-roundtrip",
    timestamp: 1,
    allocations: [ADDRESS],
    validators: [
      { publicKey: VALIDATOR_B, stake: "2000000" },
      { publicKey: VALIDATOR_A, stake: "1000000" },
    ],
    rules: RULES_HYBRID,
    powTarget: "f".repeat(64),
    stateRootV1: true,
    evmChainId: 12345,
    evmAllocations: { [EVM_B]: "900", [EVM_A]: "1200" },
  });
  return { config, blocks: [genesisBlock(config)] };
}

test("unified local state export reconstructs SNN ledger, validator set, and EVM accounts", async () => {
  const { config, blocks } = fixture();
  const cache = await createLocalStateCache({ blocks, config });
  const verified = await verifyLocalStateCache({ cache, blocks, config });

  const ledger = await Ledger.fromSnapshot(cache.state.ledger, config.chainId);
  const evm = EvmAccounts.fromSnapshot(cache.state.evm);
  const stakes = new Map(cache.state.validators.stakes.map(([key, amount]) => [key, BigInt(amount)]));
  const jailed = new Set(cache.state.validators.jailed);

  assert.deepEqual(ledger.toJSON(), cache.state.ledger);
  assert.deepEqual(evm.toJSON(), cache.state.evm);
  assert.equal(evm.root(), cache.state.evmRoot);
  assert.deepEqual(
    [...stakes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, amount]) => [key, amount.toString()]),
    cache.state.validators.stakes,
  );
  assert.deepEqual([...jailed].sort(), cache.state.validators.jailed);
  assert.equal(verified.hash, blocks[0].hash);
  assert.equal(verified.height, 0);
});

test("replaying a post-genesis ledger snapshot preserves the sealed issuance guard", async () => {
  const ledger = new Ledger("snn-sealed-roundtrip");
  ledger.credit(ADDRESS, TESTNET_FAUCET_UNITS);
  ledger.protocolMove({ from: ADDRESS, to: null, amount: 1n });

  const restored = await Ledger.fromSnapshot(ledger.toJSON(), "snn-sealed-roundtrip");
  assert.throws(
    () => restored.genesisMint(SECOND_ADDRESS, 1n),
    (error) => error.code === "LEDGER_SEALED",
  );
});
