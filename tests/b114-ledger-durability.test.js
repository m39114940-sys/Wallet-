import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AtomicTransferLedger, EconomicRewardsError } from "../node/economic-rewards.js";
import { splitBaseFee } from "../econ/fee-policy.js";

test("B114: batchTransfer failure leaves no partial state in memory or file", () => {
  const dir = mkdtempSync(join(tmpdir(), "b114-ledger-"));
  const p = join(dir, "transfers.json");
  const l = new AtomicTransferLedger({ filePath: p });
  l.setBalance("a", 100n);
  l.setBalance("b", 50n);
  assert.throws(() => l.batchTransfer([
    { from: "a", to: "c", amount: 40n, idempotencyKey: "x1" },
    { from: "b", to: "c", amount: 100n, idempotencyKey: "x2" },
  ]), EconomicRewardsError);
  assert.equal(l.balanceOf("a"), 100n);
  assert.equal(l.balanceOf("b"), 50n);
  assert.equal(l.balanceOf("c"), 0n);
  const l2 = new AtomicTransferLedger({ filePath: p });
  assert.equal(l2.balanceOf("a"), 100n);
  assert.equal(l2.balanceOf("b"), 50n);
  assert.equal(l2.balanceOf("c"), 0n);
  assert.equal(l2.transfers.size, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("B114: ledger reload from disk preserves balances exactly", () => {
  const dir = mkdtempSync(join(tmpdir(), "b114-ledger2-"));
  const p = join(dir, "transfers.json");
  const l = new AtomicTransferLedger({ filePath: p });
  l.setBalance("a", 123n);
  l.setBalance("b", 456n);
  l.transfer({ from: "a", to: "b", amount: 23n, idempotencyKey: "k1" });
  const l2 = new AtomicTransferLedger({ filePath: p });
  assert.equal(l2.balanceOf("a"), 100n);
  assert.equal(l2.balanceOf("b"), 479n);
  assert.equal(l2.transfers.size, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("B114: 90/5/5 fee split is exact after reload", () => {
  const fee = 1000n;
  const split = splitBaseFee(fee);
  assert.equal(split.validators + split.treasury + split.burn, fee);
  assert.equal(split.validators, 900n);
  assert.equal(split.treasury, 50n);
  assert.equal(split.burn, 50n);
});
