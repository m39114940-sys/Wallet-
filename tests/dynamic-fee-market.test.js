import { test } from "node:test";
import assert from "node:assert/strict";
import { MIN_BASE_FEE, nextBaseFee, effectiveGasPrice, splitFee } from "../chain/fees.js";
import { EvmAccounts } from "../evm/state.js";
import { applyTransferEntry } from "../evm/transfer.js";
import { INTRINSIC_GAS } from "../evm/transfer.js";
import { BASE_PER_SNN } from "../evm/params.js";
import { createFeeMarket1559Tx } from "@ethereumjs/tx";
import { createTestnetCommon } from "../evm/engine.js";

const SENDER = "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf";
const RECIPIENT = "0x1111111111111111111111111111111111111111";

test("nextBaseFee: empty block decreases from parent", () => {
  const base = 1_000_000_000n;
  const next = nextBaseFee({ parentBaseFee: base, parentGasUsed: 0n, gasLimit: 30_000_000n });
  assert.equal(next, 875_000_000n);
});

test("nextBaseFee: half target decreases", () => {
  const base = 1_000_000_000n;
  const next = nextBaseFee({ parentBaseFee: base, parentGasUsed: 7_500_000n, gasLimit: 30_000_000n });
  assert.equal(next, 937_500_000n);
});

test("nextBaseFee: above target increases", () => {
  const base = 1_000_000_000n;
  const next = nextBaseFee({ parentBaseFee: base, parentGasUsed: 22_500_000n, gasLimit: 30_000_000n });
  assert.equal(next, 1_062_500_000n);
});

test("nextBaseFee: full block hits 12.5% cap", () => {
  const base = 1_000_000_000n;
  const next = nextBaseFee({ parentBaseFee: base, parentGasUsed: 30_000_000n, gasLimit: 30_000_000n });
  assert.equal(next, 1_125_000_000n);
});

test("nextBaseFee: floor clamps to MIN_BASE_FEE", () => {
  const next = nextBaseFee({ parentBaseFee: MIN_BASE_FEE, parentGasUsed: 0n, gasLimit: 30_000_000n });
  assert.equal(next, MIN_BASE_FEE);
});

test("effectiveGasPrice rejects maxFee below baseFee", () => {
  assert.throws(() => effectiveGasPrice({ baseFee: 10n, maxFeePerGas: 5n, maxPriorityFeePerGas: 1n }));
});

test("splitFee: burned plus tip equals total", () => {
  const r = splitFee({ effectiveGasPrice: 12n, baseFee: 10n, gasUsed: 3n });
  assert.equal(r.burned, 30n);
  assert.equal(r.tip, 6n);
  assert.equal(r.burned + r.tip, 12n * 3n);
});

test("applyTransferEntry type 2 uses dynamic base fee", () => {
  const accounts = EvmAccounts.fromAllocations({ [SENDER]: (10n * BASE_PER_SNN).toString() });
  const KEY = new Uint8Array(32);
  KEY[31] = 1;
  const tx = createFeeMarket1559Tx(
    { nonce: 0n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 100_000_000n, gasLimit: INTRINSIC_GAS, to: Uint8Array.from(Buffer.from(RECIPIENT.slice(2), "hex")), value: BASE_PER_SNN, chainId: 20261122n, accessList: [] },
    { common: createTestnetCommon(20261122) },
  ).sign(KEY);
  const entry = {
    type: 2,
    chainId: 20261122,
    nonce: tx.nonce.toString(),
    gasLimit: tx.gasLimit.toString(),
    to: tx.to.toString().toLowerCase(),
    value: tx.value.toString(),
    maxFeePerGas: tx.maxFeePerGas.toString(),
    maxPriorityFeePerGas: tx.maxPriorityFeePerGas.toString(),
    v: tx.v.toString(),
    r: tx.r.toString(),
    s: tx.s.toString(),
    accessList: [],
  };
  const before = accounts.get(SENDER).balance;
  const result = applyTransferEntry(accounts, entry, 20261122, 1_500_000_000n);
  const after = accounts.get(SENDER).balance;
  const effective = result.effectiveGasPrice;
  assert.equal(before - after, BASE_PER_SNN + INTRINSIC_GAS * effective);
  assert.equal(accounts.get(RECIPIENT).balance, BASE_PER_SNN);
});

test("baseFee changes across 3 blocks", () => {
  let base = 1_000_000_000n;
  const used = [30_000_000n, 0n, 30_000_000n];
  const bases = [];
  for (const u of used) {
    base = nextBaseFee({ parentBaseFee: base, parentGasUsed: u, gasLimit: 30_000_000n });
    bases.push(base);
  }
  assert.notEqual(bases[0], bases[1]);
  assert.notEqual(bases[1], bases[2]);
});