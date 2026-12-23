import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SlashingLedger, SlashingLedgerError, SLASH_REASONS } from "../node/slashing-ledger.js";

const ev = (over = {}) => ({ type: SLASH_REASONS.EQUIVOCATION, validator: "v1", height: 4, round: 0, blockA: "A".repeat(64), blockB: "B".repeat(64), signatureA: "sigA", signatureB: "sigB", ...over });

test("recordEvidence and dedupe", () => {
  const l = new SlashingLedger();
  assert.equal(l.recordEvidence(ev()).duplicate, false);
  assert.equal(l.recordEvidence(ev()).duplicate, true);
  assert.equal(l.stats().records, 1);
});

test("validate evidence rejects same block", () => {
  const l = new SlashingLedger();
  assert.throws(() => l.recordEvidence(ev({ blockA: "X".repeat(64), blockB: "X".repeat(64) })), SlashingLedgerError);
});

test("validate evidence rejects unknown type", () => {
  const l = new SlashingLedger();
  assert.throws(() => l.recordEvidence(ev({ type: "nope" })), SlashingLedgerError);
});

test("applySlash applies penalty once", () => {
  const l = new SlashingLedger();
  const stakes = new Map([["v1", 100], ["v2", 100]]);
  const r1 = l.applySlash(stakes, ev());
  assert.equal(r1.stakes.get("v1"), 100 * (1 - 0.05));
  assert.ok(r1.jailed.has("v1"));
  const r2 = l.applySlash(r1.stakes, ev());
  assert.equal(r2.alreadyApplied, true);
  assert.equal(r2.stakes.get("v1"), r1.stakes.get("v1"));
});

test("isSlashed", () => {
  const l = new SlashingLedger();
  l.applySlash(new Map([["v1", 100]]), ev());
  assert.equal(l.isSlashed("v1"), true);
  assert.equal(l.isSlashed("v2"), false);
});

test("checkDoubleSlash", () => {
  const l = new SlashingLedger();
  assert.equal(l.checkDoubleSlash(ev()), false);
  l.recordEvidence(ev());
  assert.equal(l.checkDoubleSlash(ev()), true);
});

test("missed duty slash uses fraction", () => {
  const l = new SlashingLedger();
  const e = { type: SLASH_REASONS.MISSED_DUTY, validator: "v2", height: 5 };
  l.recordEvidence(e);
  const r = l.applySlash(new Map([["v2", 1000]]), e);
  assert.equal(r.stakes.get("v2"), 1000 * (1 - 0.001));
});

test("durable persistence + recovery", () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-"));
  const p = join(dir, "slash.json");
  const l = new SlashingLedger({ filePath: p });
  l.recordEvidence(ev());
  // second persist creates backup of first
  l.recordEvidence({ ...ev(), height: 5 });
  const l2 = new SlashingLedger({ filePath: p });
  assert.equal(l2.records.size, 2);
  assert.equal(l2.isSlashed("v1"), false);
  rmSync(dir, { recursive: true, force: true });
});

test("recover from backup after corruption", () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-"));
  const p = join(dir, "slash.json");
  const l = new SlashingLedger({ filePath: p });
  l.recordEvidence(ev());
  // create backup by second write
  l.recordEvidence({ ...ev(), height: 6 });
  // corrupt main
  writeFileSync(p, "{bad");
  // constructor load throws; use a manual instance and recover()
  const l2 = new SlashingLedger();
  l2.filePath = p;
  const res = l2.recover();
  assert.equal(res.recovered, true);
  assert.equal(res.source, "backup");
  rmSync(dir, { recursive: true, force: true });
});
