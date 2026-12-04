import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBlockLimits, validateBlockLimits, canonicalByteSize, BlockLimitError } from "../chain/blocklimits.js";
import { createGenesisConfig, validateGenesis } from "../chain/core.js";

const baseGenesis = {
  chainId: "block-limits-test",
  timestamp: 1,
  allocations: [],
  validators: [{ publicKey: "a".repeat(64), stake: "1" }],
  maxShareBps: 10_000,
};
const block = (extra = {}) => ({ height: 1, timestamp: 2, prevHash: "0".repeat(64), hash: "b".repeat(64), txs: [], evidence: [], ...extra });
const tx = (n) => ({ from: "sender", to: "receiver", amount: String(n), nonce: n });

test("chains without block limits retain the existing unbounded behavior", () => {
  assert.doesNotThrow(() => checkBlockLimits(block({ txs: Array.from({ length: 5000 }, (_, i) => tx(i)) }), undefined));
  assert.doesNotThrow(() => checkBlockLimits(block(), null));
});

test("block transaction count accepts the exact limit and rejects one over", () => {
  const candidate = block({ txs: [tx(1), tx(2), tx(3)] });
  assert.doesNotThrow(() => checkBlockLimits(candidate, { maxTxs: 3, maxBytes: 1_000_000 }));
  assert.throws(() => checkBlockLimits({ ...candidate, txs: [...candidate.txs, tx(4)] }, { maxTxs: 3, maxBytes: 1_000_000 }), { code: "TOO_MANY_TXS" });
});

test("byte limit applies to the complete canonical block, including evidence, EVM data and certificates", () => {
  const small = block({ txs: [tx(1)] });
  const size = canonicalByteSize(small);
  assert.doesNotThrow(() => checkBlockLimits(small, { maxTxs: 10, maxBytes: size }));
  assert.throws(() => checkBlockLimits(small, { maxTxs: 10, maxBytes: size - 1 }), { code: "TOO_LARGE" });
  for (const extra of [{ evidence: [{ proof: "x".repeat(500) }] }, { evmTxs: [{ data: "x".repeat(500) }] }, { certificate: { signatures: ["x".repeat(500)] } }]) {
    assert.throws(() => checkBlockLimits(block(extra), { maxTxs: 10, maxBytes: 300 }), { code: "TOO_LARGE" });
  }
});

test("canonical byte size is independent of object key order", () => {
  assert.equal(canonicalByteSize({ a: 1, b: { c: 2, d: 3 } }), canonicalByteSize({ b: { d: 3, c: 2 }, a: 1 }));
});

test("invalid limits are rejected", () => {
  for (const bad of [null, [], {}, { maxTxs: 0, maxBytes: 1 }, { maxTxs: 1.5, maxBytes: 1 }, { maxTxs: 1, maxBytes: -1 }, { maxTxs: "10", maxBytes: 1 }, { maxTxs: 10, maxBytes: 100, extra: true }]) {
    assert.throws(() => validateBlockLimits(bad), BlockLimitError);
  }
});

test("Genesis builder preserves valid limits and rejects malformed configuration before a chain starts", () => {
  const valid = createGenesisConfig({ ...baseGenesis, blockLimits: { maxTxs: 100, maxBytes: 1_000_000 } });
  assert.deepEqual(valid.blockLimits, { maxTxs: 100, maxBytes: 1_000_000 });
  assert.doesNotThrow(() => validateGenesis(valid));
  for (const blockLimits of [null, [], {}, { maxTxs: 0, maxBytes: 1 }, { maxTxs: 1.5, maxBytes: 1 }, { maxTxs: 1, maxBytes: -1 }]) {
    assert.throws(() => validateGenesis(createGenesisConfig({ ...baseGenesis, blockLimits })), { code: "BAD_GENESIS" });
  }
});
