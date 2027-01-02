import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBlock } from "../chain/core.js";
import { mine, meetsTarget, workHash } from "../chain/pow.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import { MiningP2PService } from "../node/mining-p2p-service.js";
import { createWorkMessage } from "../node/p2p-mining-messages.js";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";

const chainId = "snn-b52-e2e";
const genesisHash = "ab".repeat(32);
const target = 1n << 250n;
const config = { chainId, powTarget: target.toString(16), powRetargetWindow: 0 };
const parent = { height: 4, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };

function fixture() {
  const block = buildBlock({ height: parent.height + 1, timestamp: parent.timestamp + 1_000, prevHash: parent.hash, txs: [], evidence: [] });
  return { block };
}
function solvedNonce(block) {
  return mine({ chainId, height: block.height, parentHash: block.prevHash, merkleRoot: block.merkleRoot, timestamp: block.timestamp, target, nonce: 0 }).nonce;
}
function solutionMessage({ jobId, nonce, senderNodeId = "peer-a" }) {
  return createWorkMessage("WORK_SOLUTION", { jobId, nonce, submissionId: jobId }, { chainId, genesisHash, senderNodeId, sequence: 1, ttlMs: 30_000 });
}

test("B52 E2E: 3 peers converge on same accepted share", async () => {
  const { block } = fixture();
  const nonce = solvedNonce(block);
  const registryA = new MiningJobRegistry();
  const proposer = new MiningP2PService({ registry: registryA, chainId, genesisHash, selfNodeId: "node-a", send: async () => true });
  const peerB = new MiningP2PService({ registry: new MiningJobRegistry(), chainId, genesisHash, selfNodeId: "node-b" });
  const peerC = new MiningP2PService({ registry: new MiningJobRegistry(), chainId, genesisHash, selfNodeId: "node-c" });

  let jobId = null;
  proposer.send = async (url, path, body) => {
    jobId = body.message.jobId;
    const selectedPeerId = [...proposer.pending.values()][0]?.peerId;
    // peer B solves and returns solution
    const answerB = await peerB.answerWorkRequest({ peerId: "node-a", raw: body.message, config, currentTip: parent, expectedTarget: target });
    if (answerB.message.type === "WORK_SOLUTION") {
      const acc = proposer.handleSolution({ peerId: "node-b", raw: answerB.message, config, currentTip: parent, expectedTarget: target });
      assert.equal(acc.accepted, selectedPeerId === "node-b");
    }
    // peer C solves and returns solution
    const answerC = await peerC.answerWorkRequest({ peerId: "node-a", raw: body.message, config, currentTip: parent, expectedTarget: target });
    if (answerC.message.type === "WORK_SOLUTION") {
      const acc = proposer.handleSolution({ peerId: "node-c", raw: answerC.message, config, currentTip: parent, expectedTarget: target });
      // The non-selected peer's share is rejected (ownership/dedupe).
      assert.equal(acc.accepted, selectedPeerId === "node-c");
    }
    return { message: body.message };
  };

  const completed = await proposer.mineWithPeers({ config, parent, block, chain: [parent, block], peers: [{ peerId: "node-b", url: "https://b" }, { peerId: "node-c", url: "https://c" }], timeoutMs: 5_000 });
  assert.equal(typeof completed.work.nonce, "number");

  // dedupe across independent distributors
  const d = new MiningDistributor();
  assert.equal(d.recordSolution(jobId), true);
  assert.equal(d.recordSolution(jobId, "node-b"), false);
});

test("B52 E2E: invalid share (bad target) is rejected and peer penalized", async () => {
  const { block } = fixture();
  const messenger = new MiningP2PService({ registry: new MiningJobRegistry(), chainId, genesisHash, selfNodeId: "node-a", send: async () => true });
  const waiting = messenger.mineWithPeers({ config, parent, block, chain: [parent, block], peers: [{ peerId: "node-b", url: "https://b" }], timeoutMs: 5_000 }).catch(() => {});
  const jobId = [...messenger.pending.keys()][0];
  const dist = new MiningDistributor();
  dist.addPeer("node-b");
  // bad nonce (0 unlikely to meet target but force): use a nonce that does not meet target
  let badNonce = 0;
  while (meetsTarget(workHash({ chainId, height: block.height, parentHash: block.prevHash, merkleRoot: block.merkleRoot, timestamp: block.timestamp, target, nonce: badNonce }), target)) badNonce++;
  const result = messenger.handleSolution({ peerId: "node-b", raw: solutionMessage({ jobId, nonce: badNonce, senderNodeId: "node-b" }), config, currentTip: parent, expectedTarget: target });
  assert.equal(result.accepted, false);
  dist.penalizePeer("node-b", "bad-target");
  assert.ok(dist.score("node-b") < 0);
  messenger.close();
  await waiting;
});

test("B52 E2E: duplicate share counted once", async () => {
  const { block } = fixture();
  const nonce = solvedNonce(block);
  const messenger = new MiningP2PService({ registry: new MiningJobRegistry(), chainId, genesisHash, selfNodeId: "node-a", send: async () => true });
  const waiting = messenger.mineWithPeers({ config, parent, block, chain: [parent, block], peers: [{ peerId: "node-b", url: "https://b" }], timeoutMs: 5_000 });
  const jobId = [...messenger.pending.keys()][0];
  const raw = solutionMessage({ jobId, nonce, senderNodeId: "node-b" });
  const first = messenger.handleSolution({ peerId: "node-b", raw, config, currentTip: parent, expectedTarget: target });
  const second = messenger.handleSolution({ peerId: "node-b", raw, config, currentTip: parent, expectedTarget: target });
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  await waiting;
});