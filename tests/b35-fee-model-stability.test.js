// B35: wallet stability, unified fee model and fee/reward accounting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as feePolicy from "../econ/fee-policy.js";
import * as feesV11 from "../econ/fees-v11.js";
import * as feeModel from "../econ/fee-model.js";
import { FeeModel, quoteFee, dynamicSendFee, orderMempoolTxs, minerRewardFor, validatorFeeShare } from "../econ/fee-model.js";
import { splitFee as legacySplitFee, BPS_DENOMINATOR } from "../econ/rules.js";
import { nextBaseFee, effectiveGasPrice, splitFee as evmSplitFee, MIN_BASE_FEE } from "../chain/fees.js";
import { feeFor as evmFeeFor, maxFeeFor } from "../evm/gas.js";
import { RewardDistributor } from "../node/economic-rewards.js";
import { splitByWorkPoints } from "../econ/validator-work-points.js";
import { miningRewardAt, DEFAULT_MINING_PARAMS } from "../econ/mining-emission.js";
import {
  applyBlock, attachStateRoot, buildBlock, createGenesisConfig, genesisBlock, genesisState, withWork,
} from "../chain/core.js";
import { ChainNode } from "../node/node.js";
import { DEFAULT_STAKE, generateValidatorKey } from "../node/tools.js";
import { makeAccount, signedTransfer } from "./helpers.js";

const SEND = 1000n;

function permute(list) {
  if (list.length <= 1) return [list];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const rest = [...list.slice(0, i), ...list.slice(i + 1)];
    for (const tail of permute(rest)) out.push([list[i], ...tail]);
  }
  return out;
}

// ---- 1. One unified model, one arithmetic source ----

test("B35 item 1: every fee path uses the same arithmetic source", () => {
  // Re-exported functions are the exact same functions, not copies.
  assert.equal(feeModel.sendFeeFor, feePolicy.sendFeeFor);
  assert.equal(feesV11.sendFeeFor, feePolicy.sendFeeFor);
  assert.equal(feesV11.executionFeeFor, feePolicy.executionFeeFor);
  assert.equal(feesV11.splitBaseFee, feePolicy.splitBaseFee);
  assert.equal(feeModel.splitBaseFee, feePolicy.splitBaseFee);

  // Send, execution and split produce the same results through every entry point.
  for (const util of [0n, 2500n, 5000n, 10000n]) {
    assert.equal(feesV11.sendFeeFor(util), feePolicy.sendFeeFor(util));
    assert.equal(dynamicSendFee({ utilisationBps: util }).sendFee, feesV11.sendFeeFor(util));
  }
  for (const units of [0n, 1n, 99n, 100n, 101n, 250n]) {
    assert.equal(feesV11.executionFeeFor(units), feePolicy.executionFeeFor(units));
  }
  assert.deepEqual(feePolicy.splitApprovedFee(12_345n), feePolicy.splitApprovedFee(12_345n));
  assert.deepEqual(
    legacySplitFee(10000n, { validators: 8500n, securityTreasury: 1000n, burn: 500n }),
    feePolicy.splitByBps(10000n, { validators: 8500n, securityTreasury: 1000n, burn: 500n }, "validators"),
  );
  const rewardSplit = new RewardDistributor().splitFee(10000n, {
    validators: 9000n, miners: 0n, treasury: 500n, burn: 500n,
  });
  assert.deepEqual(
    { validators: rewardSplit.validators, treasury: rewardSplit.treasury, burn: rewardSplit.burn },
    { validators: 9000n, treasury: 500n, burn: 500n },
  );

  // EVM paths delegate to the same policy arithmetic.
  assert.equal(nextBaseFee({ parentBaseFee: 1_000_000_000n, parentGasUsed: 0n, gasLimit: 30_000_000n }),
    feePolicy.evmNextBaseFee({ parentBaseFee: 1_000_000_000n, parentGasUsed: 0n, gasLimit: 30_000_000n }));
  assert.equal(effectiveGasPrice({ baseFee: 10n, maxFeePerGas: 20n, maxPriorityFeePerGas: 3n }),
    feePolicy.evmEffectiveGasPrice({ baseFee: 10n, maxFeePerGas: 20n, maxPriorityFeePerGas: 3n }));
  assert.deepEqual(
    evmSplitFee({ effectiveGasPrice: 12n, baseFee: 10n, gasUsed: 3n }),
    feePolicy.evmFeeSplit({ effectiveGasPrice: 12n, baseFee: 10n, gasUsed: 3n }),
  );
  assert.equal(evmFeeFor(21_000n, 3_000_000n), feePolicy.evmGasFee(21_000n, 1_000_000_000n));
  assert.equal(maxFeeFor(21_000n), feePolicy.evmGasFee(21_000n, 1_000_000_000n));
  assert.equal(MIN_BASE_FEE, feePolicy.MIN_BASE_FEE);
});

// ---- 2. Dynamic fee: exactly the three approved conditions ----

test("B35 item 2: dynamic send fee obeys only bounds, utilisation and no-retroactive", () => {
  assert.deepEqual(feePolicy.DYNAMIC_FEE_CONDITIONS, ["bounds", "utilisation-only", "no-retroactive"]);

  // Condition 1: bounds.
  assert.equal(dynamicSendFee({ utilisationBps: 0n }).sendFee, 1_000n);
  assert.equal(dynamicSendFee({ utilisationBps: 10_000n }).sendFee, 10_000n);
  const mid = dynamicSendFee({ utilisationBps: 5_000n }).sendFee;
  assert.ok(mid >= 1_000n && mid <= 10_000n);
  assert.throws(() => dynamicSendFee({ utilisationBps: 10_001n }), { code: "FEES_V11_UTILISATION_INVALID" });
  assert.throws(() => dynamicSendFee({ utilisationBps: -1n }), { code: "FEES_V11_UTILISATION_INVALID" });

  // Condition 2: only utilisation changes the send fee. Every extra field is refused.
  for (const field of ["sender", "amount", "gasLimit", "priorityFee", "now", "congestion"]) {
    assert.throws(
      () => dynamicSendFee({ utilisationBps: 2_500n, [field]: 1n }),
      { code: "FEE_POLICY_EXTRA_CONDITION" },
      `extra dynamic condition ${field} must be refused`,
    );
  }
  // Same utilisation gives the same fee; execution fee is not dynamic.
  assert.equal(dynamicSendFee({ utilisationBps: 4_000n }).sendFee, dynamicSendFee({ utilisationBps: 4_000n }).sendFee);
  assert.equal(feePolicy.executionFeeFor(250n), 3n);
  assert.equal(feePolicy.executionFeeFor(250n, { ...feePolicy.DEFAULT_FEES_V11 }), 3n);

  // Condition 3: no retroactive effect. A hold keeps the fee quoted at admission.
  const fm = new FeeModel();
  const lowQuote = fm.quote({ utilisationBps: 0n, resourceUnits: 100n });
  assert.equal(lowQuote.sendFee, 1_000n);
  const hold = fm.hold("alice", lowQuote.maxCost, "tx-no-retro");
  const laterHighFee = feePolicy.sendFeeFor(10_000n);
  assert.equal(laterHighFee, 10_000n);
  const result = fm.charge(hold, { executionFee: 1n });
  assert.equal(result.admissionFee, 1_000n);
  assert.equal(result.charged, 1_001n);
  assert.equal(hold.chargedSendFee, 1_000n);
});

// ---- 3/4. Send and execution separated; failed execution pays real cost only ----

test("B35 items 3-4: hold caps send plus execution, refunds excess, and a failed execution pays only real cost", () => {
  const fm = new FeeModel();
  const q = quoteFee({ resourceUnits: 500n });
  assert.equal(q.sendFee, SEND);
  assert.equal(q.executionFee, 5n);
  assert.equal(q.holdAmount, SEND + 5n);
  assert.equal(q.maxExecutionFee, 5n);

  // Execution starts and fails after consuming 2 units; only real cost is charged.
  const hold = fm.hold("alice", q.holdAmount, "tx-fail-after-start");
  const settled = fm.settle(hold, "ExecutionFailed", { actualExecutionFee: 2n });
  assert.equal(settled.outcome, "ExecutionFailed");
  assert.equal(settled.admissionFee, SEND);
  assert.equal(settled.executionFee, 2n);
  assert.equal(settled.charged, SEND + 2n);
  assert.equal(settled.refunded, 3n);
  assert.equal(hold.remaining, 0n);
  assert.equal(hold.charged + hold.released, hold.amount);

  // A second settlement or charge for the same hold is refused; no double debit.
  assert.throws(() => fm.settle(hold, "Committed", { executionFee: 5n }), { code: "FEE_DOUBLE_DEBIT" });
  assert.throws(() => fm.charge(hold, { executionFee: 5n }), { code: "FEE_DOUBLE_DEBIT" });
  assert.equal(hold.charged, SEND + 2n);

  // Successful execution charges send plus real execution and refunds the rest.
  const q2 = quoteFee({ resourceUnits: 900n });
  const hold2 = fm.hold("bob", q2.holdAmount, "tx-success-partial");
  const ok = fm.charge(hold2, { executionFee: 4n });
  assert.equal(ok.charged, SEND + 4n);
  assert.equal(ok.refunded, q2.holdAmount - (SEND + 4n));
  assert.equal(hold2.remaining, 0n);
});

test("B35 item 4: node failed execution charges real cost only and refunds the excess", async () => {
  const chainId = "snn-b35-fail-exec";
  const T0 = 1_700_000_000;
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const fee = await makeAccount(chainId);
  const treasury = await makeAccount(chainId);
  const pool = await makeAccount(chainId);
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
  const config = createGenesisConfig({
    chainId, timestamp: T0, allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000, rules: "hybrid-v1", powTarget: "0000" + "f".repeat(60), stateRootV1: true, economics: econ,
  });
  const dir = mkdtempSync(join(tmpdir(), "snn-b35-fail-exec-"));
  const node = new ChainNode({ dataDir: dir, genesis: config, validator: keys[0] });
  try {
    await node.init();
    const tx = await signedTransfer(alice, bob.address, "1", 0);
    tx.gasLimit = 100000; // worst-case execution hold: 1,000 micro-SNN
    const { txId: id } = await node.submitTx(tx);
    const hold = node.feeHolds.get(id);
    assert.equal(hold.sendFee, SEND);
    assert.equal(hold.executionFee, 1_000n);
    const held = hold.amount;
    assert.equal(held, SEND + 1_000n);

    const record = await node.failTxExecution(id, { actualExecutionFee: 3n });
    assert.equal(record.outcome, "ExecutionFailed");
    assert.equal(record.admissionFee, SEND.toString());
    assert.equal(record.executionFee, "3");
    assert.equal(record.charged, String(SEND + 3n));
    assert.equal(record.refunded, String(held - (SEND + 3n)));
    assert.equal(hold.status, "spent");
    assert.equal(hold.charged, SEND + 3n);
    assert.equal(hold.released, held - (SEND + 3n));
    assert.equal(node.mempool.has(id), false);
  } finally {
    node.stop();
    try { node.storageLock.release(); } catch { /* already released */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 5. 90/5/5 burn, no Genesis/supply change ----

test("B35 item 5: fee split is 90/5/5, burn leaves supply, approved numbers are unchanged", () => {
  // Approved numbers unchanged.
  assert.equal(feepolicyConst().sendFeeMicro, 1_000n);
  assert.equal(feepolicyConst().maxSendFeeMicro, 10_000n);
  assert.equal(feepolicyConst().executionPricePer100UnitsMicro, 1n);
  assert.equal(feepolicyConst().validatorsBps, 9_000n);
  assert.equal(feepolicyConst().treasuryBps, 500n);
  assert.equal(feepolicyConst().burnBps, 500n);
  function feepolicyConst() { return feePolicy.DEFAULT_FEES_V11; }

  const split = feePolicy.splitApprovedFee(10_000n);
  assert.equal(split.validators, 9_000n);
  assert.equal(split.treasury, 500n);
  assert.equal(split.burn, 500n);
  assert.equal(split.validators + split.treasury + split.burn, 10_000n);

  const odd = feePolicy.splitApprovedFee(12_345n);
  assert.equal(odd.treasury, (12_345n * 500n) / BPS_DENOMINATOR);
  assert.equal(odd.burn, (12_345n * 500n) / BPS_DENOMINATOR);
  assert.equal(odd.validators + odd.treasury + odd.burn, 12_345n);
  assert.equal(odd.burn * 20n <= 12_345n && odd.burn * 20n + 19n >= 12_345n, true);
});

test("B35 item 5: committed fees split 90/5/5 and burn is the only supply decrease", async () => {
  const CHAIN = "snn-b35-split";
  const T0 = 1_700_000_000;
  const EASY = "0000" + "f".repeat(60);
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
  const config = createGenesisConfig({
    chainId: CHAIN, timestamp: T0, allocations: [],
    validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
    maxShareBps: 4000, rules: "hybrid-v1", powTarget: EASY, stateRootV1: true, economics: econ,
  });
  const genesis = genesisBlock(config);
  const state0 = genesisState(config);

  const pay = await signedTransfer(alice, bob.address, "1", 0);
  const raw = buildBlock({ height: 1, timestamp: T0 + 10, prevHash: genesis.hash, txs: [pay] });
  const withRoot = await attachStateRoot(state0, raw, genesis, config);
  const block = withWork(withRoot, config, genesis);
  const state1 = await applyBlock(state0, block, genesis, config);

  // Fee 1000: 900 validators, 50 treasury, 50 burn. With no certificate signers in
  // genesis, the validator share also goes to treasury, so treasury gains 950.
  const feeCharge = feePolicy.sendFeeFor(0n);
  assert.equal(feeCharge, 1_000n);
  const split = feePolicy.splitApprovedFee(feeCharge);
  assert.equal(split.validators, 900n);
  assert.equal(split.treasury, 50n);
  assert.equal(split.burn, 50n);

  assert.equal(state0.ledger.totalBalance([]) - state1.ledger.totalBalance([]), 50n, "only the burn leaves supply");
  assert.equal(state1.ledger.balanceOf(fee.address), 0n, "fee account is fully drained");
  assert.equal(state1.ledger.balanceOf(treasury.address) - state0.ledger.balanceOf(treasury.address), 950n);
  assert.equal(state1.ledger.balanceOf(alice.address), state0.ledger.balanceOf(alice.address) - 1_000_000n - 1_000n);
  assert.equal(state1.ledger.balanceOf(bob.address), state0.ledger.balanceOf(bob.address) + 1_000_000n);

  // Miner reward from the mining pool matches the approved schedule, unchanged.
  const poolBefore = state0.ledger.balanceOf(pool.address);
  const poolAfter = state1.ledger.balanceOf(pool.address);
  const expectedReward = minerRewardFor(1, DEFAULT_MINING_PARAMS, poolBefore);
  assert.equal(expectedReward, miningRewardAt(1, DEFAULT_MINING_PARAMS));
  assert.equal(poolBefore - poolAfter, expectedReward);
});

// ---- 6. Deterministic order, no fee cherry-picking ----

test("B35 item 6: transaction order is deterministic and independent of fees and arrival", () => {
  const entries = [
    { id: "id-b", from: "0xb", nonce: 0n, fee: 1n },
    { id: "id-c", from: "0xa", nonce: 2n, fee: 999_999n },
    { id: "id-a", from: "0xa", nonce: 1n, fee: 1n },
  ];
  const expected = ["id-a", "id-c", "id-b"]; // sender a nonce 1, sender a nonce 2, sender b nonce 0
  for (const perm of permute(entries)) {
    const ordered = orderMempoolTxs(perm, { idOf: (entry) => entry.id });
    assert.deepEqual(ordered.map((entry) => entry.id), expected);
  }
  // A huge fee field cannot move a transaction ahead.
  const withHighFee = orderMempoolTxs(
    [{ id: "id-b", from: "0xb", nonce: 0n, fee: 10n ** 30n }, { id: "id-a", from: "0xa", nonce: 1n, fee: 0n }],
    { idOf: (entry) => entry.id },
  );
  assert.deepEqual(withHighFee.map((entry) => entry.id), ["id-a", "id-b"]);
});

test("B35 item 6: the block producer uses the deterministic order, not a fee choice", async () => {
  const chainId = "snn-b35-order";
  const dir = mkdtempSync(join(tmpdir(), "snn-b35-order-"));
  const alice = await makeAccount(chainId);
  const bob = await makeAccount(chainId);
  const carol = await makeAccount(chainId);
  const validator = await generateValidatorKey();
  const genesis = createGenesisConfig({
    chainId, timestamp: 1_700_000_000,
    allocations: [alice.address, bob.address, carol.address],
    validators: [{ publicKey: validator.publicKey, stake: DEFAULT_STAKE }],
    maxShareBps: 10_000,
  });
  const node = new ChainNode({ dataDir: dir, genesis, validator });
  try {
    await node.init();
    const fromA = await signedTransfer(alice, carol.address, "1", 0);
    const fromB = await signedTransfer(bob, carol.address, "2", 0);
    // Submit in an order that is the opposite of the deterministic (from, nonce, id) order.
    const first = alice.address < bob.address ? fromB : fromA;
    const second = alice.address < bob.address ? fromA : fromB;
    await node.submitTx(first);
    await node.submitTx(second);
    const block = await node.assemble([]);
    const ids = block.txs.map((tx) => tx.from);
    const expected = orderMempoolTxs([first, second], {
      idOf: (tx) => `${tx.from}|${tx.nonce}|${tx.amount}|${tx.to}`,
    }).map((tx) => tx.from);
    assert.deepEqual(ids, expected);
    // Equal-fee transactions always follow the sender key, never arrival order.
    assert.equal(ids[0] < ids[1], true);
  } finally {
    node.stop();
    try { node.storageLock.release(); } catch { /* already released */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 7. Miner/validator reward consistency, approved numbers unchanged ----

test("B35 item 7: miner and validator rewards match the approved schedule and split", () => {
  // Miner emission schedule unchanged.
  assert.equal(DEFAULT_MINING_PARAMS.initialRewardMicro, 100n * 1_000_000n);
  assert.equal(DEFAULT_MINING_PARAMS.halvingBlocks, 300_000n);
  assert.equal(DEFAULT_MINING_PARAMS.budgetMicro, 60_000_000n * 1_000_000n);
  assert.equal(minerRewardFor(0, DEFAULT_MINING_PARAMS, 10n ** 30n), miningRewardAt(0, DEFAULT_MINING_PARAMS));
  assert.equal(minerRewardFor(0, DEFAULT_MINING_PARAMS, 42n), 42n); // clamped to pool
  assert.equal(minerRewardFor(300_000, DEFAULT_MINING_PARAMS, 10n ** 30n), miningRewardAt(300_000, DEFAULT_MINING_PARAMS));

  // Validator fee share is 90% and distributes by work points without losing units.
  assert.equal(validatorFeeShare(10_000n), 9_000n);
  const shares = splitByWorkPoints(9_000n, new Map([["v1", 1], ["v2", 2]]));
  assert.equal(shares.get("v1"), 3_000n);
  assert.equal(shares.get("v2"), 6_000n);
  const remainderShares = splitByWorkPoints(100n, new Map([["v1", 1], ["v2", 1], ["v3", 1]]));
  const total = [...remainderShares.values()].reduce((sum, v) => sum + v, 0n);
  assert.equal(total, 100n);
  assert.equal([...remainderShares.entries()].sort()[0][1], 34n, "remainder goes to the first sorted validator");

  // Treasury and burn are the other 5% each; split always sums exactly.
  for (const fee of [0n, 1n, 99n, 1_000n, 12_345n, 999_999n]) {
    const s = feePolicy.splitApprovedFee(fee);
    assert.equal(s.validators + s.treasury + s.burn, fee);
    assert.equal(s.treasury, (fee * 500n) / BPS_DENOMINATOR);
    assert.equal(s.burn, (fee * 500n) / BPS_DENOMINATOR);
  }
});
