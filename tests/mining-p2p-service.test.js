// The P2P mining service is the layer between a trusted peer transport and the bounded
// broker/registry. These checks prove that: work is announced with a versioned message,
// a solution is accepted only from the peer that owns the job, the nonce is bound to the
// exact local candidate, and every rejection path is explicit and fail-closed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBlock } from "../chain/core.js";
import { createHttpServer } from "../node/chain-node.js";
import { mine, meetsTarget, workHash } from "../chain/pow.js";
import { MiningJobRegistry } from "../node/mining-job-contract.js";
import { MiningP2PService, MINING_NONCE_RANGE } from "../node/mining-p2p-service.js";
import { createWorkMessage } from "../node/p2p-mining-messages.js";

const chainId = "snn-mining-p2p-service-test";
const genesisHash = "ab".repeat(32);
const target = 1n << 250n;
const config = { chainId, powTarget: target.toString(16), powRetargetWindow: 0 };
const parent = { height: 4, hash: "11".repeat(32), timestamp: 1_700_000_000_000 };

function fixture() {
  const block = buildBlock({
    height: parent.height + 1,
    timestamp: parent.timestamp + 1_000,
    prevHash: parent.hash,
    txs: [],
    evidence: [],
  });
  return { block };
}

function solvedNonce(block) {
  return mine({
    chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
    nonce: 0,
  }).nonce;
}

function solutionMessage({ jobId, nonce, senderNodeId = "peer-a", now = Date.now() }) {
  return createWorkMessage("WORK_SOLUTION", {
    jobId,
    nonce,
    submissionId: jobId,
  }, { chainId, genesisHash, senderNodeId, sequence: 1, ttlMs: 30_000, now });
}

function service({ send = null, registry = new MiningJobRegistry(), now = Date.now } = {}) {
  return new MiningP2PService({
    registry,
    chainId,
    genesisHash,
    selfNodeId: "proposer-node",
    send,
    now,
  });
}

test("a trusted peer solution is accepted and bound to the local candidate", async () => {
  const { block } = fixture();
  const nonce = solvedNonce(block);
  const messenger = service();
  let announced = null;
  let jobId = null;
  messenger.send = async (url, path, body) => {
    assert.equal(url, "https://peer-a.test");
    assert.equal(path, "/mining/work");
    announced = body.message;
    jobId = announced.jobId;
    // The peer solves the announced job and returns its solution to the proposer.
    setTimeout(() => {
      const result = messenger.handleSolution({
        peerId: "peer-a",
        raw: solutionMessage({ jobId, nonce }),
        config,
        currentTip: parent,
        expectedTarget: target,
      });
      assert.equal(result.accepted, true);
    }, 5);
    return true;
  };
  const completed = await messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  assert.equal(announced.type, "WORK_ANNOUNCE");
  assert.equal(announced.parentHash, parent.hash);
  assert.equal(announced.merkleRoot, block.merkleRoot);
  assert.deepEqual(completed.work, { nonce, target: target.toString(16) });
  assert.equal(completed.prevHash, block.prevHash);
  assert.equal(messenger.status().pending, 0);
});

test("a solution for a stale tip is rejected and fails the waiting assembly", async () => {
  const { block } = fixture();
  const messenger = service({ send: async () => true });
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  const result = messenger.handleSolution({
    peerId: "peer-a",
    raw: solutionMessage({ jobId, nonce: solvedNonce(block) }),
    config,
    currentTip: { ...parent, hash: "22".repeat(32) },
    expectedTarget: target,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.response.type, "WORK_REJECT");
  assert.equal(result.response.reason, "MINING_JOB_STALE");
  await assert.rejects(waiting, (error) => error.code === "MINING_JOB_STALE");
});

test("a job belongs to the peer it was announced to", async () => {
  const { block } = fixture();
  const messenger = service({ send: async () => true });
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  const result = messenger.handleSolution({
    peerId: "peer-b",
    raw: solutionMessage({ jobId, nonce: solvedNonce(block), senderNodeId: "peer-b" }),
    config,
    currentTip: parent,
    expectedTarget: target,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.response.reason, "MINING_BROKER_JOB_UNKNOWN");
  messenger.close();
  await assert.rejects(waiting, (error) => error.code === "MINING_P2P_CLOSED");
});

test("an expired solution message is rejected before any work is checked", async () => {
  let clock = 1_700_000_000_000;
  const { block } = fixture();
  const messenger = service({ send: async () => true, now: () => clock });
  messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  }).catch(() => {});
  const jobId = [...messenger.pending.keys()][0];
  const expired = solutionMessage({ jobId, nonce: solvedNonce(block), now: clock - 60_000 });
  clock += 1;
  const result = messenger.handleSolution({
    peerId: "peer-a",
    raw: expired,
    config,
    currentTip: parent,
    expectedTarget: target,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.response.reason, "MINING_MSG_EXPIRED");
  messenger.close();
});

test("a nonce that does not meet the target is rejected", async () => {
  const { block } = fixture();
  const header = {
    chainId,
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target,
  };
  let badNonce = 0;
  while (meetsTarget(workHash({ ...header, nonce: badNonce }), target)) badNonce += 1;
  const messenger = service({ send: async () => true });
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  const result = messenger.handleSolution({
    peerId: "peer-a",
    raw: solutionMessage({ jobId, nonce: badNonce }),
    config,
    currentTip: parent,
    expectedTarget: target,
  });
  assert.equal(result.accepted, false);
  assert.equal(result.response.type, "WORK_REJECT");
  assert.equal(typeof result.response.reason, "string");
  messenger.close();
  await assert.rejects(waiting, (error) => error.code === "MINING_P2P_CLOSED");
});

test("the same job cannot be accepted twice", async () => {
  const { block } = fixture();
  const nonce = solvedNonce(block);
  const messenger = service({ send: async () => true });
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  const raw = solutionMessage({ jobId, nonce });
  const first = messenger.handleSolution({ peerId: "peer-a", raw, config, currentTip: parent, expectedTarget: target });
  const second = messenger.handleSolution({ peerId: "peer-a", raw, config, currentTip: parent, expectedTarget: target });
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  assert.equal(second.response.type, "WORK_REJECT");
  await waiting;
});

test("missing peers and missing transport fail closed", async () => {
  const { block } = fixture();
  await assert.rejects(
    service({ send: async () => true }).mineWithPeers({ config, parent, block, chain: [parent, block], peers: [] }),
    (error) => error.code === "MINING_P2P_NO_PEERS",
  );
  await assert.rejects(
    service().mineWithPeers({ config, parent, block, chain: [parent, block], peers: [{ peerId: "peer-a", url: "https://peer-a.test" }] }),
    (error) => error.code === "MINING_P2P_NO_TRANSPORT",
  );
});

test("a trusted peer solves the announced work inline and the block carries valid work", async () => {
  const { block } = fixture();
  const proposer = service();
  const miner = new MiningP2PService({
    registry: new MiningJobRegistry(),
    chainId,
    genesisHash,
    selfNodeId: "peer-a",
  });
  proposer.send = async (url, path, body) => {
    assert.equal(path, "/mining/work");
    // The peer re-derives the target locally and solves the announced header.
    const answer = await miner.answerWorkRequest({
      peerId: "proposer-node",
      raw: body.message,
      config,
      currentTip: parent,
      expectedTarget: target,
    });
    assert.equal(answer.message.type, "WORK_SOLUTION");
    const accepted = proposer.handleSolution({
      peerId: "peer-a",
      raw: answer.message,
      config,
      currentTip: parent,
      expectedTarget: target,
    });
    assert.equal(accepted.accepted, true);
    return { message: answer.message };
  };
  const completed = await proposer.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  assert.equal(typeof completed.work.nonce, "number");
  assert.equal(completed.work.target, target.toString(16));
});

test("a peer refuses stale work and work with a tampered target", async () => {
  const { block } = fixture();
  const miner = new MiningJobRegistry();
  const peer = new MiningP2PService({ registry: miner, chainId, genesisHash, selfNodeId: "peer-a" });
  const announce = createWorkMessage("WORK_ANNOUNCE", {
    jobId: "b".repeat(64),
    height: block.height,
    parentHash: block.prevHash,
    merkleRoot: block.merkleRoot,
    timestamp: block.timestamp,
    target: target.toString(16),
    issuedAtJob: Date.now(),
    expiresAtJob: Date.now() + 30_000,
  }, { chainId, genesisHash, senderNodeId: "proposer-node", ttlMs: 30_000 });
  const stale = await peer.answerWorkRequest({
    peerId: "proposer-node",
    raw: announce,
    config,
    currentTip: { ...parent, hash: "22".repeat(32) },
    expectedTarget: target,
  });
  assert.equal(stale.message.type, "WORK_REJECT");
  assert.equal(stale.message.reason, "MINING_JOB_STALE");
  const easyTarget = 1n << 254n;
  const tampered = await peer.answerWorkRequest({
    peerId: "proposer-node",
    raw: announce,
    config,
    currentTip: parent,
    expectedTarget: easyTarget,
  });
  assert.equal(tampered.message.type, "WORK_REJECT");
  assert.equal(tampered.message.reason, "MINING_JOB_TARGET_MISMATCH");
});

test("a flood of invalid submissions from one peer hits the broker quota", async () => {
  const { block } = fixture();
  const messenger = service({ send: async () => true });
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  const badNonce = solvedNonce(block) + 1;
  let last = null;
  for (let i = 0; i < 40; i += 1) {
    last = messenger.handleSolution({
      peerId: "peer-a",
      raw: solutionMessage({ jobId, nonce: badNonce, now: Date.now() }),
      config,
      currentTip: parent,
      expectedTarget: target,
    });
  }
  assert.equal(last.accepted, false);
  assert.equal(last.response.type, "WORK_REJECT");
  assert.equal(last.response.reason, "MINING_BROKER_RATE_LIMITED");
  messenger.close();
  await waiting.catch(() => {});
});

test("a work request from the owning peer gets a bounded, non-overlapping nonce range", async () => {
  const { block } = fixture();
  const messenger = service({ send: async () => true });
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  const request = () => createWorkMessage("WORK_REQUEST", { jobId, preferredHeight: block.height }, {
    chainId, genesisHash, senderNodeId: "peer-a", sequence: 1, ttlMs: 30_000,
  });
  const first = messenger.handleWorkRequest({ peerId: "peer-a", raw: request(), config });
  const second = messenger.handleWorkRequest({ peerId: "peer-a", raw: request(), config });
  assert.equal(first.accepted, true);
  assert.equal(first.response.type, "WORK_RESPONSE");
  assert.equal(first.response.nonceStart, 0);
  assert.equal(first.response.nonceCount, MINING_NONCE_RANGE.rangeSize);
  assert.equal(second.response.nonceStart, MINING_NONCE_RANGE.rangeSize);
  assert.notEqual(first.response.leaseId, second.response.leaseId);
  const foreign = messenger.handleWorkRequest({ peerId: "peer-b", raw: request(), config });
  assert.equal(foreign.accepted, false);
  assert.equal(foreign.response.reason, "MINING_BROKER_JOB_UNKNOWN");
  for (let i = 0; i < MINING_NONCE_RANGE.maxLeasesPerJob; i += 1) messenger.handleWorkRequest({ peerId: "peer-a", raw: request(), config });
  const over = messenger.handleWorkRequest({ peerId: "peer-a", raw: request(), config });
  assert.equal(over.accepted, false);
  assert.equal(over.response.reason, "MINING_BROKER_BACKPRESSURE");
  messenger.close();
  await waiting.catch(() => {});
});

test("status counts announced jobs and accepted or rejected solutions", async () => {
  const { block } = fixture();
  const nonce = solvedNonce(block);
  const messenger = service({ send: async () => true });
  const before = messenger.status();
  assert.equal(before.announced, 0);
  const waiting = messenger.mineWithPeers({
    config,
    parent,
    block,
    chain: [parent, block],
    peers: [{ peerId: "peer-a", url: "https://peer-a.test" }],
    timeoutMs: 5_000,
  });
  const jobId = [...messenger.pending.keys()][0];
  messenger.handleSolution({
    peerId: "peer-a",
    raw: solutionMessage({ jobId, nonce }),
    config,
    currentTip: parent,
    expectedTarget: target,
  });
  await waiting;
  const after = messenger.status();
  assert.equal(after.announced, 1);
  assert.equal(after.accepted, 1);
  const rejected = messenger.handleSolution({
    peerId: "peer-b",
    raw: solutionMessage({ jobId, nonce, senderNodeId: "peer-b" }),
    config,
    currentTip: parent,
    expectedTarget: target,
  });
  assert.equal(rejected.accepted, false);
  assert.equal(messenger.status().rejected, 1);
});

test("status exposes limits without keys, signatures or job identifiers", () => {
  const messenger = service();
  const status = messenger.status({ height: 5, tipHash: parent.hash });
  const text = JSON.stringify(status);
  assert.equal(status.height, 5);
  assert.equal(status.pending, 0);
  assert.equal(status.limits.maxPeers > 0, true);
  for (const forbidden of ["key", "signature", "private", "jobId", "secret"]) {
    assert.equal(text.includes(forbidden), false);
  }
});

test("the mining routes are absent unless peer mining is enabled", async () => {
  const node = { guard: null, miningP2PService: null, tip: { height: 5, hash: parent.hash } };
  const server = createHttpServer(node);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const off = await fetch(`http://127.0.0.1:${port}/mining/status`);
    assert.equal(off.status, 404);
    node.miningP2PService = service();
    const on = await fetch(`http://127.0.0.1:${port}/mining/status`);
    assert.equal(on.status, 200);
    const body = await on.json();
    assert.equal(body.pending, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
