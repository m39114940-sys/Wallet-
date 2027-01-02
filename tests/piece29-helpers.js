// Shared deterministic setup for Piece 29 economics verification tests.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/chain-node.js";
import { createGenesisConfig, applyBlock, voteMessage } from "../chain/core.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { signText } from "../chain/crypto.js";
import { makeAccount } from "./helpers.js";

export const SNN = 1_000_000n;
export const MAX_SUPPLY = 100_000_000n * SNN;
export const EASY = "0000" + "f".repeat(60);
export const T0 = 1_700_000_000;

// Zero mining reward isolates fee accounting from pool-funded issuance.
export const ZERO_MINING = Object.freeze({
  initialRewardMicro: "0",
  halvingBlocks: "300000",
  budgetMicro: "0",
  tailRewardMicro: "0",
  tailBlocks: "600000",
  maxPeriods: "9",
});

export function stopAndRelease(node) {
  try { node.stop(); } catch { /* test cleanup */ }
  try { if (node.storageLock && node.storageLock.token !== null) node.storageLock.release(); } catch { /* test cleanup */ }
}

export function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

export async function makeEconomicsSetup({
  chainId,
  blockCapacity = "10",
  miningParams = ZERO_MINING,
  validatorCount = 1,
  maxShareBps = validatorCount === 1 ? 10_000 : 4_000,
  poolUnits = 1_000_000n * SNN,
  aliceUnits = 30_000_000n * SNN,
  carolUnits = 10_000_000n * SNN,
  daveUnits = 5_000_000n * SNN,
  blockLimits = undefined,
  maxMempoolBytes = undefined,
  maxMempoolEntries = undefined,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "snn-p29-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const carol = await makeAccount(chainId);
  const dave = await makeAccount(chainId);
  const fee = await makeAccount(chainId);
  const treasury = await makeAccount(chainId);
  const pool = await makeAccount(chainId);
  const keys = [];
  for (let i = 0; i < validatorCount; i++) keys.push(await generateValidatorKey());

  const treasuryUnits = MAX_SUPPLY - aliceUnits - carolUnits - daveUnits - poolUnits;
  if (treasuryUnits < 0n) throw new Error("allocation exceeds max supply");
  const unlocked = { cliffBlocks: "0", cliffReleaseBps: "10000", durationBlocks: "0" };
  const genesisAllocations = [
    { address: alice.address, units: aliceUnits.toString(), vesting: unlocked },
    { address: carol.address, units: carolUnits.toString(), vesting: unlocked },
    { address: dave.address, units: daveUnits.toString(), vesting: unlocked },
    { address: pool.address, units: poolUnits.toString(), vesting: unlocked },
    ...(treasuryUnits > 0n ? [{ address: treasury.address, units: treasuryUnits.toString(), vesting: unlocked }] : []),
  ].filter((entry) => BigInt(entry.units) > 0n);

  const econ = {
    feeModel: "v1.1",
    sendFeeMicro: "1000",
    maxSendFeeMicro: "10000",
    executionPricePer100UnitsMicro: "1",
    feeSplitBps: { validators: "9000", securityTreasury: "500", burn: "500" },
    issuancePool: poolUnits.toString(),
    blockCapacity: String(blockCapacity),
    blocksPerPeriod: "4",
    feeAddress: fee.address,
    treasuryAddress: treasury.address,
    poolAddress: pool.address,
    miningParams: Object.fromEntries(Object.entries(miningParams).map(([key, value]) => [key, String(value)])),
    genesisAllocations,
  };
  const genesis = createGenesisConfig({
    chainId,
    timestamp: T0,
    allocations: [],
    validators: keys.map((key) => ({ publicKey: key.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps,
    rules: "hybrid-v1",
    powTarget: EASY,
    stateRootV1: true,
    economics: econ,
    ...(blockLimits !== undefined ? { blockLimits } : {}),
  });
  const node = new ChainNode({
    dataDir: dir,
    genesis,
    validator: keys[0],
    ...(maxMempoolBytes !== undefined ? { maxMempoolBytes } : {}),
    ...(maxMempoolEntries !== undefined ? { maxMempoolEntries } : {}),
  });
  await node.init();
  return { dir, genesis, keys, alice, bob, carol, dave, fee, treasury, pool, node };
}

export async function reopenNode(setup, options = {}) {
  stopAndRelease(setup.node);
  const node = new ChainNode({ dataDir: setup.dir, genesis: setup.genesis, validator: setup.keys[0], ...options });
  await node.init();
  return node;
}

export async function certifyBlock(block, keys, chainId, signerCount = keys.length, round = 0) {
  const signatures = [];
  for (const key of keys.slice(0, signerCount)) {
    const signature = await signText(
      key.privateKeyDer,
      voteMessage(chainId, "precommit", block.height, round, block.hash),
    );
    signatures.push({ validator: key.publicKey, signature });
  }
  return { ...block, certificate: { round, signatures } };
}

// Assembles, applies, certifies and commits one block through ChainNode.
export async function commitNext(setup, { signerCount = setup.keys.length, round = 0 } = {}) {
  const block = await setup.node.assemble([]);
  const nextState = await applyBlock(setup.node.state, block, setup.node.tip, setup.genesis, setup.node.blocks);
  const certified = await certifyBlock(block, setup.keys, setup.genesis.chainId, signerCount, round);
  await setup.node.commitBlock(certified, nextState);
  return { block: certified, state: nextState };
}

export function snapshotBalances(node, addresses) {
  return Object.fromEntries(addresses.map((address) => [address, node.state.ledger.balanceOf(address)]));
}

export function balanceDeltas(before, after) {
  const out = {};
  for (const address of Object.keys(before)) out[address] = after[address] - before[address];
  return out;
}
