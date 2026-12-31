import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConsensusEconomicsIntegration, DEFAULT_FEATURE_FLAGS } from "../node/stage5-integration.js";
import { SlashingLedger, SLASH_REASONS } from "../node/slashing-ledger.js";
import { FinalityTracker } from "../node/consensus-finality.js";

const H = (h) => "a".repeat(63) + (h % 10).toString(16);
const cert = (n = 4) => Array.from({ length: n }, (_, i) => ({ validator: `v${i}`, signature: "sig" }));

function mk() {
  const dir = mkdtempSync(join(tmpdir(), "s5-"));
  const integ = new ConsensusEconomicsIntegration({
    enabled: true,
    featureFlags: { consensusFinality: true, slashing: true, economics: true, atomicTransfers: true },
    dataDir: dir,
  });
  return { dir, integ };
}

test("feature flags default off", () => {
  const dir = mkdtempSync(join(tmpdir(), "s5-"));
  const integ = new ConsensusEconomicsIntegration({ enabled: false, dataDir: dir });
  assert.equal(integ.featureOn("consensusFinality"), false);
  assert.equal(integ.processBlock({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() }).skipped.includes("consensusFinality"), true);
  rmSync(dir, { recursive: true, force: true });
});

test("full lifecycle: block -> finality -> reward -> slash -> restart recovery", async () => {
  const { dir, integ } = mk();
  const r = integ.processBlock({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.ok(r.finality);
  assert.equal(integ.finality.finalizedHeight, 1);
  const rr = integ.distributeRewards(1000n, [{ id: "v0", weight: 1n }, { id: "v1", weight: 1n }]);
  assert.equal(rr.skipped, false);
  const sum = rr.result.reduce((x, y) => x + y.amount, 0n);
  assert.equal(sum, 1000n);
  integ.transfers.setBalance("miner", 500n);
  const tr = integ.transfer({ from: "miner", to: "treasury", amount: 100n, idempotencyKey: "k1" });
  assert.equal(tr.skipped, false);
  assert.equal(integ.transfers.balanceOf("miner"), 400n);
  const ev = { type: SLASH_REASONS.EQUIVOCATION, validator: "v0", height: 2, round: 0, blockA: "A".repeat(64), blockB: "B".repeat(64), signatureA: "sA", signatureB: "sB" };
  integ.slashing.recordEvidence(ev);
  const sr = integ.applySlash(new Map([["v0", 1000]]), ev);
  assert.equal(sr.jailed.has("v0"), true);
  const integ2 = new ConsensusEconomicsIntegration({ enabled: true, featureFlags: { consensusFinality: true, slashing: true, economics: true, atomicTransfers: true }, dataDir: dir });
  const rec = integ2.recover();
  assert.equal(rec.transfers.recovered, true);
  assert.equal(rec.slashing.recovered, true);
  assert.equal(integ2.transfers.balanceOf("miner"), 400n);
  assert.equal(integ2.slashing.isSlashed("v0"), true);
  assert.equal(integ2.finality.finalizedHeight, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("double-spend prevented by idempotency", () => {
  const { dir, integ } = mk();
  integ.transfers.setBalance("a", 100n);
  const r1 = integ.transfer({ from: "a", to: "b", amount: 60n, idempotencyKey: "dup" });
  const r2 = integ.transfer({ from: "a", to: "b", amount: 60n, idempotencyKey: "dup" });
  assert.equal(r2.result.replayed, true);
  assert.equal(integ.transfers.balanceOf("a"), 40n);
  assert.equal(integ.transfers.balanceOf("b"), 60n);
  rmSync(dir, { recursive: true, force: true });
});

test("insufficient balance fails and leaves state", () => {
  const { dir, integ } = mk();
  integ.transfers.setBalance("a", 10n);
  assert.throws(() => integ.transfer({ from: "a", to: "b", amount: 30n, idempotencyKey: "k2" }), Error);
  assert.equal(integ.transfers.balanceOf("a"), 10n);
  rmSync(dir, { recursive: true, force: true });
});

test("reorg above finality rejected", () => {
  const { dir, integ } = mk();
  integ.processBlock({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => integ.finality.acceptBlock({ height: 1, hash: H(9) }), Error);
  rmSync(dir, { recursive: true, force: true });
});

test("forged vote/equivocation evidence dedupes", () => {
  const { dir, integ } = mk();
  const ev2 = { type: SLASH_REASONS.EQUIVOCATION, validator: "vX", height: 4, round: 0, blockA: "A".repeat(64), blockB: "B".repeat(64), signatureA: "s", signatureB: "s" };
  integ.slashing.recordEvidence(ev2);
  assert.equal(integ.slashing.checkDoubleSlash(ev2), true);
  rmSync(dir, { recursive: true, force: true });
});

test("numeric overflow / NaN guards", () => {
  const { dir, integ } = mk();
  assert.throws(() => integ.transfers.setBalance("a", -1n), Error);
  assert.throws(() => integ.transfers.setBalance("a", 2_000_000_000_000_000n), Error);
  assert.throws(() => integ.transfer({ from: "a", to: "b", amount: 1.5, idempotencyKey: "x" }), Error);
  rmSync(dir, { recursive: true, force: true });
});

test("batch transfer all-or-nothing", () => {
  const { dir, integ } = mk();
  integ.transfers.setBalance("a", 100n);
  integ.transfers.setBalance("b", 50n);
  assert.throws(() => integ.transfers.batchTransfer([
    { from: "a", to: "c", amount: 40n, idempotencyKey: "b1" },
    { from: "b", to: "c", amount: 100n, idempotencyKey: "b2" },
  ]), Error);
  assert.equal(integ.transfers.balanceOf("a"), 100n);
  assert.equal(integ.transfers.balanceOf("b"), 50n);
  rmSync(dir, { recursive: true, force: true });
});

test("crash recovery from backup", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s5-"));
  const integ = new ConsensusEconomicsIntegration({ enabled: true, featureFlags: { consensusFinality: true, slashing: true, economics: true, atomicTransfers: true }, dataDir: dir });
  integ.transfers.setBalance("a", 100n);
  integ.transfers.setBalance("a", 200n);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(dir, "transfers.json"), "{bad");
  const integ2 = new ConsensusEconomicsIntegration({ enabled: true, featureFlags: { consensusFinality: true, slashing: true, economics: true, atomicTransfers: true }, dataDir: dir });
  const rec = integ2.recover();
  assert.equal(rec.transfers.recovered, true);
  rmSync(dir, { recursive: true, force: true });
});

test("fuzz: reward distribution conserves total", () => {
  const { dir, integ } = mk();
  for (let i = 0; i < 200; i++) {
    const n = 1 + Math.floor(Math.random() * 5);
    const recipients = [];
    for (let j = 0; j < n; j++) {
      const w = 1n + BigInt(Math.floor(Math.random() * 9));
      recipients.push({ id: `r${j}`, weight: w });
    }
    const total = BigInt(Math.floor(Math.random() * 10000));
    const d = new (integ.rewards.constructor)({ maxShareBps: 10000n });
    const out = d.distribute(total, recipients);
    const sum = out.reduce((x, y) => x + y.amount, 0n);
    assert.equal(sum, total, `conservation failed total=${total}`);
    for (const r of out) {
      assert.ok(r.amount >= 0n);
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("fuzz: transfer idempotency and balance invariants", () => {
  const { dir, integ } = mk();
  integ.transfers.setBalance("a", 1000n);
  integ.transfers.setBalance("b", 0n);
  // A replay must repeat the original request exactly: the ledger rejects a
  // reused idempotency key that carries a different amount
  // (TRANSFER_IDEMPOTENCY_MISMATCH, covered in b113-accounting-phone.test.js).
  // So remember each key's amount and replay with that same amount here.
  const amounts = new Map();
  for (let i = 0; i < 50; i++) {
    const amt = BigInt(1 + Math.floor(Math.random() * 10));
    const key = `k${i}`;
    amounts.set(key, amt);
    try { integ.transfer({ from: "a", to: "b", amount: amt, idempotencyKey: key }); } catch {}
  }
  const aBefore = integ.transfers.balanceOf("a");
  const bBefore = integ.transfers.balanceOf("b");
  for (const [key, amt] of amounts) {
    integ.transfer({ from: "a", to: "b", amount: amt, idempotencyKey: key });
  }
  assert.equal(integ.transfers.balanceOf("a"), aBefore);
  assert.equal(integ.transfers.balanceOf("b"), bBefore);
  assert.ok(integ.transfers.balanceOf("a") + integ.transfers.balanceOf("b") === 1000n);
  rmSync(dir, { recursive: true, force: true });
});

test("snapshot shape", () => {
  const { dir, integ } = mk();
  const s = integ.snapshot();
  assert.equal(typeof s.enabled, "boolean");
  assert.equal(typeof s.finality, "object");
  rmSync(dir, { recursive: true, force: true });
});
