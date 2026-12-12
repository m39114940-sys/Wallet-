import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger } from "../js/ledger.js";
import { persistLedgerMutation } from "../js/ledger-persistence.js";

const ALICE = "snn1" + "a".repeat(40);
const BOB = "snn1" + "b".repeat(40);

test("failed wallet snapshot persistence restores the previous verified ledger", async () => {
  const ledger = new Ledger("snn-testnet");
  ledger.genesisMint(ALICE, 100n);
  await assert.rejects(
    persistLedgerMutation(
      ledger,
      (current) => current.protocolMove({ from: ALICE, to: BOB, amount: 25n }),
      async () => false,
      (snapshot) => Ledger.fromSnapshot(snapshot, "snn-testnet"),
    ),
    (error) => {
      assert.equal(error.code, "STORAGE_FAULT");
      assert.equal(error.restoredLedger.balanceOf(ALICE), 100n);
      assert.equal(error.restoredLedger.balanceOf(BOB), 0n);
      assert.equal(error.restoredLedger.height, 1);
      return true;
    },
  );
  // The caller swaps in error.restoredLedger; the mutated instance is never returned as committed.
  assert.equal(ledger.balanceOf(ALICE), 75n);
  assert.equal(ledger.balanceOf(BOB), 25n);
});

test("successful wallet snapshot persistence retains the mutation", async () => {
  const ledger = new Ledger("snn-testnet");
  ledger.genesisMint(ALICE, 100n);
  const result = await persistLedgerMutation(
    ledger,
    (current) => current.protocolMove({ from: ALICE, to: BOB, amount: 25n }),
    async () => true,
    (snapshot) => Ledger.fromSnapshot(snapshot, "snn-testnet"),
  );
  assert.equal(result.height, 2);
  assert.equal(ledger.balanceOf(ALICE), 75n);
  assert.equal(ledger.balanceOf(BOB), 25n);
});
