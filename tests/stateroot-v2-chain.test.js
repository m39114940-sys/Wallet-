import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import {
  applyBlock,
  applyCommitted,
  attachStateRoot,
  blockHashOf,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  replayChain,
  voteMessage,
  validateGenesis,
  withWork,
} from "../chain/core.js";
import { compositeStateRootV2 } from "../chain/stateroot-v2.js";
import { signText } from "../chain/crypto.js";

const T0 = 1_700_000_000;
const EASY = "f".repeat(64);

async function certify(block, keys, chainId) {
  const signatures = [];
  for (const key of keys.slice(0, 3)) {
    signatures.push({
      validator: key.publicKey,
      signature: await signText(
        key.privateKeyDer,
        voteMessage(chainId, "precommit", block.height, 0, block.hash),
      ),
    });
  }
  return { ...block, certificate: { round: 0, signatures } };
}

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

test("V2 certified history replays to the same complete state root independently", async () => {
  const s = await setup();
  const block0 = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
  });
  const sealed = await attachStateRoot(s.state, block0, s.genesis, s.config);
  const mined = withWork(sealed, s.config, s.genesis);
  const block = await certify(mined, s.keys, s.config.chainId);
  const history = [s.genesis, block];
  const first = await replayChain(history, s.config);
  const second = await replayChain(history, s.config);
  const firstRoot = compositeStateRootV2(first.ledger, first.stakes, first.jailed, first.evm.root());
  const secondRoot = compositeStateRootV2(second.ledger, second.stakes, second.jailed, second.evm.root());
  assert.equal(firstRoot, block.stateRoot);
  assert.equal(secondRoot, block.stateRoot);
});

test("V2 node restart replays and preserves the committed state root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-state-root-v2-restart-"));
  let node;
  let reopened;
  try {
    const s = await setup();
    node = new ChainNode({ dataDir: dir, genesis: s.config });
    await node.init();
    const proposed = await node.assemble([]);
    const block = await certify(proposed, s.keys, s.config.chainId);
    const next = await applyCommitted(node.state, block, node.tip, s.config, node.blocks);
    await node.commitBlock(block, next);
    const expectedRoot = block.stateRoot;
    await node.close();
    node = null;

    reopened = new ChainNode({ dataDir: dir, genesis: s.config });
    await reopened.init();
    assert.equal(reopened.tip.stateRoot, expectedRoot);
    assert.equal(
      compositeStateRootV2(reopened.state.ledger, reopened.state.stakes, reopened.state.jailed, reopened.state.evm.root()),
      expectedRoot,
    );
  } finally {
    if (node) await node.close();
    if (reopened) await reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
