import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RewardDistributor, AtomicTransferLedger, EconomicRewardsError } from "../node/economic-rewards.js";

test("distribute conserves total", () => {
  const d = new RewardDistributor();
  const out = d.distribute(1000n, [{ id: "a", weight: 1n }, { id: "b", weight: 2n }, { id: "c", weight: 1n }]);
  const sum = out.reduce((x, r) => x + r.amount, 0n);
  assert.equal(sum, 1000n);
  assert.equal(out.length, 3);
});

test("distribute rejects empty recipients", () => {
  const d = new RewardDistributor();
  assert.throws(() => d.distribute(10n, []), EconomicRewardsError);
});

test("distribute rejects zero weight", () => {
  const d = new RewardDistributor();
  assert.throws(() => d.distribute(10n, [{ id: "a", weight: 0n }]), EconomicRewardsError);
});

test("distribute rejects share exceeding cap", () => {
  const d = new RewardDistributor({ maxShareBps: 1000n });
  assert.throws(() => d.distribute(100n, [{ id: "whale", weight: 9n }, { id: "small", weight: 1n }]), EconomicRewardsError);
});

test("splitFee sums exactly", () => {
  const d = new RewardDistributor();
  const s = d.splitFee(10000n, { validators: 8500n, miners: 500n, treasury: 500n, burn: 500n });
  assert.equal(s.validators + s.miners + s.treasury + s.burn, 10000n);
});

test("splitFee rejects bad sum", () => {
  const d = new RewardDistributor();
  assert.throws(() => d.splitFee(100n, { validators: 5000n, miners: 5000n, treasury: 1n, burn: 0n }), EconomicRewardsError);
});

test("transfer basic", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  const r = l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k1" });
  assert.equal(r.replayed, false);
  assert.equal(l.balanceOf("a"), 70n);
  assert.equal(l.balanceOf("b"), 30n);
});

test("transfer insufficient fails", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 10n);
  assert.throws(() => l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k2" }), EconomicRewardsError);
  // balance unchanged
  assert.equal(l.balanceOf("a"), 10n);
});

test("transfer idempotent replay", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  const r1 = l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k3" });
  const r2 = l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k3" });
  assert.equal(r2.replayed, true);
  assert.equal(l.balanceOf("a"), 70n);
  assert.equal(l.balanceOf("b"), 30n);
});

test("transfer self rejected", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  assert.throws(() => l.transfer({ from: "a", to: "a", amount: 10n, idempotencyKey: "k4" }), EconomicRewardsError);
});

test("batch transfer all-or-nothing", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  l.setBalance("b", 50n);
  assert.throws(() => l.batchTransfer([
    { from: "a", to: "c", amount: 40n, idempotencyKey: "b1" },
    { from: "b", to: "c", amount: 100n, idempotencyKey: "b2" },
  ]), EconomicRewardsError);
  // rolled back: a unchanged
  assert.equal(l.balanceOf("a"), 100n);
  assert.equal(l.balanceOf("b"), 50n);
});

test("batch transfer success", () => {
  const l = new AtomicTransferLedger();
  l.setBalance("a", 100n);
  const res = l.batchTransfer([
    { from: "a", to: "b", amount: 40n, idempotencyKey: "s1" },
    { from: "a", to: "c", amount: 20n, idempotencyKey: "s2" },
  ]);
  assert.equal(res.length, 2);
  assert.equal(l.balanceOf("a"), 40n);
  assert.equal(l.balanceOf("b"), 40n);
  assert.equal(l.balanceOf("c"), 20n);
});

test("durable persistence + recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-"));
  const p = join(dir, "transfers.json");
  const l = new AtomicTransferLedger({ filePath: p });
  l.setBalance("a", 100n);
  l.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "t1" });
  const l2 = new AtomicTransferLedger({ filePath: p });
  assert.equal(l2.balanceOf("a"), 70n);
  assert.equal(l2.balanceOf("b"), 30n);
  assert.equal(l2.transfers.size, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("recover from backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr-"));
  const p = join(dir, "transfers.json");
  const l = new AtomicTransferLedger({ filePath: p });
  l.setBalance("a", 100n);
  l.setBalance("a", 200n); // second persist creates backup
  const { writeFileSync } = await import("node:fs");
  writeFileSync(p, "{bad");
  const l2 = new AtomicTransferLedger();
  l2.filePath = p;
  const res = l2.recover();
  assert.equal(res.recovered, true);
  rmSync(dir, { recursive: true, force: true });
});

test("stats shape", () => {
  const l = new AtomicTransferLedger();
  const s = l.stats();
  assert.equal(typeof s.accounts, "number");
});
