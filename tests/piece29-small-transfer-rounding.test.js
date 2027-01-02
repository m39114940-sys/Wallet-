// Piece 29 Phase 6.2: smallest-unit transfers stay affordable and all fee
// rounding is deterministic, minimal and conservative (no overcharge, no mint/burn).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FEES_V11,
  executionFeeFor,
  sendFeeFor,
  splitBaseFee,
  splitApprovedFee,
  dynamicSendFee,
} from "../econ/fee-policy.js";
import { FeeModel, quoteFee } from "../econ/fee-model.js";
import { computeUnifiedFee } from "../node/dynamic-unified-fees.js";
import { RewardDistributor } from "../node/economic-rewards.js";
import { parseAmount } from "../js/ledger.js";
import {
  SNN,
  balanceDeltas,
  cleanupDir,
  commitNext,
  makeEconomicsSetup,
  snapshotBalances,
  stopAndRelease,
} from "./piece29-helpers.js";
import { signedTransfer } from "./helpers.js";

test("P29 smallest unit: 0.000001 SNN transfer is admitted and charged exactly once", async () => {
  assert.equal(parseAmount("0.000001"), 1n);
  const s = await makeEconomicsSetup({ chainId: "snn-p29-smallest" });
  try {
    const tx = await signedTransfer(s.alice, s.bob.address, "0.000001", 0);
    const { txId: id } = await s.node.submitTx(tx);
    const hold = s.node.feeHolds.get(id);
    assert.equal(hold.amount, 1_000n); // send fee only; no execution gasLimit supplied
    assert.equal(hold.sendFee, 1_000n);
    assert.equal(hold.executionFee, 0n);

    const tracked = [s.alice.address, s.bob.address, s.treasury.address, s.fee.address, s.pool.address];
    const before = snapshotBalances(s.node, tracked);
    const supplyBefore = s.node.state.ledger.totalBalance([]);
    await commitNext(s);
    const delta = balanceDeltas(before, snapshotBalances(s.node, tracked));

    assert.equal(delta[s.bob.address], 1n);
    assert.equal(delta[s.alice.address], -1_001n); // 1 micro-SNN + 1,000 micro-SNN fee
    assert.equal(delta[s.treasury.address], 950n);
    assert.equal(delta[s.fee.address], 0n);
    assert.equal(delta[s.pool.address], 0n);
    assert.equal(s.node.state.ledger.totalBalance([]), supplyBefore - 50n);

    const record = s.node.settlementFor(id);
    assert.equal(record.outcome, "Committed");
    assert.equal(record.held, "1000");
    assert.equal(record.charged, "1000");
    assert.equal(record.refunded, "0");
    assert.equal(s.node.feeModel.getOps().filter((op) => op.txHash === id).length, 1);
  } finally {
    stopAndRelease(s.node);
    cleanupDir(s.dir);
  }
});

test("P29 execution rounding is ceil per 100 units, deterministic and never above the policy", () => {
  for (let units = 0; units <= 1_000; units++) {
    const fee = executionFeeFor(BigInt(units));
    if (units === 0) {
      assert.equal(fee, 0n);
      continue;
    }
    const expected = BigInt(Math.ceil(units / 100));
    assert.equal(fee, expected);
    assert.ok(fee * 100n >= BigInt(units), "must cover all real units");
    assert.ok((fee - 1n) * 100n < BigInt(units), "must not round up more than one step");
    assert.equal(executionFeeFor(BigInt(units)), fee);
  }
  for (const units of [1_001n, 1_100n, 12_345n, 100_000n, 1_000_001n, 9_999_999n]) {
    const fee = executionFeeFor(units);
    assert.equal(fee, (units + 99n) / 100n);
    assert.ok(fee * 100n >= units);
    assert.ok((fee - 1n) * 100n < units);
  }
  assert.equal(executionFeeFor(1n, { ...DEFAULT_FEES_V11, executionPricePer100UnitsMicro: 3n }), 3n);
});

test("P29 dynamic send fee is deterministic, bounded and rejects extra conditions", () => {
  for (let u = 0; u <= 10_000; u++) {
    const expected = 1_000n + (9_000n * BigInt(u)) / 10_000n;
    const fee = sendFeeFor(BigInt(u));
    assert.equal(fee, expected);
    assert.ok(fee >= 1_000n && fee <= 10_000n);
    assert.deepEqual(dynamicSendFee({ utilisationBps: BigInt(u) }), dynamicSendFee({ utilisationBps: BigInt(u) }));
  }
  assert.equal(sendFeeFor(0n), 1_000n);
  assert.equal(sendFeeFor(10_000n), 10_000n);
  assert.throws(() => dynamicSendFee({ utilisationBps: 0n, sender: "alice" }), { code: "FEE_POLICY_EXTRA_CONDITION" });
  assert.throws(() => sendFeeFor(10_001n), { code: "FEES_V11_UTILISATION_INVALID" });
  assert.throws(() => executionFeeFor(-1n), { code: "FEES_V11_RESOURCES_INVALID" });
});

test("P29 fee split conserves every unit and never rounds a burn or treasury share upward", () => {
  const values = [0n, 1n, 2n, 9n, 10n, 49n, 99n, 100n, 101n, 999n, 1_000n, 1_001n, 12_345n, 999_999n, 9_999_999n];
  for (let fee = 0n; fee <= 5_000n; fee++) values.push(fee);
  const distributor = new RewardDistributor();
  for (const fee of values) {
    const split = splitBaseFee(fee);
    assert.equal(split.validators + split.treasury + split.burn, fee);
    assert.equal(split.burn, (fee * 500n) / 10_000n); // floor, never rounds up
    assert.equal(split.treasury, (fee * 500n) / 10_000n);
    assert.equal(split.validators, fee - split.burn - split.treasury);
    assert.ok(split.validators >= 0n && split.treasury >= 0n && split.burn >= 0n);
    assert.deepEqual(splitApprovedFee(fee), split);
    assert.deepEqual(distributor.splitFee(fee, { validators: 9_000n, miners: 0n, treasury: 500n, burn: 500n }), {
      validators: split.validators,
      miners: 0n,
      treasury: split.treasury,
      burn: split.burn,
    });
    const b104 = computeUnifiedFee({ utilisationBps: 0n, resourceUnits: 0n });
    assert.equal(b104.totalFee, b104.sendFee + b104.executionFee);
    assert.equal(b104.split.validators + b104.split.treasury + b104.split.burn, b104.totalFee);
  }
  for (const utilisationBps of [0n, 1n, 4_999n, 5_000n, 9_999n, 10_000n]) {
    for (const units of [0n, 1n, 99n, 100n, 101n, 12_345n]) {
      const unified = computeUnifiedFee({ utilisationBps, resourceUnits: units });
      const total = sendFeeFor(utilisationBps) + executionFeeFor(units);
      assert.equal(unified.sendFee, sendFeeFor(utilisationBps));
      assert.equal(unified.executionFee, executionFeeFor(units));
      assert.equal(unified.totalFee, total);
      assert.deepEqual(unified.split, splitBaseFee(total));
    }
  }
});

test("P29 quote and hold arithmetic equal the authoritative policy at the smallest and largest fee", () => {
  const model = new FeeModel();
  for (const input of [
    { utilisationBps: 0n, resourceUnits: 0n },
    { utilisationBps: 0n, resourceUnits: 1n },
    { utilisationBps: 10_000n, resourceUnits: 100_000n },
  ]) {
    const quote = quoteFee(input);
    assert.equal(quote.sendFee, sendFeeFor(input.utilisationBps));
    assert.equal(quote.executionFee, executionFeeFor(input.resourceUnits));
    assert.equal(quote.holdAmount, quote.sendFee + quote.executionFee);
    const hold = model.hold({ txId: `q-${input.utilisationBps}-${input.resourceUnits}`, account: "alice", amount: quote.holdAmount, quote });
    const settled = model.settle(hold, "Committed", { executionFee: quote.executionFee });
    assert.equal(settled.charged, quote.holdAmount);
    assert.equal(settled.refunded, 0n);
    assert.equal(hold.remaining, 0n);
  }
});
