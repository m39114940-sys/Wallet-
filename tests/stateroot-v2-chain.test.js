import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { compositeStateRootV2, ledgerRootV2 } from "../chain/stateroot-v2.js";
import { Ledger, TESTNET_FAUCET_UNITS } from "../js/ledger.js";
import { signText } from "../chain/crypto.js";
import { makeAccount, signedTransfer } from "./helpers.js";
import { signTransfer } from "../evm/tx.js";
import { BASE_PER_SNN, EVM_CHAIN_IDS } from "../evm/params.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";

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

test("V2 commitment includes Testnet faucet recipient replay markers across snapshot reload", async () => {
  const s = await setup();
  const recipient = await makeAccount(s.config.chainId);
  const before = compositeStateRootV2(
    s.state.ledger, s.state.stakes, s.state.jailed, s.state.evm.root(),
  );

  s.state.ledger.credit(recipient.address, TESTNET_FAUCET_UNITS);
  const after = compositeStateRootV2(
    s.state.ledger, s.state.stakes, s.state.jailed, s.state.evm.root(),
  );
  assert.notEqual(after, before);
  assert.equal(s.state.ledger.balanceOf(recipient.address), TESTNET_FAUCET_UNITS);
  assert.throws(
    () => s.state.ledger.credit(recipient.address, TESTNET_FAUCET_UNITS),
    (error) => error.code === "FAUCET_USED",
  );

  const restored = await Ledger.fromSnapshot(JSON.parse(JSON.stringify(s.state.ledger)));
  assert.equal(restored.balanceOf(recipient.address), TESTNET_FAUCET_UNITS);
  assert.throws(
    () => restored.credit(recipient.address, TESTNET_FAUCET_UNITS),
    (error) => error.code === "FAUCET_USED",
  );
  assert.equal(
    compositeStateRootV2(restored, s.state.stakes, s.state.jailed, s.state.evm.root()),
    after,
  );
});

test("V2 ledger commitment distinguishes faucet replay markers with identical balances", () => {
  const recipient = "snn1" + "c".repeat(40);
  const genesisFunded = new Ledger("snn-v2-faucet-commitment");
  const faucetFunded = new Ledger("snn-v2-faucet-commitment");

  genesisFunded.genesisMint(recipient, TESTNET_FAUCET_UNITS);
  faucetFunded.credit(recipient, TESTNET_FAUCET_UNITS);

  assert.equal(genesisFunded.balanceOf(recipient), faucetFunded.balanceOf(recipient));
  assert.notEqual(ledgerRootV2(genesisFunded), ledgerRootV2(faucetFunded));
});

test("V2 certified block commits Testnet Genesis faucet allocations and replay guards", async () => {
  const chainId = "snn-state-root-v2-genesis-faucet-test";
  const recipient = await makeAccount(chainId);
  const s = await setup({ chainId, allocations: [recipient.address] });
  assert.equal(s.state.ledger.balanceOf(recipient.address), TESTNET_FAUCET_UNITS);

  const proposal = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
  });
  const sealed = await attachStateRoot(s.state, proposal, s.genesis, s.config);
  const mined = withWork(sealed, s.config, s.genesis);
  const block = await certify(mined, s.keys, s.config.chainId);
  const committed = await applyCommitted(s.state, block, s.genesis, s.config);
  assert.equal(
    compositeStateRootV2(
      committed.ledger, committed.stakes, committed.jailed, committed.evm.root(),
    ),
    block.stateRoot,
  );

  const replayed = await replayChain([s.genesis, block], s.config);
  assert.equal(replayed.ledger.balanceOf(recipient.address), TESTNET_FAUCET_UNITS);
  assert.throws(
    () => replayed.ledger.credit(recipient.address, TESTNET_FAUCET_UNITS),
    (error) => error.code === "FAUCET_USED",
  );
  assert.equal(
    compositeStateRootV2(replayed.ledger, replayed.stakes, replayed.jailed, replayed.evm.root()),
    block.stateRoot,
  );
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

test("independent V2 nodes accept the same certified block and compute identical roots", async () => {
  const firstDir = mkdtempSync(join(tmpdir(), "snn-state-root-v2-node-a-"));
  const secondDir = mkdtempSync(join(tmpdir(), "snn-state-root-v2-node-b-"));
  let firstNode;
  let secondNode;
  try {
    const s = await setup();
    firstNode = new ChainNode({ dataDir: firstDir, genesis: s.config });
    secondNode = new ChainNode({ dataDir: secondDir, genesis: s.config });
    await firstNode.init();
    await secondNode.init();

    const proposal = await firstNode.assemble([]);
    const block = await certify(proposal, s.keys, s.config.chainId);
    const nextState = await applyCommitted(
      firstNode.state, block, firstNode.tip, s.config, firstNode.blocks,
    );
    await firstNode.commitBlock(block, nextState);

    const received = await secondNode.receiveBlock(block);
    assert.equal(received.accepted, true);
    assert.equal(firstNode.tip.hash, secondNode.tip.hash);
    assert.equal(firstNode.tip.stateRoot, secondNode.tip.stateRoot);
    assert.equal(
      compositeStateRootV2(
        firstNode.state.ledger, firstNode.state.stakes, firstNode.state.jailed, firstNode.state.evm.root(),
      ),
      compositeStateRootV2(
        secondNode.state.ledger, secondNode.state.stakes, secondNode.state.jailed, secondNode.state.evm.root(),
      ),
    );
  } finally {
    if (firstNode) await firstNode.close();
    if (secondNode) await secondNode.close();
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  }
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


test("V2 block commitment tracks real validator slashing and jailed status", async () => {
  const s = await setup();
  const firstProposal = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
  });
  const firstSealed = await attachStateRoot(s.state, firstProposal, s.genesis, s.config);
  const firstMined = withWork(firstSealed, s.config, s.genesis);
  const firstBlock = await certify(firstMined, s.keys, s.config.chainId);
  const firstState = await applyCommitted(s.state, firstBlock, s.genesis, s.config);

  const offender = s.keys[0];
  const conflictingHash = "a".repeat(64);
  const evidence = {
    type: "prevote",
    validator: offender.publicKey,
    height: 1,
    round: 0,
    blockA: firstBlock.hash,
    signatureA: await signText(
      offender.privateKeyDer,
      voteMessage(s.config.chainId, "prevote", 1, 0, firstBlock.hash),
    ),
    blockB: conflictingHash,
    signatureB: await signText(
      offender.privateKeyDer,
      voteMessage(s.config.chainId, "prevote", 1, 0, conflictingHash),
    ),
  };
  const secondProposal = buildBlock({
    height: 2,
    timestamp: T0 + 2,
    prevHash: firstBlock.hash,
    txs: [],
    evidence: [evidence],
  });
  const secondSealed = await attachStateRoot(firstState, secondProposal, firstBlock, s.config, [s.genesis, firstBlock]);
  const secondMined = withWork(secondSealed, s.config, firstBlock, [s.genesis, firstBlock]);
  const secondBlock = await certify(secondMined, s.keys, s.config.chainId);
  const secondState = await applyCommitted(
    firstState,
    secondBlock,
    firstBlock,
    s.config,
    [s.genesis, firstBlock],
  );

  assert.equal(secondState.jailed.has(offender.publicKey), true);
  assert.equal(
    secondState.stakes.get(offender.publicKey),
    BigInt(DEFAULT_STAKE) - (BigInt(DEFAULT_STAKE) * 5n) / 100n,
  );
  assert.equal(
    compositeStateRootV2(
      secondState.ledger,
      secondState.stakes,
      secondState.jailed,
      secondState.evm.root(),
    ),
    secondBlock.stateRoot,
    "the committed V2 root includes the actual slashed stake and jailed flag",
  );
  const replayed = await replayChain([s.genesis, firstBlock, secondBlock], s.config);
  assert.equal(
    compositeStateRootV2(replayed.ledger, replayed.stakes, replayed.jailed, replayed.evm.root()),
    secondBlock.stateRoot,
  );
});


test("V2 restart refuses a persisted block whose committed state root was altered and preserves evidence", async () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-state-root-v2-corrupt-restart-"));
  let node;
  try {
    const s = await setup();
    node = new ChainNode({ dataDir: dir, genesis: s.config });
    await node.init();
    const proposed = await node.assemble([]);
    const block = await certify(proposed, s.keys, s.config.chainId);
    const nextState = await applyCommitted(node.state, block, node.tip, s.config, node.blocks);
    await node.commitBlock(block, nextState);
    await node.close();
    node = null;

    const chainPath = join(dir, "chain.json");
    const stored = JSON.parse(readFileSync(chainPath, "utf8"));
    const altered = { ...stored.blocks[1], stateRoot: "0x" + "f".repeat(64) };
    altered.hash = blockHashOf(altered);
    stored.blocks[1] = await certify(altered, s.keys, s.config.chainId);
    writeFileSync(chainPath, JSON.stringify(stored));
    const corruptedBytes = readFileSync(chainPath);

    const reopened = new ChainNode({ dataDir: dir, genesis: s.config });
    await assert.rejects(reopened.init(), (err) => err.code === "BAD_STATE_ROOT");
    assert.deepEqual(readFileSync(chainPath), corruptedBytes, "startup must not overwrite corrupted evidence");
    await reopened.close();
  } finally {
    if (node) await node.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("V2 block commitment tracks a real SNN transfer and replay reproduces it", async () => {
  const chainId = "snn-state-root-v2-transfer-test";
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const s = await setup({ chainId, allocations: [alice.address, bob.address] });
  const genesisRoot = compositeStateRootV2(s.state.ledger, s.state.stakes, s.state.jailed, s.state.evm.root());
  const tx = await signedTransfer(alice, bob.address, "1", 0);
  const proposal = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [tx],
  });
  const sealed = await attachStateRoot(s.state, proposal, s.genesis, s.config);
  const mined = withWork(sealed, s.config, s.genesis);
  const block = await certify(mined, s.keys, s.config.chainId);
  const next = await applyCommitted(s.state, block, s.genesis, s.config);

  assert.notEqual(block.stateRoot, genesisRoot);
  assert.equal(next.ledger.balanceOf(bob.address), s.state.ledger.balanceOf(bob.address) + 1_000_000n);
  const replayed = await replayChain([s.genesis, block], s.config);
  assert.equal(
    compositeStateRootV2(replayed.ledger, replayed.stakes, replayed.jailed, replayed.evm.root()),
    block.stateRoot,
  );
});


test("V2 block commitment tracks a real EVM transfer and replay reproduces it", async () => {
  const sender = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
  const recipient = "0x1111111111111111111111111111111111111111";
  const privateKey = new Uint8Array(32);
  privateKey[31] = 1;
  const s = await setup({
    chainId: "snn-state-root-v2-evm-transfer-test",
    evmChainId: Number(EVM_CHAIN_IDS.testnet),
    evmAllocations: { [sender]: (10n * BASE_PER_SNN).toString() },
  });
  const genesisRoot = compositeStateRootV2(
    s.state.ledger, s.state.stakes, s.state.jailed, s.state.evm.root(),
  );
  const signed = signTransfer({
    privateKey,
    nonce: 0,
    gasLimit: INTRINSIC_GAS,
    to: recipient,
    value: BASE_PER_SNN,
    chainId: EVM_CHAIN_IDS.testnet,
  });
  const entry = {
    nonce: signed.nonce.toString(),
    gasLimit: signed.gasLimit.toString(),
    to: signed.to.toString().toLowerCase(),
    value: signed.value.toString(),
    v: signed.v.toString(),
    r: signed.r.toString(),
    s: signed.s.toString(),
  };
  const proposal = buildBlock({
    height: 1,
    timestamp: T0 + 1,
    prevHash: s.genesis.hash,
    txs: [],
    evmTxs: [entry],
  });
  const sealed = await attachStateRoot(s.state, proposal, s.genesis, s.config);
  const mined = withWork(sealed, s.config, s.genesis);
  const block = await certify(mined, s.keys, s.config.chainId);
  const next = await applyCommitted(s.state, block, s.genesis, s.config);

  assert.notEqual(block.stateRoot, genesisRoot);
  assert.equal(next.evm.get(sender).nonce, 1);
  assert.equal(next.evm.get(recipient).balance, BASE_PER_SNN);
  assert.equal(
    compositeStateRootV2(next.ledger, next.stakes, next.jailed, next.evm.root()),
    block.stateRoot,
  );
  const replayed = await replayChain([s.genesis, block], s.config);
  assert.equal(
    compositeStateRootV2(replayed.ledger, replayed.stakes, replayed.jailed, replayed.evm.root()),
    block.stateRoot,
  );
});


test("V2 ledger commitment distinguishes treasury withdrawal replay ids with identical balances", () => {
  const treasury = "snn1" + "a".repeat(40);
  const recipient = "snn1" + "b".repeat(40);
  const first = new Ledger("snn-v2-withdrawal-commitment");
  const second = new Ledger("snn-v2-withdrawal-commitment");

  for (const ledger of [first, second]) {
    ledger.genesisMint(treasury, 100n);
  }
  first.protocolMove({ from: treasury, to: recipient, amount: 25n, withdrawalId: 41 });
  second.protocolMove({ from: treasury, to: recipient, amount: 25n, withdrawalId: 42 });

  assert.equal(first.balanceOf(treasury), second.balanceOf(treasury));
  assert.equal(first.balanceOf(recipient), second.balanceOf(recipient));
  assert.notEqual(ledgerRootV2(first), ledgerRootV2(second));
});
