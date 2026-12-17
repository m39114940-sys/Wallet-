// The 100,000,000 SNN ceiling as a hard rule: distribution, vesting locks and rewards must never
// push total supply above ECON_MAX_SUPPLY, and nothing else may be minted outside the rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { signText } from "../chain/crypto.js";
import {
  applyBlock, applyUserTx, attachStateRoot, buildBlock, createGenesisConfig, ECON_MAX_SUPPLY,
  genesisBlock, genesisState, lockedAt, replayChain, validateGenesis, voteMessage, withWork,
} from "../chain/core.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const CHAIN = "snn-max-supply-test";
const T0 = 1_700_000_000;
const EASY = "0000" + "f".repeat(60);
const UNLOCKED = { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" };

// A fixture chain whose whole 100M supply is allocated at genesis and which is already past the
// emission era (emissionBlocks 0), so every block after genesis is post-emission issuance.
async function setup({ postCapBps = "10000", postTargetPerPeriod = "4000000", lockedShare = 0n, economics = true } = {}) {
  const alice = await makeAccount(CHAIN);
  const bob = await makeAccount(CHAIN);
  const fee = await makeAccount(CHAIN);
  const treasury = await makeAccount(CHAIN);
  const pool = await makeAccount(CHAIN);
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  // Pool must hold exactly issuancePool units; the vesting lock is on a separate allocation.
  const poolUnits = 1n;
  const lockedUnits = lockedShare;
  const aliceUnits = ECON_MAX_SUPPLY - poolUnits - 1n - lockedUnits;
  const econ = {
    feeTiers: { quiet: "100", normal: "200", congested: "1000" },
    tierThresholdsBps: { normal: "2500", congested: "6000" },
    feeSplitBps: { validators: "8500", securityTreasury: "1000", burn: "500" },
    issuancePool: poolUnits.toString(),
    blockCapacity: "10",
    blocksPerPeriod: "4",
    securityTargetPerPeriod: "4000000",
    emissionBlocks: "0",
    periodsPerYear: "4",
    postTargetPerPeriod,
    postCapBps,
    feeAddress: fee.address,
    treasuryAddress: treasury.address,
    poolAddress: pool.address,
    genesisAllocations: [
      { address: alice.address, units: aliceUnits.toString(), vesting: UNLOCKED },
      { address: pool.address, units: poolUnits.toString(), vesting: UNLOCKED },
      { address: treasury.address, units: "1", vesting: UNLOCKED },
      ...(lockedUnits > 0n ? [{ address: bob.address, units: lockedUnits.toString(), vesting: { cliffBlocks: "1000000000000", cliffReleaseBps: "0", durationBlocks: "0" } }] : []),
    ],
  };
  const config = createGenesisConfig({
    chainId: CHAIN, timestamp: T0, allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000, rules: "hybrid-v1", powTarget: EASY,
    stateRootV1: true,
    ...(economics ? { economics: econ } : {}),
  });
  return { alice, bob, fee, treasury, pool, keys, config, state0: genesisState(config), genesis: genesisBlock(config) };
}

async function certify(block, keys) {
  const signatures = [];
  for (const i of [0, 1, 2]) {
    signatures.push({
      validator: keys[i].publicKey,
      signature: await signText(keys[i].privateKeyDer, voteMessage(CHAIN, "precommit", block.height, 0, block.hash)),
    });
  }
  return { ...block, certificate: { round: 0, signatures } };
}

async function seal(state, block, parent, config) {
  const withRoot = await attachStateRoot(state, block, parent, config);
  return withWork(withRoot, config, parent);
}

// Mines `n` blocks with no transactions, each carried forward as the next parent.
async function mineEmpty(s, fromState, fromBlock, n) {
  let state = fromState;
  let parent = fromBlock;
  let block;
  for (let h = 1; h <= n; h++) {
    block = await seal(state, buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 10, prevHash: parent.hash, txs: [] }), parent, s.config);
    const certified = await certify(block, s.keys);
    state = await applyBlock(state, certified, parent, s.config);
    parent = certified;
  }
  return { state, block: parent };
}

test("genesis mints exactly the cap and rejects any other total", async () => {
  const s = await setup();
  assert.equal(s.state0.ledger.totalBalance([]), ECON_MAX_SUPPLY);
  const bad = { ...s.config, economics: { ...s.config.economics, genesisAllocations: s.config.economics.genesisAllocations.map((a, i) => (i === 0 ? { ...a, units: (BigInt(a.units) - 1n).toString() } : a)) } };
  assert.throws(() => validateGenesis(bad), (err) => err.code === "BAD_GENESIS");
});

test("post-emission rewards never push total supply above the 100,000,000 SNN cap", async () => {
  const s = await setup({ postCapBps: "10000", postTargetPerPeriod: "4000000" });
  const { state, block } = await mineEmpty(s, s.state0, s.genesis, 24);
  assert.equal(state.ledger.totalBalance([]), ECON_MAX_SUPPLY);
  // Every block after the ceiling is reached mints nothing further.
  const more = await mineEmpty(s, state, block, 8);
  assert.equal(more.state.ledger.totalBalance([]), ECON_MAX_SUPPLY);
  assert.equal(more.state.ledger.totalBalance([]) <= ECON_MAX_SUPPLY, true);
});

test("a burnt fee opens headroom under the cap, and issuance refills at most that headroom", async () => {
  // One transfer pays the quiet fee (100 units); 5% of it is burnt, opening 5 units of headroom.
  const s = await setup({ postCapBps: "10000", postTargetPerPeriod: "4000000" });
  const feeAccount = s.config.economics.feeAddress;
  assert.equal(s.state0.ledger.totalBalance([]), ECON_MAX_SUPPLY);

  const pay = await signedTransfer(s.alice, s.bob.address, "1", 0);
  const block1 = await seal(s.state0, buildBlock({ height: 1, timestamp: T0 + 10, prevHash: s.genesis.hash, txs: [pay] }), s.genesis, s.config);
  const c1 = await certify(block1, s.keys);
  const state1 = await applyBlock(s.state0, c1, s.genesis, s.config);

  // Supply is never above the cap: the burn opened room, issuance filled only that room.
  assert.equal(state1.ledger.totalBalance([]), ECON_MAX_SUPPLY);
  assert.equal(state1.ledger.balanceOf(feeAccount), 0n);

  // With a target too small to refill the headroom, supply ends strictly below the cap.
  const small = await setup({ postCapBps: "10000", postTargetPerPeriod: "8" });
  const pay2 = await signedTransfer(small.alice, small.bob.address, "1", 0);
  const b = await seal(small.state0, buildBlock({ height: 1, timestamp: T0 + 10, prevHash: small.genesis.hash, txs: [pay2] }), small.genesis, small.config);
  const cb = await certify(b, small.keys);
  const st = await applyBlock(small.state0, cb, small.genesis, small.config);
  assert.equal(st.ledger.totalBalance([]) < ECON_MAX_SUPPLY, true);
  assert.equal(st.ledger.totalBalance([]) <= ECON_MAX_SUPPLY, true);
});

test("locked allocations stay spendable only after release even beside issuance", async () => {
  const s = await setup({ lockedShare: 1_000_000n });
  const { state } = await mineEmpty(s, s.state0, s.genesis, 4);
  // Bob's allocation is locked for a day; his balance exists but cannot be spent.
  assert.equal(state.ledger.balanceOf(s.bob.address), 1_000_000n);
  const entry = { units: 1_000_000n, cliff: 1_000_000_000_000n, cliffBps: 0n, duration: 0n };
  assert.equal(lockedAt(entry, 4), 1_000_000n);
  const early = await signedTransfer(s.bob, s.alice.address, "1", 0);
  await assert.rejects(applyUserTx(state, early, s.config, 0n, 4), (err) => err.code === "LOCKED_FUNDS");
});

test("replay reproduces the same supply and the cap holds across a replay", async () => {
  const s = await setup({ postCapBps: "10000", postTargetPerPeriod: "4000000" });
  const block1 = await seal(s.state0, buildBlock({ height: 1, timestamp: T0 + 10, prevHash: s.genesis.hash, txs: [] }), s.genesis, s.config);
  const c1 = await certify(block1, s.keys);
  const state1 = await applyBlock(s.state0, c1, s.genesis, s.config);
  const block2 = await seal(state1, buildBlock({ height: 2, timestamp: T0 + 20, prevHash: c1.hash, txs: [] }), c1, s.config);
  const c2 = await certify(block2, s.keys);
  const state2 = await applyBlock(state1, c2, c1, s.config);
  const replayed = await replayChain([s.genesis, c1, c2], s.config);
  assert.equal(replayed.ledger.totalBalance([]), state2.ledger.totalBalance([]));
  assert.equal(replayed.ledger.totalBalance([]) <= ECON_MAX_SUPPLY, true);
});
