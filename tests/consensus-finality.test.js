import test from "node:test";
import assert from "node:assert/strict";
import { FinalityTracker, ConsensusFinalityError } from "../node/consensus-finality.js";

const H = (h) => "a".repeat(63) + (h % 10).toString(16);
const cert = (n = 4) => Array.from({ length: n }, (_, i) => ({ validator: `v${i}`, signature: "sig" }));

test("recordCommitment requires quorum and advances finality", () => {
  const t = new FinalityTracker();
  const e = t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.equal(e.height, 1);
  assert.equal(t.finalizedHeight, 1);
  assert.equal(t.isFinalized(1, H(1)), true);
});

test("recordCommitment rejects no quorum", () => {
  const t = new FinalityTracker();
  assert.throws(() => t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 2n, total: 4n, certificate: cert() }), ConsensusFinalityError);
});

test("finality monotonic: cannot record below finalized", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => t.recordCommitment({ height: 1, hash: H(2), round: 0, power: 3n, total: 4n, certificate: cert() }), ConsensusFinalityError);
});

test("contiguous finality advances across heights", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  t.recordCommitment({ height: 2, hash: H(2), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.equal(t.finalizedHeight, 2);
  assert.equal(t.finalizedTip().height, 2);
});

test("acceptBlock rejects below finalized", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => t.acceptBlock({ height: 1, hash: H(9) }), ConsensusFinalityError);
  assert.equal(t.acceptBlock({ height: 2, hash: H(2) }), true);
});

test("rejectBlock cannot reject finalized", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => t.rejectBlock(1, H(1), "bad"), ConsensusFinalityError);
  assert.equal(t.rejectBlock(2, H(2), "bad"), true);
});

test("handleEquivocation dedupes", () => {
  const t = new FinalityTracker();
  const ev = { validator: "v1", height: 4, round: 0 };
  assert.deepEqual(t.handleEquivocation(ev), { duplicate: false, recorded: true });
  assert.deepEqual(t.handleEquivocation(ev), { duplicate: true });
  assert.equal(t.stats().equivocations, 1);
});

test("handleMissedSlot records", () => {
  const t = new FinalityTracker();
  assert.equal(t.handleMissedSlot(5, "v2"), true);
  assert.equal(t.handleMissedSlotRound(5, 0, new Set(["v1"]), ["v1", "v2"]).missed, 1);
});

test("checkTimeout", () => {
  const t = new FinalityTracker({ roundTimeoutMs: 100 });
  assert.equal(t.checkTimeout(1, 0, 0, 50), false);
  assert.equal(t.checkTimeout(1, 0, 0, 200), true);
  assert.equal(t.stats().timeouts, 1);
});

test("forkChoice rejects crossing finality", () => {
  const t = new FinalityTracker();
  const g = { hash: "g".repeat(64) };
  const a = { hash: "a".repeat(64) };
  t.recordCommitment({ height: 1, hash: a.hash, round: 0, power: 3n, total: 4n, certificate: cert() });
  const local = [g, a];
  const cand = [g, { hash: "b".repeat(64) }];
  const r = t.forkChoice(local, cand, { rules: "testnet" });
  assert.equal(r.adopt, false);
});

test("reset cannot go below finalized", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => t.reset(0), ConsensusFinalityError);
  assert.equal(t.reset(2), true);
});

test("stats shape", () => {
  const t = new FinalityTracker();
  const s = t.stats();
  assert.equal(typeof s.finalizedHeight, "number");
  assert.equal(typeof s.commits, "number");
});
