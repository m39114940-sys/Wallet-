// Boundary tests for the Testnet gas policy (review item 16). Uses only evm/gas.js and evm/params.js,
// so it runs without the npm dependencies. These pin the limits; they do not approve Mainnet values.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkGasLimit, checkBlockGas, feeFor, maxFeeFor } from "../evm/gas.js";
import { TESTNET_GAS_POLICY as P } from "../evm/params.js";
import { EvmError } from "../evm/errors.js";

function expectCode(fn, code) {
  assert.throws(fn, (error) => error instanceof EvmError && error.code === code, `expected ${code}`);
}

test("policy invariant: a block can hold at least one maximum-size transaction", () => {
  assert.ok(P.blockGasLimit >= P.maxGasLimitPerTx);
});

test("policy values are frozen so they cannot be changed at runtime", () => {
  assert.ok(Object.isFrozen(P));
});

test("per-transaction gas limit: exactly the cap is accepted, one above is rejected", () => {
  assert.equal(checkGasLimit(P.maxGasLimitPerTx), P.maxGasLimitPerTx);
  expectCode(() => checkGasLimit(P.maxGasLimitPerTx + 1n), "GAS_LIMIT_TOO_HIGH");
});

test("gas limit must be a positive BigInt", () => {
  expectCode(() => checkGasLimit(0n), "BAD_GAS_LIMIT");
  expectCode(() => checkGasLimit(-1n), "BAD_GAS_LIMIT");
  expectCode(() => checkGasLimit(21000), "BAD_GAS_LIMIT"); // Number, not BigInt
  expectCode(() => checkGasLimit("21000"), "BAD_GAS_LIMIT");
  expectCode(() => checkGasLimit(undefined), "BAD_GAS_LIMIT");
});

test("block gas total: exactly the block cap is accepted, one above is rejected", () => {
  assert.equal(checkBlockGas(P.blockGasLimit), P.blockGasLimit);
  expectCode(() => checkBlockGas(P.blockGasLimit + 1n), "BLOCK_GAS_TOO_HIGH");
  assert.equal(checkBlockGas(0n), 0n);
  expectCode(() => checkBlockGas(-1n), "BAD_GAS_LIMIT");
  expectCode(() => checkBlockGas(30_000_000), "BAD_GAS_LIMIT"); // Number, not BigInt
});

test("gas used must lie between 0 and the gas limit inclusive", () => {
  const limit = 21_000n;
  assert.equal(feeFor(0n, limit), 0n);
  assert.equal(feeFor(limit, limit), limit * P.gasPriceBase);
  expectCode(() => feeFor(limit + 1n, limit), "BAD_GAS_USED");
  expectCode(() => feeFor(-1n, limit), "BAD_GAS_USED");
  expectCode(() => feeFor(10, limit), "BAD_GAS_USED");
});

test("fee is gasUsed times the base gas price, with no rounding", () => {
  assert.equal(feeFor(1n, 1n), P.gasPriceBase);
  assert.equal(feeFor(3n, 5n), 3n * P.gasPriceBase);
});

test("maximum fee is the full gas limit priced, and is checked before use", () => {
  assert.equal(maxFeeFor(P.maxGasLimitPerTx), P.maxGasLimitPerTx * P.gasPriceBase);
  expectCode(() => maxFeeFor(P.maxGasLimitPerTx + 1n), "GAS_LIMIT_TOO_HIGH");
  expectCode(() => maxFeeFor(0n), "BAD_GAS_LIMIT");
});

test("a fee computed for a maximal transaction stays exact (no Number precision loss)", () => {
  const fee = feeFor(P.maxGasLimitPerTx, P.maxGasLimitPerTx);
  assert.equal(fee, 3_000_000n * 1_000_000_000n);
  assert.equal(fee / P.gasPriceBase, P.maxGasLimitPerTx);
});
