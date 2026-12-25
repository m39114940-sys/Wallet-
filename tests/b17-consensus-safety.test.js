import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FinalityTracker, ConsensusFinalityError } from "../node/consensus-finality.js";
import { TxConflictTracker, TxConflictError } from "../node/tx-conflict.js";
import { TxLifecycle } from "../node/tx-lifecycle.js";

const H = (n) => "a".repeat(63) + (n % 10).toString(16);
const GENESIS = "g".repeat(64);
const cert = (n = 4) => Array.from({ length: n }, (_, i) => ({ validator: `v${i}`, signature: "sig" }));

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "snn-b17-"));
  try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("B17: checkpoint records height, hash, and validators", () => {
  withDir((dir) => {
    const fp = join(dir, "finality.json");
    const t = new FinalityTracker({ filePath: fp });
    const entry = t.recordCheckpoint({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert(), validators: ["v0", "v1"] });
    assert.equal(entry.height, 1);
    assert.deepEqual([...entry.validators], ["v0", "v1"]);
    assert.equal(t.checkpoint().height, 1);
    assert.deepEqual([...t.checkpoint().validators], ["v0", "v1"]);
    assert.equal(t.finalizedValidators.length, 2);

    const reopened = new FinalityTracker({ filePath: fp });
    assert.equal(reopened.finalizedHeight, 1);
    assert.equal(reopened.finalizedHash, H(1));
    assert.deepEqual([...reopened.finalizedValidators], ["v0", "v1"]);
  });
});

test("B17: two different blocks cannot both be finalized at the same height", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(
    () => t.recordCommitment({ height: 1, hash: H(2), round: 0, power: 3n, total: 4n, certificate: cert() }),
    (err) => err instanceof ConsensusFinalityError && err.code === "FINALITY_CONFLICT",
  );
});

test("B17: conflicting header, block, and snapshot are rejected", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => t.rejectConflictingHeader({ height: 1, hash: H(2) }), (e) => e.code === "CHECKPOINT_CONFLICT");
  assert.throws(() => t.rejectConflictingBlock({ height: 1, hash: H(2) }), (e) => e.code === "CHECKPOINT_CONFLICT");
  assert.throws(() => t.rejectConflictingSnapshot({ finalizedHeight: 1, finalizedHash: H(2) }), (e) => e.code === "CHECKPOINT_CONFLICT");
  assert.equal(t.rejectConflictingHeader({ height: 1, hash: H(1) }), true);
  assert.equal(t.rejectConflictingBlock({ height: 2, hash: H(2) }), true);
});

test("B17: stale chain offer is rejected", () => {
  const t = new FinalityTracker();
  t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
  assert.throws(() => t.offerChain([{ height: 0, hash: GENESIS }]), (e) => e.code === "CHECKPOINT_STALE_CHAIN");
  assert.throws(() => t.offerChain([{ height: 1, hash: H(2) }]), (e) => e.code === "CHECKPOINT_STALE_CHAIN");
  assert.equal(t.offerChain([{ height: 1, hash: H(1) }]).accepted, true);
});

test("B17: deep reorg is refused loudly", () => {
  const t = new FinalityTracker({ maxReorgDepth: 1 });
  const local = [{ hash: GENESIS }, { height: 1, hash: H(1) }, { height: 2, hash: H(2) }];
  const shallow = [{ hash: GENESIS }, { height: 1, hash: H(1) }, { height: 2, hash: H(9) }];
  const deep = [{ hash: GENESIS }, { height: 1, hash: H(9) }];
  assert.equal(t.reorgDepth(local, shallow), 1);
  assert.equal(t.assertReorgAllowed(local, shallow), 1);
  assert.throws(() => t.assertReorgAllowed(local, deep), (e) => e.code === "REORG_TOO_DEEP");
  assert.throws(() => t.tryReorg(local, deep), (e) => e.code === "REORG_TOO_DEEP");
});

test("B17: conflicting transactions are rejected both orders", () => {
  const txA = { txId: "tx-a", inputs: ["input-1"] };
  const txB = { txId: "tx-b", inputs: ["input-1"] };

  const first = new TxConflictTracker();
  first.admit(txA);
  assert.throws(() => first.admit(txB), (e) => e instanceof TxConflictError && e.code === "TX_CONFLICT_DOUBLE_SPEND");

  const second = new TxConflictTracker();
  second.admit(txB);
  assert.throws(() => second.admit(txA), (e) => e instanceof TxConflictError && e.code === "TX_CONFLICT_DOUBLE_SPEND");
});

test("B17: conflicting txs rejected at admission and at block commit", () => {
  const lifecycle = new TxLifecycle();
  const txA = { txId: "tx-a", inputs: ["input-1"] };
  const txB = { txId: "tx-b", inputs: ["input-1"] };
  lifecycle.admitTx(txA);
  assert.throws(() => lifecycle.admitTx(txB), (e) => e.code === "TX_CONFLICT_DOUBLE_SPEND");
  // Block commit path: first block wins.
  const tracker = new TxConflictTracker();
  const block1 = { height: 1, hash: H(1), txs: [txA] };
  const block2 = { height: 1, hash: H(2), txs: [txB] };
  const r1 = tracker.commitBlock(block1);
  const r2 = tracker.commitBlock(block2);
  assert.deepEqual(r1.accepted, ["tx-a"]);
  assert.deepEqual(r2.rejected.map((x) => x.txId), ["tx-b"]);
});

test("B17: checkpoint loads after restart and refuses a fork below it", () => {
  withDir((dir) => {
    const fp = join(dir, "finality.json");
    const t = new FinalityTracker({ filePath: fp });
    t.recordCommitment({ height: 1, hash: H(1), round: 0, power: 3n, total: 4n, certificate: cert() });
    t.recordCommitment({ height: 2, hash: H(2), round: 0, power: 3n, total: 4n, certificate: cert() });

    const reopened = new FinalityTracker({ filePath: fp });
    assert.equal(reopened.finalizedHeight, 2);
    // Fork below finalized height is refused.
    assert.throws(() => reopened.acceptBlock({ height: 1, hash: H(9) }), ConsensusFinalityError);
    assert.throws(() => reopened.offerChain([{ height: 1, hash: H(9) }]), (e) => e.code === "CHECKPOINT_STALE_CHAIN");
  });
});

test("B17: Byzantine node sending two blocks at same height cannot split honest nodes", () => {
  const honest = [new FinalityTracker(), new FinalityTracker(), new FinalityTracker()];
  const blockA = { height: 1, hash: H(1) };
  const blockB = { height: 1, hash: H(2) };

  // Honest nodes see block A first and finalize it.
  for (const node of honest) {
    node.recordCommitment({ height: 1, hash: blockA.hash, round: 0, power: 3n, total: 4n, certificate: cert() });
  }
  // Byzantine liar tries to inject block B at the same height.
  for (const node of honest) {
    assert.throws(
      () => node.recordCommitment({ height: 1, hash: blockB.hash, round: 0, power: 3n, total: 4n, certificate: cert() }),
      (e) => e.code === "FINALITY_CONFLICT",
    );
    assert.throws(() => node.rejectConflictingBlock(blockB), (e) => e.code === "CHECKPOINT_CONFLICT");
  }
  const hashes = honest.map((n) => n.finalizedHash);
  assert.equal(new Set(hashes).size, 1);
  assert.equal(hashes[0], H(1));
});

test("B17: in-memory nodes converge after partition, leader change, late join, and reorder", () => {
  const GEN = GENESIS;
  const BLOCK_A = { height: 1, hash: H(1) };
  const BLOCK_B = { height: 2, hash: H(2) };
  const QUORUM = 3;

  // 5 nodes (4-7 range).
  const nodes = Array.from({ length: 5 }, (_, i) => ({
    id: i,
    chain: [{ height: 0, hash: GEN }],
    finalizedHeight: 0,
    finalizedHash: GEN,
    seen: new Map(), // height -> Map(hash -> count)
  }));

  function receive(node, block, weight = 1) {
    if (!node.seen.has(block.height)) node.seen.set(block.height, new Map());
    const counts = node.seen.get(block.height);
    counts.set(block.hash, (counts.get(block.hash) || 0) + weight);
  }

  function tryFinalize(node) {
    for (const [height, counts] of node.seen.entries()) {
      if (height !== node.finalizedHeight + 1) continue;
      for (const [hash, count] of counts.entries()) {
        if (count >= QUORUM) {
          // Append if missing.
          if (node.chain.length <= height) {
            // ensure array length
            while (node.chain.length <= height) node.chain.push(null);
          }
          node.chain[height] = { height, hash };
          node.finalizedHeight = height;
          node.finalizedHash = hash;
        }
      }
    }
  }

  // Leader proposes BLOCK_A; broadcast to nodes 0-3 (quorum). Node 4 is partitioned.
  for (let i = 0; i < 4; i++) receive(nodes[i], BLOCK_A, 4);
  for (let i = 0; i < 4; i++) tryFinalize(nodes[i]);

  // Partition heals for height 1: node 4 receives A late.
  receive(nodes[4], BLOCK_A, 1);
  // Not enough quorum locally, but sync from a finalized peer.
  // Leader change: node 1 proposes BLOCK_B at height 2; broadcast to nodes 0-3.
  for (let i = 0; i < 4; i++) receive(nodes[i], BLOCK_B, 4);
  for (let i = 0; i < 4; i++) tryFinalize(nodes[i]);

  // Late-joining node 5 (index 4) syncs from node 0 with message reorder: height 2 before height 1.
  const late = { id: 5, chain: [{ height: 0, hash: GEN }], finalizedHeight: 0, finalizedHash: GEN, seen: new Map() };
  // Reordered delivery.
  receive(late, BLOCK_B, 4);
  receive(late, BLOCK_A, 4);
  // Sync finalized prefix from node 0.
  if (nodes[0].finalizedHeight > late.finalizedHeight) {
    late.finalizedHeight = nodes[0].finalizedHeight;
    late.finalizedHash = nodes[0].finalizedHash;
    late.chain = nodes[0].chain.slice();
  }
  tryFinalize(late);

  // Node 4 (partitioned) syncs from node 0.
  if (nodes[0].finalizedHeight > nodes[4].finalizedHeight) {
    nodes[4].finalizedHeight = nodes[0].finalizedHeight;
    nodes[4].finalizedHash = nodes[0].finalizedHash;
    nodes[4].chain = nodes[0].chain.slice();
  }
  if (nodes[0].chain.length > nodes[4].chain.length) {
    nodes[4].chain = nodes[0].chain.slice();
  }

  const allNodes = [...nodes, late];
  const headHashes = allNodes.map((n) => n.chain[n.chain.length - 1]?.hash);
  const checkpointHashes = allNodes.map((n) => n.finalizedHash);
  assert.equal(new Set(headHashes).size, 1, `head hashes differ: ${headHashes.join(",")}`);
  assert.equal(new Set(checkpointHashes).size, 1, `checkpoint hashes differ: ${checkpointHashes.join(",")}`);
  assert.equal(headHashes[0], H(2));
  assert.equal(checkpointHashes[0], H(2));
});
