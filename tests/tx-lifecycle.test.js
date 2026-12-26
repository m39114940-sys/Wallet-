import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TxLifecycle,
  TX_STATES,
  TX_TRANSITION_TABLE,
  TERMINAL_STATES,
  assertTransitionAllowed,
  transitionAllowed,
} from "../node/tx-lifecycle.js";

const id = (n) => n.toString(16).padStart(64, "0");
const code = (fn, expected) => assert.throws(fn, (error) => error.code === expected);

test("lifecycle moves only through the explicit table and reaches Committed", () => {
  const lc = new TxLifecycle();
  lc.receive(id(1));
  lc.transition(id(1), "Validated");
  lc.transition(id(1), "Queued");
  lc.transition(id(1), "Selected");
  lc.transition(id(1), "Executing");
  lc.transition(id(1), "Committed", { height: 1, blockHash: id(99) });
  const s = lc.status(id(1));
  assert.equal(s.state, "Committed");
  assert.equal(s.height, 1);
  assert.equal(s.blockHash, id(99));
});

test("every non-table transition is refused with a stable reason code", () => {
  for (const from of TX_STATES) {
    for (const to of TX_STATES) {
      const allowed = Object.prototype.hasOwnProperty.call(TX_TRANSITION_TABLE[from], to);
      assert.equal(transitionAllowed(from, to), allowed);
      if (allowed) continue;
      if (TERMINAL_STATES.has(from)) {
        code(() => assertTransitionAllowed(from, to), "TX_TRANSITION_TERMINAL");
      } else {
        code(() => assertTransitionAllowed(from, to), "TX_TRANSITION_ILLEGAL");
      }
    }
  }
});

test("terminal states can never leave, even by replay or late transition", () => {
  const lc = new TxLifecycle();
  lc.receive(id(1));
  lc.transition(id(1), "Rejected");
  assert.equal(lc.isTerminal(id(1)), true);
  code(() => lc.transition(id(1), "Received"), "TX_TRANSITION_TERMINAL");
  code(() => lc.transition(id(1), "Validated"), "TX_TRANSITION_TERMINAL");
  // Replayed receive is idempotent and does not move the state.
  assert.equal(lc.receive(id(1)).state, "Rejected");
});

test("late Queued/Selected transitions cannot regress or double-apply a committed tx", () => {
  const lc = new TxLifecycle();
  lc.receive(id(2));
  lc.advanceTo(id(2), "Committed", { height: 1, blockHash: id(20) });
  code(() => lc.transition(id(2), "Executing"), "TX_TRANSITION_TERMINAL");
  code(() => lc.transition(id(2), "Queued"), "TX_TRANSITION_TERMINAL");
  assert.equal(lc.receive(id(2)).state, "Committed");
  assert.equal(lc.advanceTo(id(2), "Committed").state, "Committed");
});

test("unknown tx cannot be transitioned and received tx cannot skip a step", () => {
  const lc = new TxLifecycle();
  code(() => lc.transition(id(3), "Validated"), "TX_UNKNOWN");
  lc.receive(id(33));
  code(() => lc.transition(id(33), "Queued"), "TX_TRANSITION_ILLEGAL");
  assert.equal(lc.status(id(33)).state, "Received");
});

test("full lifecycle refuses new entries instead of evicting terminal proof", () => {
  const lc = new TxLifecycle({ maxEntries: 2 });
  lc.receive(id(1));
  lc.transition(id(1), "Rejected");
  lc.receive(id(2));
  code(() => lc.receive(id(3)), "TX_LIFECYCLE_FULL");
  assert.equal(lc.status(id(1)).state, "Rejected");
});

test("status returns all required fields", () => {
  const lc = new TxLifecycle();
  lc.receive(id(4));
  const s = lc.status(id(4));
  for (const key of ["txId", "state", "reasonCode", "height", "blockHash", "confirmations", "updatedAt"]) {
    assert.ok(Object.prototype.hasOwnProperty.call(s, key), key);
  }
});

test("reconcileChain commits chain txs and expires non-terminal entries absent from chain", () => {
  const lc = new TxLifecycle();
  lc.receive(id(5));
  lc.advanceTo(id(5), "Queued");
  lc.receive(id(6));
  lc.transition(id(6), "Rejected"); // terminal, absent from chain: remains proof
  lc.advanceTo(id(7), "Committed", { height: 2, blockHash: id(70) });
  const result = lc.reconcileChain([
    { txId: id(5), height: 3, blockHash: id(80) },
    { txId: id(7), height: 2, blockHash: id(70) },
  ]);
  assert.ok(result.recovered > 0);
  assert.equal(lc.status(id(5)).state, "Committed");
  assert.equal(lc.status(id(5)).height, 3);
  assert.equal(lc.status(id(6)).state, "Rejected");
  assert.equal(lc.status(id(7)).state, "Committed");
});

test("reconcileChain refuses committed chain tx missing from the restored chain", () => {
  const lc = new TxLifecycle();
  lc.receive(id(8));
  lc.advanceTo(id(8), "Committed", { height: 1, blockHash: id(81) });
  code(() => lc.reconcileChain([]), "TX_LOG_CHAIN_MISMATCH");
});

test("reconcileChain refuses a terminal non-committed tx that appears in the chain", () => {
  const lc = new TxLifecycle();
  lc.receive(id(9));
  lc.transition(id(9), "Rejected");
  code(() => lc.reconcileChain([{ txId: id(9), height: 1, blockHash: id(91) }]), "TX_LOG_CHAIN_MISMATCH");
});
