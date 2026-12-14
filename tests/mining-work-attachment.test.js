import { test } from "node:test";
import assert from "node:assert/strict";
import { mine } from "../chain/pow.js";
import { buildBlock } from "../chain/core.js";
import { attachAcceptedMiningWork } from "../node/mining-work-attachment.js";

const chainId = "snn-external-miner-attachment-test";
const target = 1n << 250n;
const parent = { height: 2, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };

function fixture() {
  const block = buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
  const solved = mine({
    chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
    nonce: 0,
  });
  const accepted = Object.freeze({
    chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    work: Object.freeze({ nonce: solved.nonce, target: target.toString(16) }),
  });
  return { block, accepted };
}

test("accepted external nonce is attached to the unchanged local candidate", () => {
  const { block, accepted } = fixture();
  const completed = attachAcceptedMiningWork(block, accepted, target, chainId);
  assert.equal(completed.prevHash, block.prevHash);
  assert.equal(completed.merkleRoot, block.merkleRoot);
  assert.deepEqual(completed.work, accepted.work);
  assert.equal(typeof completed.hash, "string");
  assert.notEqual(completed.hash, block.hash);
  assert.equal(block.work, undefined);
});

test("external result cannot replace candidate contents or chain identity", () => {
  const { block, accepted } = fixture();
  for (const override of [
    { chainId: "other-chain" },
    { height: block.height + 1 },
    { parentHash: "22".repeat(32) },
    { merkleRoot: "33".repeat(32) },
    { timestamp: block.timestamp + 1 },
  ]) {
    assert.throws(
      () => attachAcceptedMiningWork(block, { ...accepted, ...override }, target, chainId),
      { code: "MINING_CANDIDATE_MISMATCH" },
    );
  }
});

test("invalid nonce, forged target, and invalid proof are rejected", () => {
  const { block, accepted } = fixture();
  assert.throws(
    () => attachAcceptedMiningWork(block, { ...accepted, work: { ...accepted.work, nonce: -1 } }, target, chainId),
    { code: "MINING_WORK_INVALID" },
  );
  assert.throws(
    () => attachAcceptedMiningWork(block, { ...accepted, work: { ...accepted.work, target: (target * 2n).toString(16) } }, target, chainId),
    { code: "MINING_WORK_INVALID" },
  );
  let invalidNonce = 0;
  const header = {
    chainId, height: block.height, parentHash: block.prevHash,
    merkleRoot: block.merkleRoot, timestamp: block.timestamp, target,
    nonce: invalidNonce,
  };
  while (BigInt("0x" + (awaitHash(header))) <= target) {
    invalidNonce += 1;
    header.nonce = invalidNonce;
  }
  assert.throws(
    () => attachAcceptedMiningWork(block, {
      ...accepted, work: { nonce: invalidNonce, target: target.toString(16) },
    }, target, chainId),
    { code: "POW_INVALID" },
  );
});

function awaitHash(header) {
  // Deterministic local proof helper used only to find a nonce that fails the target.
  return workHash(header).toString(16).padStart(64, "0");
}
import { workHash } from "../chain/pow.js";

test("wrong locally derived target is rejected before attaching work", () => {
  const { block, accepted } = fixture();
  assert.throws(
    () => attachAcceptedMiningWork(block, accepted, target * 2n, chainId),
    { code: "MINING_WORK_INVALID" },
  );
});
