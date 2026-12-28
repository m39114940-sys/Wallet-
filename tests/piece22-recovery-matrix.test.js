// PIECE 22: deterministic consensus recovery and 4-node fault matrix.
// No timers and no randomness: the fault schedule is fixed, so results are repeatable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FinalityTracker } from "../node/consensus-finality.js";
import { FaultMessageBuffer } from "../node/fault-message-buffer.js";
import { PartitionDetector } from "../node/partition-detector.js";
import { normalizeRecoveryPolicy, recoverNode } from "../node/consensus-recovery.js";

const H = (label) => createHash("sha256").update(String(label)).digest("hex");
const GENESIS = { height: 0, hash: H("genesis") };
const BLOCKS = [1, 2, 3, 4].map((height) => ({ height, hash: H(`block-${height}`) }));
const CANONICAL = [GENESIS, ...BLOCKS];
const cert = (n = 4) => Array.from({ length: n }, (_, i) => ({ validator: `v${i}`, signature: "sig" }));
const validators = ["v0", "v1", "v2", "v3"];
const policyOn = { enabled: true };
const config = { rules: "testnet" };

function finalityWithBlocks(filePath = null, upTo = 4) {
  const finality = new FinalityTracker({ filePath });
  for (let height = 1; height <= upTo; height += 1) {
    finality.recordCommitment({
      height,
      hash: H(`block-${height}`),
      round: 0,
      power: 3n,
      total: 4n,
      certificate: cert(),
      validators,
    });
  }
  return finality;
}

test("P22 recovery: policy flag defaults OFF and invalid policy is refused", () => {
  assert.equal(normalizeRecoveryPolicy().enabled, false);
  assert.throws(() => normalizeRecoveryPolicy({ enabled: 1 }), (error) => error.code === "RECOVERY_POLICY_INVALID");
  const finality = new FinalityTracker();
  assert.throws(
    () => recoverNode({ finality, localChain: [GENESIS], canonicalChain: CANONICAL }),
    (error) => error.code === "RECOVERY_POLICY_DISABLED",
  );
});

test("P22 recovery: a node behind catches up to the finalized tip and conflicting state is refused", () => {
  const finality = finalityWithBlocks();
  const staleLocal = [GENESIS, BLOCKS[0]];
  const recovered = recoverNode({ policy: policyOn, finality, localChain: staleLocal, canonicalChain: CANONICAL, config });
  assert.equal(recovered.adopted, true);
  assert.equal(recovered.caughtUp, true);
  assert.deepEqual(recovered.tip, { height: 4, hash: H("block-4") });
  assert.deepEqual(recovered.finalizedTip, { height: 4, hash: H("block-4") });

  // Idempotent when already current.
  const current = recoverNode({ policy: policyOn, finality, localChain: CANONICAL, canonicalChain: CANONICAL, config });
  assert.equal(current.adopted, false);
  assert.equal(current.caughtUp, false);

  // Conflicting local state and a stale/conflicting canonical chain fail closed.
  assert.throws(
    () => recoverNode({
      policy: policyOn, finality,
      localChain: [GENESIS, { height: 1, hash: H("other-1") }],
      canonicalChain: CANONICAL, config,
    }),
    (error) => error.code === "CHECKPOINT_CONFLICT",
  );
  assert.throws(
    () => recoverNode({ policy: policyOn, finality, localChain: [GENESIS], canonicalChain: [GENESIS], config }),
    (error) => error.code === "CHECKPOINT_STALE_CHAIN",
  );
  assert.throws(
    () => recoverNode({
      policy: policyOn, finality,
      localChain: [GENESIS],
      canonicalChain: [
        GENESIS,
        BLOCKS[0],
        { height: 2, hash: H("other-2") },
        { height: 3, hash: H("other-3") },
        { height: 4, hash: H("other-4") },
        { height: 5, hash: H("other-5") },
      ],
      config,
    }),
    (error) => error.code === "CHECKPOINT_CONFLICT",
  );
});

test("P22 recovery: restart from disk and repeated faults give the same tip as no faults", () => {
  const dir = mkdtempSync(join(tmpdir(), "snn-p22-recovery-"));
  try {
    const path = join(dir, "finality.json");
    const original = finalityWithBlocks(path);
    const baseline = recoverNode({ policy: policyOn, finality: original, localChain: CANONICAL, canonicalChain: CANONICAL, config });

    // Simulate a crashed node: new tracker loads persisted finality, local chain is behind.
    const restarted = new FinalityTracker({ filePath: path });
    const recovery = restarted.recover();
    assert.equal(recovery.recovered, true);
    assert.equal(restarted.finalizedHeight, 4);
    const stale = [GENESIS, BLOCKS[0], BLOCKS[1]];
    const first = recoverNode({ policy: policyOn, finality: restarted, localChain: stale, canonicalChain: CANONICAL, config });
    const repeated = recoverNode({ policy: policyOn, finality: restarted, localChain: stale, canonicalChain: CANONICAL, config });
    assert.deepEqual(first.tip, baseline.tip);
    assert.deepEqual(repeated.tip, baseline.tip);
    assert.deepEqual(first.finalizedTip, repeated.finalizedTip);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P22 fault matrix: four nodes with down, slow, restarted, partitioned and two-down faults converge to one tip", () => {
  // Fixed deterministic fault schedule, no timers or random source.
  const dir = mkdtempSync(join(tmpdir(), "snn-p22-matrix-"));
  try {
    const finalityFiles = [0, 1, 2, 3].map((index) => join(dir, `node-${index}.json`));
    const validatorsByNode = [0, 1, 2, 3].map((index) => {
      const local = finalityWithBlocks(finalityFiles[index], 4);
      return local;
    });

    // Baseline: four healthy nodes with the same canonical chain all agree.
    const baselineTips = validatorsByNode.map((finality) =>
      recoverNode({ policy: policyOn, finality, localChain: CANONICAL, canonicalChain: CANONICAL, config }).tip.hash);
    assert.equal(new Set(baselineTips).size, 1);

    // Node 0 goes down (falls behind), node 1 is slow (messages arrive late), node 2 restarts,
    // node 3 is partitioned then healed. Nodes 2 and 3 are both down together at one point.
    const staleChains = [
      [GENESIS],
      [GENESIS, BLOCKS[0]],
      [GENESIS, BLOCKS[0], BLOCKS[1]],
      [GENESIS],
    ];
    // Slow node receives consensus messages out of order after recovery.
    const slowApplied = [];
    const slowBuffer = new FaultMessageBuffer({ maxBuffered: 8, maxAhead: 8 }, {
      onApply: (message) => slowApplied.push(`${message.height}:${message.kind}`),
    });
    for (const height of [3, 2, 1]) slowBuffer.accept({ kind: "block", height, round: 0, id: `block-${height}`, epoch: 0 });
    assert.deepEqual(slowApplied, ["1:block", "2:block", "3:block"]);
    assert.equal(slowBuffer.accept({ kind: "block", height: 2, round: 0, id: "block-2", epoch: 0 }).status, "duplicate");

    // Partitioned node records missing-message windows, snapshots mid-partition, then heals.
    const partitionPolicy = { enabled: true, windowRounds: 3, minMissingEvents: 3, recoveryRounds: 2, maxTrackedRounds: 8 };
    const partitioned = new PartitionDetector(partitionPolicy);
    for (let round = 0; round < 3; round += 1) {
      partitioned.record({ height: 1, round, expected: validators, observed: ["v0", "v1"] });
    }
    assert.equal(partitioned.evaluate().state, "partitioned");
    const snap = partitioned.snapshot();
    const restartedDetector = new PartitionDetector(partitionPolicy);
    restartedDetector.restore(snap);
    assert.equal(restartedDetector.evaluate().state, "partitioned");
    for (let round = 3; round < 5; round += 1) {
      restartedDetector.record({ height: 1, round, expected: validators, observed: validators });
    }
    assert.equal(restartedDetector.evaluate().state, "healthy");

    // Recover all four nodes after their different faults. Node 2's tracker is reopened from disk.
    const reopened = new FinalityTracker({ filePath: finalityFiles[2] });
    assert.equal(reopened.recover().recovered, true);
    const trackers = [validatorsByNode[0], validatorsByNode[1], reopened, validatorsByNode[3]];
    const tipHashes = [];
    for (let index = 0; index < 4; index += 1) {
      const result = recoverNode({
        policy: policyOn,
        finality: trackers[index],
        localChain: staleChains[index],
        canonicalChain: CANONICAL,
        config,
      });
      tipHashes.push(result.tip.hash);
      assert.equal(result.finalizedTip.hash, H("block-4"));
    }
    assert.equal(new Set(tipHashes).size, 1, `nodes disagree: ${tipHashes.join(",")}`);
    assert.equal(tipHashes[0], baselineTips[0], "faults then heal give the same result as no faults");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
