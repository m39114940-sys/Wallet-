import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import {
  applyBlock,
  attachStateRoot,
  blockHashOf,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  validateGenesis,
  withWork,
} from "../chain/core.js";
import { compositeStateRootV2 } from "../chain/stateroot-v2.js";

const T0 = 1_700_000_000;
const EASY = "f".repeat(64);

async function setup(overrides = {}) {
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const config = createGenesisConfig({
    chainId: "snn-state-root-v2-chain-test",
    timestamp: T0,
    allocations: [],
    validators: keys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootVersion: 2,
    ...overrides,
  });
  const genesis = genesisBlock(config);
  const state = genesisState(config);
  return { config, genesis, state, keys };
}

test("V2 Genesis explicitly selects version 2 and initializes EVM state", async () => {
  const s = await setup();
  validateGenesis(s.config);
  assert.equal(s.config.stateRootVersion, 2);
  assert.equal(s.config.stateRootV1, undefined);
  assert.ok(s.state.evm);
});

test("V2 block producer attaches the complete root and peers verify it", async () => {
  const s = await setup();
  const block0 = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
  });
  const sealed = await attachStateRoot(s.state, block0, s.genesis, s.config);
  assert.equal(
    sealed.stateRoot,
    compositeStateRootV2(s.state.ledger, s.state.stakes, s.state.jailed, s.state.evm.root()),
  );
  const mined = withWork(sealed, s.config, s.genesis);
  const next = await applyBlock(s.state, mined, s.genesis, s.config);
  assert.equal(
    mined.stateRoot,
    compositeStateRootV2(next.ledger, next.stakes, next.jailed, next.evm.root()),
  );
});

test("V2 block without a root is rejected", async () => {
  const s = await setup();
  const block = withWork(buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
  }), s.config, s.genesis);
  await assert.rejects(applyBlock(s.state, block, s.genesis, s.config), (err) => err.code === "BAD_STATE_ROOT");
});

test("V2 block with a mismatched root is rejected", async () => {
  const s = await setup();
  const block0 = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
  });
  const sealed = await attachStateRoot(s.state, block0, s.genesis, s.config);
  const tampered = { ...sealed, stateRoot: "0x" + "e".repeat(64) };
  tampered.hash = blockHashOf(tampered);
  const mined = withWork(tampered, s.config, s.genesis);
  await assert.rejects(applyBlock(s.state, mined, s.genesis, s.config), (err) => err.code === "BAD_STATE_ROOT");
});

test("Genesis rejects unknown and conflicting state-root versions", async () => {
  const unknown = await setup();
  unknown.config.stateRootVersion = 3;
  assert.throws(() => validateGenesis(unknown.config), (err) => err.code === "BAD_GENESIS");
  const conflict = await setup();
  conflict.config.stateRootV1 = true;
  assert.throws(() => validateGenesis(conflict.config), (err) => err.code === "BAD_GENESIS");
});
