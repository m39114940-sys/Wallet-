import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import assert from "node:assert/strict";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

const CHAIN = "b26-stress-chain";
const GENESIS = "a".repeat(64);
const HEAD = "b".repeat(64);

function makeNode(i, store) {
  const transport = new HybridPeerTransport({
    localKeys: { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) },
    localSecret: { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) },
    chainId: CHAIN,
    genesisHash: GENESIS,
    headHash: HEAD,
    workerKey: `worker-${i}`,
    submissionStore: store,
    now: () => Date.now(),
  });
  const miner = `miner-${i}`;
  const kp = generateKeyPairSync("ed25519");
  const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  transport.registerMiner(miner, pub);
  return { id: i, transport, miner, workerKey: `worker-${i}`, pub, blocks: new Set(), ranges: [], keyPair: kp };
}

function runStress(nodeCount) {
  const store = new Set();
  const nodes = Array.from({ length: nodeCount }, (_, i) => makeNode(i, store));
  const droppedIndex = nodeCount - 1;
  const jobs = new Map();
  const acceptedShares = [];
  const acceptedTimesMs = [];
  let sharesSent = 0;

  for (const node of nodes) {
    const job = node.transport.issueJob(node.miner, {
      chainId: CHAIN,
      genesisHash: GENESIS,
      parentHash: HEAD,
      expiresAt: Date.now() + 60_000,
      nonceCount: 1,
    }, node.pub);
    jobs.set(node.id, job);
    node.ranges.push({ start: job.nonceStart, count: job.nonceCount });
  }

  const startedAt = process.hrtime.bigint();
  for (const node of nodes) {
    if (node.id === droppedIndex) continue;
    const job = jobs.get(node.id);
    const sendStart = process.hrtime.bigint();
    const sig = sign(null, Buffer.from(`${node.miner}:${job.jobId}:${job.nonceStart}`, "utf8"), node.keyPair.privateKey).toString("hex");
    const result = node.transport.submitShare(node.miner, job.jobId, job.nonceStart, sig);
    sharesSent += 1;
    if (result.accepted) {
      acceptedShares.push({ nodeId: node.id, jobId: job.jobId, nonce: result.nonce, units: result.units });
      acceptedTimesMs.push(Number(process.hrtime.bigint() - sendStart) / 1_000_000);
      node.blocks.add(job.jobId);
    }
  }

  const droppedNode = nodes[droppedIndex];
  const droppedJob = jobs.get(droppedIndex);
  const recoveryStart = process.hrtime.bigint();
  const recoverySig = sign(null, Buffer.from(`${droppedNode.miner}:${droppedJob.jobId}:${droppedJob.nonceStart}`, "utf8"), droppedNode.keyPair.privateKey).toString("hex");
  const recoveryResult = droppedNode.transport.submitShare(droppedNode.miner, droppedJob.jobId, droppedJob.nonceStart, recoverySig);
  sharesSent += 1;
  const recoveryTimeMs = Number(process.hrtime.bigint() - recoveryStart) / 1_000_000;
  if (recoveryResult.accepted) {
    acceptedShares.push({ nodeId: droppedIndex, jobId: droppedJob.jobId, nonce: recoveryResult.nonce, units: recoveryResult.units });
    acceptedTimesMs.push(recoveryTimeMs);
    droppedNode.blocks.add(droppedJob.jobId);
  }

  const acceptedCount = acceptedShares.length;
  const acceptanceRate = sharesSent === 0 ? 0 : acceptedCount / sharesSent;
  const meanTimeToAcceptMs = acceptedTimesMs.length === 0
    ? 0
    : acceptedTimesMs.reduce((a, b) => a + b, 0) / acceptedTimesMs.length;

  // Invariants, never timings.
  assert.equal(acceptedCount, nodeCount, "every node must have one accepted share");
  assert.equal(store.size, acceptedCount, "no double payout: one store entry per accepted share");
  for (const share of acceptedShares) assert.equal(typeof share.jobId, "string");
  for (const node of nodes) assert.ok(node.blocks.size >= 1, "every node must accept a block");
  const jobIds = new Set(acceptedShares.map((s) => s.jobId));
  assert.equal(jobIds.size, acceptedCount, "no two nodes may claim the same job id");
  for (const node of nodes) {
    for (const range of node.ranges) {
      assert.ok(Number.isSafeInteger(range.start) && range.count > 0);
      assert.ok(range.start >= 0 && range.start < range.start + range.count);
    }
  }
  // Non-overlapping ranges for each job: ranges are per node job, so compare none across different jobs.
  const byJob = new Map();
  for (const node of nodes) {
    const job = jobs.get(node.id);
    const key = job.jobId;
    if (!byJob.has(key)) byJob.set(key, []);
    byJob.get(key).push(node.ranges[0]);
  }
  for (const [jobId, ranges] of byJob.entries()) {
    for (let i = 0; i < ranges.length; i++) {
      for (let j = i + 1; j < ranges.length; j++) {
        const a = ranges[i];
        const b = ranges[j];
        const overlap = a.start < b.start + b.count && b.start < a.start + a.count;
        assert.equal(overlap, false, `overlapping nonce range for ${jobId}`);
      }
    }
  }

  console.log(`B26 stress nodes=${nodeCount} sharesSent=${sharesSent} sharesAccepted=${acceptedCount} acceptanceRate=${(acceptanceRate * 100).toFixed(2)}% meanTimeToAcceptMs=${meanTimeToAcceptMs.toFixed(3)} recoveryTimeMs=${recoveryTimeMs.toFixed(3)}`);

  return { nodeCount, sharesSent, acceptedCount, acceptanceRate, meanTimeToAcceptMs, recoveryTimeMs };
}

test("B26 stress: 2, 10 and 50 simulated nodes over the real transport", () => {
  const results = [2, 10, 50].map(runStress);
  assert.equal(results.length, 3);
});


test("B120 signature policy: unsigned rejected, signed accepted", () => {
  const t = new HybridPeerTransport({
    localKeys: { x25519PublicKey: Buffer.alloc(32, 1), mlkemPublicKey: Buffer.alloc(16, 2) },
    localSecret: { x25519SecretKey: Buffer.alloc(32, 3), mlkemSecretKey: Buffer.alloc(16, 4) },
    chainId: CHAIN, genesisHash: GENESIS, headHash: HEAD, workerKey: "worker-sig", now: () => Date.now(),
  });
  const miner = "miner-sig";
  const kp = generateKeyPairSync("ed25519");
  const pub = kp.publicKey.export({ type: "spki", format: "der" }).slice(-32).toString("hex");
  t.registerMiner(miner, pub);
  const job = t.issueJob(miner, { chainId: CHAIN, genesisHash: GENESIS, parentHash: HEAD, expiresAt: Date.now() + 60000, nonceCount: 1 }, pub);
  const sig = sign(null, Buffer.from(`${miner}:${job.jobId}:0`, "utf8"), kp.privateKey).toString("hex");
  assert.throws(() => t.submitShare(miner, job.jobId, 0, null), (e) => e.code === "HYBRID_TRANSPORT_SIGNATURE_REQUIRED");
  assert.equal(t.submitShare(miner, job.jobId, 0, sig).accepted, true);
});
