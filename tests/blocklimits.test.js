import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBlockLimits, validateBlockLimits, txsByteSize, BlockLimitError } from "../chain/blocklimits.js";
import { createGenesisConfig, validateGenesis } from "../chain/core.js";

const tx = (n) => ({ type: "transfer", from: "snn1a", to: "snn1b", amount: String(n), nonce: n });

test("no limits configured: any block is accepted", () => {
  assert.doesNotThrow(() => checkBlockLimits({ txs: Array.from({ length: 5000 }, (_, i) => tx(i)) }, undefined));
  assert.doesNotThrow(() => checkBlockLimits({ txs: [] }, null));
});

test("a block at exactly the transaction limit is accepted", () => {
  const block = { txs: [tx(1), tx(2), tx(3)] };
  assert.doesNotThrow(() => checkBlockLimits(block, { maxTxs: 3, maxBytes: 1_000_000 }));
});

test("a block one transaction over the limit is refused with a stable code", () => {
  const block = { txs: [tx(1), tx(2), tx(3), tx(4)] };
  assert.throws(() => checkBlockLimits(block, { maxTxs: 3, maxBytes: 1_000_000 }), (err) => {
    assert.ok(err instanceof BlockLimitError);
    assert.equal(err.code, "TOO_MANY_TXS");
    return true;
  });
});

test("a block over the byte limit is refused even when the count is within limits", () => {
  const block = { txs: [tx(1), tx(2)] };
  const size = txsByteSize(block.txs);
  assert.doesNotThrow(() => checkBlockLimits(block, { maxTxs: 10, maxBytes: size }));
  assert.throws(() => checkBlockLimits(block, { maxTxs: 10, maxBytes: size - 1 }), (err) => err.code === "TOO_LARGE");
});

test("byte size does not depend on the key order a peer used", () => {
  const a = [{ type: "transfer", from: "x", to: "y", amount: "1", nonce: 1 }];
  const b = [{ nonce: 1, amount: "1", to: "y", from: "x", type: "transfer" }];
  assert.equal(txsByteSize(a), txsByteSize(b));
});

test("limits are validated: non-integer, zero, negative and missing values are rejected", () => {
  for (const bad of [null, {}, { maxTxs: 0, maxBytes: 1 }, { maxTxs: 1.5, maxBytes: 1 }, { maxTxs: 1, maxBytes: -1 }, { maxTxs: "10", maxBytes: 1 }]) {
    assert.throws(() => validateBlockLimits(bad), BlockLimitError, JSON.stringify(bad));
  }
});

test("the module adopts no default limits", () => {
  assert.throws(() => validateBlockLimits(undefined), BlockLimitError);
});


test("Genesis builder commits valid block limits and rejects malformed limits at initialization", () => {
  const base = {
    chainId: "block-limits-genesis",
    timestamp: 1,
    allocations: [],
    validators: [{ publicKey: "a".repeat(64), stake: "1" }],
    maxShareBps: 10_000,
  };
  const valid = createGenesisConfig({ ...base, blockLimits: { maxTxs: 100, maxBytes: 1_000_000 } });
  assert.deepEqual(valid.blockLimits, { maxTxs: 100, maxBytes: 1_000_000 });
  assert.doesNotThrow(() => validateGenesis(valid));

  for (const blockLimits of [null, {}, { maxTxs: 0, maxBytes: 1 }, { maxTxs: 1.5, maxBytes: 1 }, { maxTxs: 1, maxBytes: -1 }]) {
    const invalid = createGenesisConfig({ ...base, blockLimits });
    assert.throws(() => validateGenesis(invalid), { code: "BAD_GENESIS" }, JSON.stringify(blockLimits));
  }
});
