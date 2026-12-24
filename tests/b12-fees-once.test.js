import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { signText } from "../chain/crypto.js";
import { applyBlock, applyUserTx, attachStateRoot, buildBlock, createGenesisConfig, genesisBlock, genesisState, voteMessage, withWork } from "../chain/core.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const CHAIN = "snn-b12-fees";
const T0 = 1_700_000_000;
const EASY = "0000" + "f".repeat(60);

async function setup() {
  const alice = await makeAccount(CHAIN);
  const bob = await makeAccount(CHAIN);
  const fee = await makeAccount(CHAIN);
  const treasury = await makeAccount(CHAIN);
  const pool = await makeAccount(CHAIN);
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const econ = {
    feeModel: "v1.1", sendFeeMicro: "1000", maxSendFeeMicro: "10000", executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: "1000000000000", blockCapacity: "10", blocksPerPeriod: "4",
    feeAddress: fee.address, treasuryAddress: treasury.address, poolAddress: pool.address,
    genesisAllocations: [
      { address: alice.address, units: "50000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: pool.address, units: "1000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: treasury.address, units: "49000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
    ],
  };
  const config = createGenesisConfig({ chainId: CHAIN, timestamp: T0, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: EASY, stateRootV1: true, economics: econ });
  return { alice, bob, fee, treasury, pool, keys, config, state0: genesisState(config), genesis: genesisBlock(config) };
}

async function certify(block, keys) {
  const signatures = [];
  for (const i of [0, 1, 2]) signatures.push({ validator: keys[i].publicKey, signature: await signText(keys[i].privateKeyDer, voteMessage(CHAIN, "precommit", block.height, 0, block.hash)) });
  return { ...block, certificate: { round: 0, signatures } };
}
async function seal(state, block, parent, config) {
  const withRoot = await attachStateRoot(state, block, parent, config);
  return withWork(withRoot, config, parent);
}

test("rejected transaction charges no fee", async () => {
  const s = await setup();
  const big = await signedTransfer(s.alice, s.bob.address, "999999999", 0);
  await assert.rejects(applyUserTx(s.state0, big, s.config, 1000n, 1));
  assert.equal(s.state0.ledger.balanceOf(s.config.economics.feeAddress), 0n);
});

test("retried transaction is not charged twice", async () => {
  const s = await setup();
  const pay = await signedTransfer(s.alice, s.bob.address, "1", 0);
  const block = await seal(s.state0, buildBlock({ height: 1, timestamp: T0 + 10, prevHash: s.genesis.hash, txs: [pay] }), s.genesis, s.config);
  const certified = await certify(block, s.keys);
  const state1 = await applyBlock(s.state0, certified, s.genesis, s.config);
  // retry same tx (nonce 0) should fail
  await assert.rejects(applyUserTx(state1, pay, s.config, 0n, 2));
  // fee address drained to 0 after settle
  assert.equal(state1.ledger.balanceOf(s.config.economics.feeAddress), 0n);
});