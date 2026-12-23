import { test } from "node:test";
import assert from "node:assert/strict";
import { TxLifecycle } from "../node/tx-lifecycle.js";

test("PENDING -> INCLUDED -> FINALIZED", () => {
  const lc = new TxLifecycle();
  lc.trackAccepted("tx1", { height: 0 });
  assert.equal(lc.status("tx1").state, "PENDING");
  lc.onBlockCommitted({ height: 1, hash: "b1", txs: ["tx1"] });
  assert.equal(lc.status("tx1").state, "INCLUDED");
  assert.equal(lc.status("tx1").blockHash, "b1");
  lc.onBlockFinalized(1);
  assert.equal(lc.status("tx1").state, "FINALIZED");
});

test("reorg returns INCLUDED to PENDING when re-accepted", () => {
  const lc = new TxLifecycle();
  lc.trackAccepted("tx1");
  lc.onBlockCommitted({ height: 1, hash: "b1", txs: ["tx1"] });
  lc.trackAccepted("tx1"); // re-accepted into mempool
  lc.onReorg({ removedBlocks: [{ height: 1, hash: "b1", txs: ["tx1"] }], addedBlocks: [] });
  assert.equal(lc.status("tx1").state, "PENDING");
});

test("reorg marks DROPPED when not re-accepted", () => {
  const lc = new TxLifecycle();
  lc.trackAccepted("tx1");
  lc.onBlockCommitted({ height: 1, hash: "b1", txs: ["tx1"] });
  lc.onReorg({ removedBlocks: [{ height: 1, hash: "b1", txs: ["tx1"] }], addedBlocks: [] });
  assert.equal(lc.status("tx1").state, "DROPPED");
});

test("reorg with added blocks marks included", () => {
  const lc = new TxLifecycle();
  lc.trackAccepted("tx2");
  lc.onReorg({ removedBlocks: [], addedBlocks: [{ height: 2, hash: "b2", txs: ["tx2"] }] });
  assert.equal(lc.status("tx2").state, "INCLUDED");
  assert.equal(lc.status("tx2").blockHash, "b2");
});

test("unknown tx returns UNKNOWN", () => {
  const lc = new TxLifecycle();
  assert.equal(lc.status("f".repeat(64)).state, "UNKNOWN");
});

test("maxEntries overflow does not throw", () => {
  const lc = new TxLifecycle({ maxEntries: 2 });
  lc.trackAccepted("a");
  lc.trackAccepted("b");
  lc.trackAccepted("c"); // overflow
  // oldest evicted
  assert.equal(lc.status("a").state, "UNKNOWN");
  assert.equal(lc.status("c").state, "PENDING");
});

test("status returns all required fields", () => {
  const lc = new TxLifecycle();
  lc.trackAccepted("tx1");
  const s = lc.status("tx1");
  for (const k of ["txId", "state", "height", "blockHash", "confirmations", "updatedAt"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(s, k), k);
  }
});

test("onBlockFinalized updates confirmations", () => {
  const lc = new TxLifecycle();
  lc.trackAccepted("tx1");
  lc.onBlockCommitted({ height: 1, hash: "b1", txs: ["tx1"] });
  lc.onBlockFinalized(3);
  const s = lc.status("tx1");
  assert.equal(s.state, "FINALIZED");
  assert.equal(s.confirmations, 3);
});
