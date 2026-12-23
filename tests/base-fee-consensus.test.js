// The base fee of a block is fixed by its parent, exactly like the PoW target. A proposer cannot pick it,
// and a chain that started carrying base fees cannot silently drop them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import {
  BLOCK_GAS_LIMIT,
  applyBlock,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  attachStateRoot,
  withWork,
} from "../chain/core.js";
import { nextBaseFee } from "../chain/fees.js";
import { signTransfer } from "../evm/tx.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS, TESTNET_GAS_POLICY } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";

const T0 = 1_700_000_000;
const EASY = "f".repeat(64);
const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";
const KEY = new Uint8Array(32);
KEY[31] = 1;

async function setup() {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId: "snn-base-fee-consensus-test",
    timestamp: T0,
    allocations: [],
    validators: keys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootVersion: 2,
    evmChainId: Number(EVM_CHAIN_IDS.testnet),
    evmAllocations: { [SENDER]: (10n * BASE_PER_SNN).toString() },
  });
  const genesis = genesisBlock(config);
  return { config, genesis, state: genesisState(config) };
}

function transferEntry(nonce = 0) {
  const signed = signTransfer({
    privateKey: KEY,
    nonce,
    gasLimit: INTRINSIC_GAS,
    to: RECIPIENT,
    value: BASE_PER_SNN,
    chainId: EVM_CHAIN_IDS.testnet,
  });
  return {
    nonce: signed.nonce.toString(),
    gasLimit: signed.gasLimit.toString(),
    to: signed.to.toString().toLowerCase(),
    value: signed.value.toString(),
    v: signed.v.toString(),
    r: signed.r.toString(),
    s: signed.s.toString(),
  };
}

const expectedFirst = nextBaseFee({
  parentBaseFee: TESTNET_GAS_POLICY.gasPriceBase,
  parentGasUsed: 0n,
  gasLimit: BLOCK_GAS_LIMIT,
});

test("a block whose base fee is not the one its parent fixes is rejected", async () => {
  const { config, genesis, state } = await setup();
  const block = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: genesis.hash,
    txs: [],
    evmTxs: [transferEntry()],
    baseFeePerGas: expectedFirst + 1n,
  });
  await assert.rejects(applyBlock(state, withWork(block, config, genesis), genesis, config), { code: "BAD_BASE_FEE" });
});

test("the expected base fee from the parent is accepted", async () => {
  const { config, genesis, state } = await setup();
  const block = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: genesis.hash,
    txs: [],
    evmTxs: [transferEntry()],
    baseFeePerGas: expectedFirst,
  });
  const sealed = await attachStateRoot(state, block, genesis, config);
  const next = await applyBlock(state, withWork(sealed, config, genesis), genesis, config);
  assert.equal(next.evm.get(RECIPIENT).balance, BASE_PER_SNN);
});

test("once the parent carries a base fee, a block without one is rejected", async () => {
  const { config, genesis, state } = await setup();
  const parent = {
    ...genesis,
    baseFeePerGas: String(TESTNET_GAS_POLICY.gasPriceBase),
    evmTxs: [transferEntry()],
  };
  const expected = nextBaseFee({
    parentBaseFee: TESTNET_GAS_POLICY.gasPriceBase,
    parentGasUsed: INTRINSIC_GAS,
    gasLimit: BLOCK_GAS_LIMIT,
  });
  const withoutFee = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: parent.hash,
    txs: [],
    evmTxs: [transferEntry()],
  });
  await assert.rejects(applyBlock(state, withWork(withoutFee, config, parent), parent, config), { code: "BAD_BASE_FEE" });

  const withFee = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: parent.hash,
    txs: [],
    evmTxs: [transferEntry()],
    parentBaseFee: parent.baseFeePerGas,
    parentGasUsed: INTRINSIC_GAS,
    gasLimit: BLOCK_GAS_LIMIT,
  });
  assert.equal(BigInt(withFee.baseFeePerGas), expected);
  const sealedFee = await attachStateRoot(state, withFee, parent, config);
  const next = await applyBlock(state, withWork(sealedFee, config, parent), parent, config);
  assert.equal(next.evm.get(RECIPIENT).balance, BASE_PER_SNN);
});

test("a higher base fee makes a 1559 transfer below it invalid", async () => {
  const { config, genesis, state } = await setup();
  const block = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: genesis.hash,
    txs: [],
    evmTxs: [transferEntry()],
    baseFeePerGas: TESTNET_GAS_POLICY.gasPriceBase * 2n,
  });
  await assert.rejects(applyBlock(state, withWork(block, config, genesis), genesis, config), { code: "BAD_BASE_FEE" });
});
