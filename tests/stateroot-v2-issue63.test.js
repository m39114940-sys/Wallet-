// Issue #63 completeness checks for the opt-in stateRootV2 commitment:
// - every committed component changes the V2 root (ledger balance/nonce, stake, jailed, EVM account, version tag);
// - V1 and V2 are domain-separated, so the same state never produces the same root under two versions;
// - a fixed legacy V1 chain captured from the pre-V2 commit replays byte-for-byte on current main;
// - V2 stays opt-in: without an explicit Genesis flag the chain has no root version and V1 is unchanged;
// - a block that carries a V1 root on an explicitly V2 chain is rejected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Ledger } from "../js/ledger.js";
import { EvmAccounts } from "../evm/state.js";
import { canonicalJson, sha256Hex } from "../chain/crypto.js";
import {
  applyBlock,
  attachStateRoot,
  blockHashOf,
  buildBlock,
  createGenesisConfig,
  genesisBlock,
  genesisState,
  hasStateRoot,
  replayChain,
  stateRootOf,
  validateGenesis,
  withWork,
} from "../chain/core.js";
import {
  COMPOSITE_ROOT_DOMAIN,
  LEDGER_ROOT_DOMAIN,
  compositeStateRoot,
  ledgerRoot,
} from "../chain/stateroot.js";
import {
  LEDGER_ROOT_V2_DOMAIN,
  STATE_ROOT_V2_DOMAIN,
  VALIDATOR_ROOT_V2_DOMAIN,
  compositeStateRootV2,
  ledgerRootV2,
  validatorRootV2,
} from "../chain/stateroot-v2.js";

const A = "snn1" + "a".repeat(40);
const B = "snn1" + "b".repeat(40);
const K1 = "1".repeat(64);
const K2 = "2".repeat(64);
const EVM_A = "0x" + "1".repeat(40);
const FIXTURE = fileURLToPath(new URL("./fixtures/stateroot-v1-golden-chain.json", import.meta.url));

function baseLedger() {
  const ledger = new Ledger("snn-v2-issue63");
  ledger.genesisMint(A, 10_000n);
  ledger.genesisMint(B, 20_000n);
  return ledger;
}

test("stateRootV2 commits to every listed component and the version tag", () => {
  const ledger = baseLedger();
  const stakes = new Map([[K1, 100n], [K2, 200n]]);
  const jailed = new Set();
  const evm = EvmAccounts.fromAllocations({ [EVM_A]: "1000" });
  const root = compositeStateRootV2(ledger, stakes, jailed, evm.root());

  const changedBalance = baseLedger();
  changedBalance.genesisMint(A, 10_001n);
  assert.notEqual(compositeStateRootV2(changedBalance, stakes, jailed, evm.root()), root);

  const changedStake = new Map([[K1, 101n], [K2, 200n]]);
  assert.notEqual(compositeStateRootV2(ledger, changedStake, jailed, evm.root()), root);

  const changedJail = new Set([K1]);
  assert.notEqual(compositeStateRootV2(ledger, stakes, changedJail, evm.root()), root);

  const changedEvmBalance = EvmAccounts.fromAllocations({ [EVM_A]: "1001" });
  assert.notEqual(changedEvmBalance.root(), evm.root());
  assert.notEqual(compositeStateRootV2(ledger, stakes, jailed, changedEvmBalance.root()), root);

  const changedEvmNonce = EvmAccounts.fromAllocations({ [EVM_A]: "1000" });
  changedEvmNonce.bumpNonce(EVM_A);
  assert.notEqual(changedEvmNonce.root(), evm.root());
  assert.notEqual(compositeStateRootV2(ledger, stakes, jailed, changedEvmNonce.root()), root);
});

test("stateRootV2 version tag is domain-separated from V1 and from any other version string", () => {
  const ledger = baseLedger();
  const stakes = new Map([[K1, 100n], [K2, 200n]]);
  const jailed = new Set();
  const evmRoot = new EvmAccounts().root();

  const v1Root = compositeStateRoot(ledger, evmRoot);
  const v2Root = compositeStateRootV2(ledger, stakes, jailed, evmRoot);
  assert.notEqual(v2Root, v1Root, "the same state must not hash to the same root in V1 and V2");

  // Domain constants are fixed protocol values and must not collide across components or versions.
  assert.equal(new Set([
    LEDGER_ROOT_DOMAIN,
    COMPOSITE_ROOT_DOMAIN,
    LEDGER_ROOT_V2_DOMAIN,
    VALIDATOR_ROOT_V2_DOMAIN,
    STATE_ROOT_V2_DOMAIN,
  ]).size, 5);

  // Recomputing the V2 preimage with a different version domain changes the root.
  const v2Preimage = {
    domain: STATE_ROOT_V2_DOMAIN,
    ledger: ledgerRootV2(ledger),
    validators: validatorRootV2(stakes, jailed),
    evm: evmRoot,
  };
  assert.equal(sha256Hex(canonicalJson(v2Preimage)), v2Root);
  assert.notEqual(
    sha256Hex(canonicalJson({ ...v2Preimage, domain: "snn-state-v3" })),
    v2Root,
  );
});

test("V2 stays opt-in: Genesis V1 remains the default and unknown versions fail closed", () => {
  const base = {
    chainId: "snn-v2-opt-in-test",
    timestamp: 1_700_000_000,
    allocations: [],
    validators: [{ publicKey: K1, stake: "1000000000" }],
    maxShareBps: 4000,
    rules: "hybrid-v1",
    powTarget: "f".repeat(64),
  };

  const legacy = createGenesisConfig(base);
  assert.equal(hasStateRoot(legacy), false);
  assert.equal(legacy.stateRootVersion, undefined);

  const v1 = createGenesisConfig({ ...base, stateRootV1: true });
  assert.equal(hasStateRoot(v1), true);
  assert.equal(v1.stateRootVersion, undefined);

  const v2 = createGenesisConfig({ ...base, stateRootVersion: 2 });
  validateGenesis(v2);
  assert.equal(v2.stateRootVersion, 2);

  const v1Root = stateRootOf(genesisState(v1), v1);
  const v2Root = stateRootOf(genesisState(v2), v2);
  assert.notEqual(v1Root, v2Root);

  assert.throws(
    () => validateGenesis({ ...v2, stateRootVersion: 3 }),
    (error) => error.code === "BAD_GENESIS",
  );
  assert.throws(
    () => validateGenesis({ ...v2, stateRootV1: true }),
    (error) => error.code === "BAD_GENESIS",
  );
});

test("legacy V1 chain captured from the pre-V2 commit replays unchanged", async () => {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));
  const config = fixture.config;
  assert.equal(fixture.capturedFrom, "b8cc774d92285e8c4f9529626fc66fbfb641a6a8");
  assert.equal(config.stateRootV1, true);
  assert.equal(config.stateRootVersion, undefined, "legacy V1 chains must not select V2");

  const builtGenesis = genesisBlock(config);
  assert.equal(builtGenesis.hash, fixture.genesis.hash);
  assert.equal(builtGenesis.hash, fixture.expected.genesisHash);

  // The recorded genesis state root was computed by the pre-V2 code under V1 rules.
  const genesis = genesisState(config);
  assert.equal(compositeStateRoot(genesis.ledger, genesis.evm.root()), fixture.expected.genesisStateRoot);

  // Replay the captured history on current main with no V2 code path involved.
  const history = [fixture.genesis, ...fixture.blocks];
  const replayed = await replayChain(history, config);
  fixture.blocks.forEach((block, index) => {
    assert.equal(block.hash, fixture.expected.blockHashes[index]);
    assert.equal(block.stateRoot, fixture.expected.blockStateRoots[index]);
  });
  assert.deepEqual(
    Object.fromEntries(Object.keys(fixture.expected.finalBalances)
      .map((address) => [address, replayed.ledger.balanceOf(address).toString()])),
    fixture.expected.finalBalances,
  );
  assert.equal(ledgerRoot(replayed.ledger), fixture.expected.finalLedgerRootV1);
  assert.equal(
    compositeStateRoot(replayed.ledger, replayed.evm.root()),
    fixture.expected.finalStateRootV1,
  );

  // V2 is not silently identical: the same legacy state has a different V2 root.
  assert.notEqual(
    compositeStateRootV2(replayed.ledger, replayed.stakes, replayed.jailed, replayed.evm.root()),
    fixture.expected.finalStateRootV1,
  );
});

test("a block carrying a V1 root is rejected on an explicitly V2 chain", async () => {
  const config = createGenesisConfig({
    chainId: "snn-v2-reject-v1-root-test",
    timestamp: 1_700_000_000,
    allocations: [],
    validators: [{ publicKey: K1, stake: "1000000000" }],
    maxShareBps: 10_000,
    rules: "hybrid-v1",
    powTarget: "f".repeat(64),
    stateRootVersion: 2,
  });
  validateGenesis(config);
  const genesis = genesisBlock(config);
  const state = genesisState(config);
  const proposal = buildBlock({ height: 1, timestamp: 1_700_000_001, prevHash: genesis.hash, txs: [] });
  const sealed = await attachStateRoot(state, proposal, genesis, config);
  assert.equal(
    sealed.stateRoot,
    compositeStateRootV2(state.ledger, state.stakes, state.jailed, state.evm.root()),
  );
  const next = await applyBlock(state, withWork(sealed, config, genesis), genesis, config);
  const v1Root = compositeStateRoot(next.ledger, next.evm.root());
  assert.notEqual(v1Root, sealed.stateRoot);

  const tampered = { ...sealed, stateRoot: v1Root };
  tampered.hash = blockHashOf(tampered);
  await assert.rejects(
    applyBlock(state, withWork(tampered, config, genesis), genesis, config),
    (error) => error.code === "BAD_STATE_ROOT",
  );
});
