// Piece 29 Phase 6.5: supply stays conserved and issuance follows the documented
// v1.1 schedule across many blocks, a restart and a full replay.
import { test } from "node:test";
import assert from "node:assert/strict";
import { replayChain } from "../chain/core.js";
import {
  DEFAULT_MINING_PARAMS,
  miningBudgetRemaining,
  miningBudgetSpent,
  miningRewardAt,
} from "../econ/mining-emission.js";
import { addressFromPublicKey, fromHex } from "../js/signing.js";
import {
  SNN,
  MAX_SUPPLY,
  cleanupDir,
  commitNext,
  makeEconomicsSetup,
  reopenNode,
  stopAndRelease,
} from "./piece29-helpers.js";
import { signedTransfer } from "./helpers.js";

test("P29 emission schedule numbers are unchanged and boundaries follow the documented rule", () => {
  assert.equal(DEFAULT_MINING_PARAMS.initialRewardMicro, 100n * SNN);
  assert.equal(DEFAULT_MINING_PARAMS.halvingBlocks, 300_000n);
  assert.equal(DEFAULT_MINING_PARAMS.budgetMicro, 60_000_000n * SNN);
  assert.equal(DEFAULT_MINING_PARAMS.tailRewardMicro, 390_625n);
  assert.equal(DEFAULT_MINING_PARAMS.tailBlocks, 600_000n);
  assert.equal(DEFAULT_MINING_PARAMS.maxPeriods, 9n);

  assert.equal(miningRewardAt(0n), 100n * SNN);
  assert.equal(miningRewardAt(1n), 100n * SNN);
  assert.equal(miningRewardAt(299_999n), 100n * SNN);
  assert.equal(miningRewardAt(300_000n), 50n * SNN);
  assert.equal(miningRewardAt(599_999n), 50n * SNN);
  assert.equal(miningRewardAt(600_000n), 25n * SNN);
  assert.equal(miningRewardAt(2_399_999n), 781_250n); // 0.78125 SNN in micro-SNN
  assert.equal(miningRewardAt(2_400_000n), 390_625n);
  assert.equal(miningRewardAt(2_999_999n), 390_625n);
  assert.equal(miningRewardAt(3_000_000n), 0n);
  assert.equal(miningRewardAt(3_000_001n), 0n);
  assert.equal(miningRewardAt(10_000_000n), 0n);

  assert.equal(miningBudgetSpent(0n), 0n);
  assert.equal(miningBudgetSpent(2_400_000n), 59_765_625n * SNN);
  assert.equal(miningBudgetSpent(3_000_000n), 60_000_000n * SNN);
  assert.equal(miningBudgetSpent(3_000_000n) - miningBudgetSpent(2_400_000n), 234_375n * SNN);
  assert.equal(miningBudgetSpent(3_000_000n), 600_000n * 390_625n + 59_765_625n * SNN);
  assert.equal(miningBudgetRemaining(3_000_000n), 0n);
  assert.equal(miningBudgetRemaining(3_500_000n), 0n);
  assert.equal(miningBudgetSpent(3_500_000n), 60_000_000n * SNN);

  // Current block-height convention starts paying at height 1, so the height-0
  // slot (100 SNN) stays in the pool after the last emitting height 2,999,999.
  const paidHeightsOneToEnd = miningBudgetSpent(3_000_000n) - miningRewardAt(0n);
  assert.equal(paidHeightsOneToEnd, 59_999_900n * SNN);
});

test("P29 supply is conserved across many blocks, restart and full replay with exact issuance and burn", async () => {
  const s = await makeEconomicsSetup({
    chainId: "snn-p29-supply",
    aliceUnits: 40_000_000n * SNN,
    carolUnits: 0n,
    daveUnits: 0n,
    poolUnits: 60_000_000n * SNN,
    miningParams: DEFAULT_MINING_PARAMS,
  });
  try {
    const validatorAddress = await addressFromPublicKey(fromHex(s.keys[0].publicKey));
    const tracked = [s.alice.address, s.bob.address, validatorAddress, s.pool.address, s.treasury.address, s.fee.address];

    assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY);
    assert.equal(s.node.state.ledger.balanceOf(s.pool.address), 60_000_000n * SNN);
    let expectedIssued = 0n;
    let expectedBurned = 0n;

    const commitAndCheckEmpty = async (height) => {
      const poolBefore = s.node.state.ledger.balanceOf(s.pool.address);
      const validatorBefore = s.node.state.ledger.balanceOf(validatorAddress);
      const supplyBefore = s.node.state.ledger.totalBalance([]);
      await commitNext(s);
      const reward = miningRewardAt(BigInt(height));
      expectedIssued += reward;
      assert.equal(s.node.tip.height, height);
      assert.equal(s.node.state.ledger.balanceOf(s.pool.address), poolBefore - reward);
      assert.equal(s.node.state.ledger.balanceOf(validatorAddress), validatorBefore + reward);
      assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore);
      assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY - expectedBurned);
      assert.ok(s.node.state.ledger.totalBalance([]) <= MAX_SUPPLY);
      assert.equal(expectedIssued, miningBudgetSpent(BigInt(height)));
    };

    for (let height = 1; height <= 8; height++) await commitAndCheckEmpty(height);

    // Block 9 carries one transfer: fee burn is the only supply decrease; issuance continues from the pool.
    const reward9 = miningRewardAt(9n);
    const fee9 = 1_000n;
    const burn9 = (fee9 * 500n) / 10_000n;
    const before9 = Object.fromEntries(tracked.map((address) => [address, s.node.state.ledger.balanceOf(address)]));
    const supplyBefore9 = s.node.state.ledger.totalBalance([]);
    const tx = await signedTransfer(s.alice, s.bob.address, "1", 0);
    const { txId } = await s.node.submitTx(tx);
    await commitNext(s);
    expectedIssued += reward9;
    expectedBurned += burn9;
    const after9 = Object.fromEntries(tracked.map((address) => [address, s.node.state.ledger.balanceOf(address)]));

    assert.equal(after9[s.alice.address] - before9[s.alice.address], -(SNN + fee9));
    assert.equal(after9[s.bob.address] - before9[s.bob.address], SNN);
    assert.equal(after9[s.pool.address] - before9[s.pool.address], -reward9);
    assert.equal(after9[s.treasury.address] - before9[s.treasury.address], 50n);
    assert.equal(after9[validatorAddress] - before9[validatorAddress], reward9 + 900n);
    assert.equal(after9[s.fee.address], 0n);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore9 - burn9);
    assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY - expectedBurned);
    assert.equal(s.node.settlementFor(txId).charged, "1000");
    assert.equal(expectedIssued, miningBudgetSpent(9n));

    // Restart in the middle of the block sequence; supply and issuance continue from persisted state.
    s.node = await reopenNode(s);
    assert.equal(s.node.tip.height, 9);
    assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY - expectedBurned);
    for (let height = 10; height <= 13; height++) await commitAndCheckEmpty(height);

    // A second restart and a full replay from genesis reach the exact same state.
    s.node = await reopenNode(s);
    assert.equal(s.node.tip.height, 13);
    const replayed = await replayChain(s.node.blocks, s.genesis);
    assert.equal(replayed.ledger.totalBalance([]), MAX_SUPPLY - expectedBurned);
    assert.equal(replayed.ledger.totalBalance([]), s.node.state.ledger.totalBalance([]));
    assert.deepEqual(
      tracked.map((address) => [address, s.node.state.ledger.balanceOf(address)]),
      tracked.map((address) => [address, replayed.ledger.balanceOf(address)]),
    );
    assert.equal(replayed.ledger.balanceOf(s.pool.address), 60_000_000n * SNN - expectedIssued);
    assert.equal(expectedIssued, miningBudgetSpent(13n));

    // Issuance stays below the budget and supply never exceeds the cap.
    assert.ok(expectedIssued < 60_000_000n * SNN);
    assert.equal(s.node.state.ledger.totalBalance([]), MAX_SUPPLY - 50n);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});
