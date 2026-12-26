// B16 API now uses the single Piece 17 state machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TransactionLifecycle, txIdOf } from "../node/tx-lifecycle.js";
import { TxConflictError } from "../node/tx-conflict.js";

test("deterministic transaction id and idempotent receive", () => {
  const lc = new TransactionLifecycle();
  const tx = { from: "a", to: "b", amount: 5, nonce: 1 };
  const first = lc.receive(tx);
  const second = lc.receive(tx);
  assert.equal(first.txId, txIdOf(tx));
  assert.equal(second.state, "Received");
  assert.equal(lc.size, 1);
});

test("happy path and replay are no-op", () => {
  const lc = new TransactionLifecycle();
  const tx = { from: "a", to: "b", amount: 5, nonce: 2 };
  const id = lc.receive(tx).txId;
  lc.advanceTo(id, "Committed", { height: 7, blockHash: "a".repeat(64) });
  assert.equal(lc.status(id).state, "Committed");
  assert.equal(lc.advanceTo(id, "Committed").state, "Committed");
  assert.equal(lc.receive(tx).state, "Committed");
});

test("invalid transition and terminal transition fail closed", () => {
  const lc = new TransactionLifecycle();
  const id = lc.receive({ x: 1 }).txId;
  assert.throws(() => lc.transition(id, "Queued"), (error) => error.code === "TX_TRANSITION_ILLEGAL");
  lc.transition(id, "Rejected", { reasonCode: "BAD_TX" });
  assert.throws(() => lc.transition(id, "Validated"), (error) => error.code === "TX_TRANSITION_TERMINAL");
});

test("conflicting transactions are rejected at admission through the lifecycle", () => {
  const lifecycle = new TransactionLifecycle();
  const txA = { txId: "tx-a", inputs: ["input-1"] };
  const txB = { txId: "tx-b", inputs: ["input-1"] };
  lifecycle.admitTx(txA);
  assert.throws(() => lifecycle.admitTx(txB), (error) => error instanceof TxConflictError && error.code === "TX_CONFLICT_DOUBLE_SPEND");
});
