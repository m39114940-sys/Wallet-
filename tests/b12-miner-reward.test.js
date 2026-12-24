import { test } from "node:test";
import assert from "node:assert/strict";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { signText } from "../chain/crypto.js";
import { miningRewardAt } from "../econ/mining-emission.js";
import { applyBlock, attachStateRoot, buildBlock, createGenesisConfig, genesisBlock, genesisState, voteMessage, withWork } from "../chain/core.js";

const CHAIN = "snn-b12-reward";
const T0 = 1_700_000_000;
const EASY = "0000" + "f".repeat(60);

async function setup() {
  const fee = (await (await import("./helpers.js")).makeAccount(CHAIN)).address;
  const treasury = (await (await import("./helpers.js")).makeAccount(CHAIN)).address;
  const pool = (await (await import("./helpers.js")).makeAccount(CHAIN)).address;
  const alice = (await (await import("./helpers.js")).makeAccount(CHAIN)).address;
  const keys = [];
  for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
  const econ = {
    feeModel: "v1.1", sendFeeMicro: "1000", maxSendFeeMicro: "10000", executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: "60000000000000", blockCapacity: "10", blocksPerPeriod: "4",
    feeAddress: fee, treasuryAddress: treasury, poolAddress: pool,
    genesisAllocations: [
      { address: alice, units: "40000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
      { address: pool, units: "60000000000000", vesting: { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" } },
    ],
  };
  const config = createGenesisConfig({ chainId: CHAIN, timestamp: T0, allocations: [], validators: keys.map(k => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })), maxShareBps: 4000, rules: "hybrid-v1", powTarget: EASY, stateRootV1: true, economics: econ });
  return { fee, treasury, pool, alice, keys, config, state0: genesisState(config), genesis: genesisBlock(config) };
}

async function certify(block, keys) {
  const signatures = [];
  for (const i of [0, 1, 2]) signatures.push({ validator: keys[i].publicKey, signature: await signText(keys[i].privateKeyDer, (await import("../chain/crypto.js")).voteMessage ? "" : "") });
  return null;
}

test("mined block pays reward from pool and supply unchanged", async () => {
  const s = await setup();
  const poolBefore = s.state0.ledger.balanceOf(s.pool);
  const { signText } = await import("../chain/crypto.js");
  const { voteMessage } = await import("../chain/core.js");
  const block = await (async () => {
    const { attachStateRoot, buildBlock, withWork } = await import("../chain/core.js");
    const b = buildBlock({ height: 1, timestamp: T0 + 10, prevHash: s.genesis.hash, txs: [] });
    const withRoot = await attachStateRoot(s.state0, b, s.genesis, s.config);
    return withWork(withRoot, s.config, s.genesis);
  })();
  const signatures = [];
  for (const i of [0, 1, 2]) signatures.push({ validator: s.keys[i].publicKey, signature: await signText(s.keys[i].privateKeyDer, voteMessage(CHAIN, "precommit", block.height, 0, block.hash)) });
  const certified = { ...block, certificate: { round: 0, signatures } };
  const state1 = await applyBlock(s.state0, certified, s.genesis, s.config);
  const reward = miningRewardAt(1n);
  assert.equal(state1.ledger.balanceOf(s.pool), poolBefore - reward);
  // supply unchanged
  assert.equal(state1.ledger.totalBalance([]), s.state0.ledger.totalBalance([]));
});