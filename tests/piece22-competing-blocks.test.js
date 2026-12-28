// PIECE 22: adversarial competing-block tests.
// Reuses chain/forkchoice.js and node/consensus-finality.js; no second fork choice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chainWork, compareCanonicalChains, decideAdoption, selectCanonicalChain } from "../chain/forkchoice.js";
import {
  applyCompetingCandidate,
  evaluateCompetingChains,
  recordFinalizedWinner,
} from "../node/competing-blocks.js";
import { FinalityTracker } from "../node/consensus-finality.js";

const H = (label) => createHash("sha256").update(String(label)).digest("hex");
const HYBRID = { chainId: "snn-p22-fc", rules: "hybrid-v1" };
const EASY = "0000" + "f".repeat(60);
const HARD = "0000" + "0".repeat(4) + "f".repeat(56);
const block = (label, target, height) => ({
  hash: H(label),
  height,
  ...(target === undefined ? {} : { work: { nonce: 0, target } }),
});
const GENESIS = block("genesis", undefined, 0);
const cert = (n = 4) => Array.from({ length: n }, (_, i) => ({ validator: `v${i}`, signature: "sig" }));
const validators = ["v0", "v1", "v2", "v3"];

test("P22 competing blocks: equal work gives the same deterministic winner on every node", () => {
  const a = [GENESIS, block("a1", EASY, 1)];
  const b = [GENESIS, block("b1", EASY, 1)];
  assert.equal(chainWork(a, HYBRID), chainWork(b, HYBRID), "candidates must have equal work");
  const nodeOne = evaluateCompetingChains({ candidates: [a, b], config: HYBRID });
  const nodeTwo = evaluateCompetingChains({ candidates: [b, a], config: HYBRID });
  assert.equal(nodeOne.winnerTipHash, nodeTwo.winnerTipHash, "arrival order must not change the winner");
  const expected = H("a1") < H("b1") ? H("a1") : H("b1");
  assert.equal(nodeOne.winnerTipHash, expected, "fixed tie rule: lower tip hash wins");
  assert.equal(selectCanonicalChain([a, b], HYBRID), selectCanonicalChain([b, a], HYBRID));
  assert.equal(compareCanonicalChains(a, b, HYBRID), H("a1") < H("b1") ? -1 : 1);
});

test("P22 competing blocks: unequal work picks the heavier chain and keeps decideAdoption unchanged", () => {
  const light = [GENESIS, block("light1", EASY, 1)];
  const heavy = [GENESIS, block("heavy1", HARD, 1)];
  const result = evaluateCompetingChains({ candidates: [light, heavy], config: HYBRID });
  assert.equal(result.winnerTipHash, H("heavy1"));
  const lightEval = result.evaluations.find((entry) => entry.tipHash === H("light1"));
  const heavyEval = result.evaluations.find((entry) => entry.tipHash === H("heavy1"));
  assert.ok(heavyEval.work > lightEval.work);
  // Existing local-preference rule is unchanged: equal work never replaces the local chain.
  const tie = [GENESIS, block("other1", EASY, 1)];
  assert.deepEqual(decideAdoption(light, tie, HYBRID), { adopt: false, reason: "diverges" });
});

test("P22 competing blocks: a candidate below or conflicting with a finalized checkpoint is refused", () => {
  const finality = new FinalityTracker();
  const a1 = block("a1", EASY, 1);
  const a2 = block("a2", EASY, 2);
  finality.recordCommitment({ height: 1, hash: a1.hash, round: 0, power: 3n, total: 4n, certificate: cert(), validators });
  finality.recordCommitment({ height: 2, hash: a2.hash, round: 0, power: 3n, total: 4n, certificate: cert(), validators });
  const below = [GENESIS, a1];
  const conflicting = [GENESIS, block("b1", EASY, 1), block("b2", EASY, 2), block("b3", EASY, 3)];
  const valid = [GENESIS, a1, a2, block("a3", EASY, 3)];
  const result = evaluateCompetingChains({ candidates: [below, conflicting, valid], config: HYBRID, finality });
  assert.equal(result.winnerTipHash, H("a3"));
  assert.equal(result.evaluations.find((entry) => entry.tipHash === a1.hash).rejection, "CHECKPOINT_STALE_CHAIN");
  assert.equal(result.evaluations.find((entry) => entry.tipHash === H("b3")).rejection, "CHECKPOINT_CONFLICT");
  assert.throws(
    () => evaluateCompetingChains({ candidates: [below, conflicting], config: HYBRID, finality }),
    (error) => error.code === "COMPETING_BLOCK_NO_ELIGIBLE_CHAIN" && error.causeCode === "CHECKPOINT_STALE_CHAIN",
  );
});

test("P22 competing blocks: reorg at the limit is allowed, past the limit fails loudly, and reorg depth 0 is the default", () => {
  const finality = new FinalityTracker({ maxReorgDepth: 1 });
  const local = [GENESIS, block("a1", EASY, 1), block("a2", EASY, 2)];
  const atLimit = [GENESIS, block("a1", EASY, 1), block("b2", EASY, 2)];
  const pastLimit = [GENESIS, block("b1", EASY, 1), block("b2", EASY, 2)];
  assert.equal(finality.assertReorgAllowed(local, atLimit), 1);
  assert.equal(applyCompetingCandidate({ localChain: local, candidateChain: atLimit, config: HYBRID, finality }).adopt, false);
  assert.throws(
    () => applyCompetingCandidate({ localChain: local, candidateChain: pastLimit, config: HYBRID, finality }),
    (error) => error.code === "REORG_TOO_DEEP",
  );
  assert.throws(
    () => finality.tryReorg(local, pastLimit, HYBRID),
    (error) => error.code === "REORG_TOO_DEEP",
  );
  const strict = new FinalityTracker();
  assert.equal(strict.maxReorgDepth, 0);
  assert.throws(() => strict.assertReorgAllowed(local, atLimit), (error) => error.code === "REORG_TOO_DEEP");
});

test("P22 competing blocks: a finalized block is never replaced and conflicting finality is refused with its code", () => {
  const finality = new FinalityTracker({ maxReorgDepth: 4 });
  const a1 = block("a1", EASY, 1);
  finality.recordCommitment({ height: 1, hash: a1.hash, round: 0, power: 3n, total: 4n, certificate: cert(), validators });
  const winner = [GENESIS, a1, block("a2", EASY, 2)];
  recordFinalizedWinner({ finality, winner, commitment: { round: 0, power: 3n, total: 4n, certificate: cert(), validators } });
  assert.equal(finality.finalizedHash, H("a2"));
  const competing = [GENESIS, a1, block("b2", EASY, 2), block("b3", HARD, 3)];
  // Even a heavier chain cannot replace a finalized block.
  assert.throws(
    () => applyCompetingCandidate({ localChain: winner, candidateChain: competing, config: HYBRID, finality }),
    (error) => error.code === "REORG_TOO_DEEP" || error.code === "CHECKPOINT_CONFLICT",
  );
  assert.throws(() => finality.rejectConflictingBlock({ height: 2, hash: H("b2") }), (error) => error.code === "CHECKPOINT_CONFLICT");
  assert.throws(
    () => finality.recordCommitment({ height: 2, hash: H("b2"), round: 0, power: 3n, total: 4n, certificate: cert(), validators }),
    (error) => error.code === "FINALITY_CONFLICT",
  );
  assert.equal(finality.finalizedHash, H("a2"));
});
