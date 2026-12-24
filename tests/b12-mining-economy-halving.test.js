import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { signText } from "../chain/crypto.js";
import {
  applyBlock, attachStateRoot, buildBlock, createGenesisConfig, ECON_MAX_SUPPLY,
  genesisBlock, genesisState, voteMessage, withWork,
} from "../chain/core.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const CHAIN = "snn-b12-halving";
const T0 = 1_700_000_000;
const EASY = "0000" + "f".repeat(60);

async function setup() {
  const alice = await makeAccount(CHAIN);
  const fee = await makeAccount(CHAIN);
  const treasury = await makeAccount(CHAIN);
  const pool = await makeAccount(CHAIN);
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const econ = {
    feeModel: "v1.1",
    sendFeeMicro: "1000",
    maxSendFeeMicro: "10000",
    executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: "60000000000000",
    blockCapacity: "10",
    blocksPerPeriod: "4",
    feeAddress: fee.address,
    treasuryAddress: treasury.address,
    poolAddress: pool.address,
    miningParams: { initialRewardMicro: "100000000", halvingBlocks: "4", budgetMicro: "60000000000000", tailRewardMicro: "390625", tailBlocks: "4", maxPeriods: "9" },
    genesisAllocations: [
      { address: alice.address, units: "12000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: pool.address, units: "60000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: treasury.address, units: "28000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
    ],
  };
  const config = createGenesisConfig({
    chainId: CHAIN, timestamp: T0, allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000, rules: "hybrid-v1", powTarget: EASY,
    stateRootV1: true, economics: econ,
  });
  return { alice, fee, treasury, pool, keys, config, state0: genesisState(config), genesis: genesisBlock(config) };
}

async function certify(block, keys) {
  const signatures = [];
  for (const i of [0, 1, 2]) {
    signatures.push({ validator: keys[i].publicKey, signature: await signText(keys[i].privateKeyDer, voteMessage(CHAIN, "precommit", block.height, 0, block.hash)) });
  }
  return { ...block, certificate: { round: 0, signatures } };
}

async function seal(state, block, parent, config) {
  const withRoot = await attachStateRoot(state, block, parent, config);
  return withWork(withRoot, config, parent);
}

test("mining across a halving keeps supply at cap", async () => {
  const s = await setup();
  assert.equal(s.state0.ledger.totalBalance([]), ECON_MAX_SUPPLY);
  let state = s.state0;
  let parent = s.genesis;
  for (let h = 1; h <= 6; h++) {
    const block = await seal(state, buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 10, prevHash: parent.hash, txs: [] }), parent, s.config);
    const certified = await certify(block, s.keys);
    state = await applyBlock(state, certified, parent, s.config);
    parent = certified;
    assert.ok(state.ledger.totalBalance([]) <= ECON_MAX_SUPPLY, `supply exceeded cap at height ${h}`);
  }
  assert.equal(state.ledger.totalBalance([]), ECON_MAX_SUPPLY);
});
