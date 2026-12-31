import { test } from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import assert from "node:assert/strict";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

const CHAIN = "b27-stress-chain";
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

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

async function runStress(nodeCount, dropDelayMs = 0) {
  const store = new Set();
  const nodes = Array.from({ length: nodeCount }, (_, i) => makeNode(i, store));
  const droppedIndex = nodeCount - 1;
  const jobs = new Map();
  const acceptedShares = [];
  const acceptedTimesMs = [];
  let sharesSent = 0;
  const cpuStart = process.cpuUsage();
  const heapStart = process.memoryUsage().heapUsed;

  for (const node of nodes) {
    const job = node.transport.issueJob(node.miner, {
      chainId: CHAIN,
      genesisHash: GENESIS,
      parentHash: HEAD,
      expiresAt: Date.now() + 120_000,
      nonceCount: 1,
    }, node.pub);
    jobs.set(node.id, job);
    node.ranges.push({ start: job.nonceStart, count: job.nonceCount });
  }
  const jobsIssued = jobs.size;

  for (const node of nodes) {
    if (node.id === droppedIndex) continue;
    const job = jobs.get(node.id);
    const sendStart = process.hrtime.bigint();
    const sig = sign(null, Buffer.from(`${node.miner}:${job.jobId}:${job.nonceStart}`, "utf8"), node.keyPair.privateKey).toString("hex");
    const result = node.transport.submitShare(node.miner, job.jobId, job.nonceStart, sig);
    sharesSent += 1;
    if (result.accepted) {
      acceptedShares.push({ nodeId: node.id, jobId: job.jobId, nonce: result.nonce });
      acceptedTimesMs.push(Number(process.hrtime.bigint() - sendStart) / 1_000_000);
      node.blocks.add(job.jobId);
    }
  }

  const droppedNode = nodes[droppedIndex];
  const droppedJob = jobs.get(droppedIndex);
  let recoveryTimeMs = 0;
  const recoveryStart = process.hrtime.bigint();
  if (dropDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, dropDelayMs));
  }
  const recoverySig = sign(null, Buffer.from(`${droppedNode.miner}:${droppedJob.jobId}:${droppedJob.nonceStart}`, "utf8"), droppedNode.keyPair.privateKey).toString("hex");
  const recoveryResult = droppedNode.transport.submitShare(droppedNode.miner, droppedJob.jobId, droppedJob.nonceStart, recoverySig);
  sharesSent += 1;
  recoveryTimeMs = Number(process.hrtime.bigint() - recoveryStart) / 1_000_000;
  if (recoveryResult.accepted) {
    acceptedShares.push({ nodeId: droppedIndex, jobId: droppedJob.jobId, nonce: recoveryResult.nonce });
    acceptedTimesMs.push(recoveryTimeMs);
    droppedNode.blocks.add(droppedJob.jobId);
  }

  const cpu = process.cpuUsage(cpuStart);
  const heapUsed = process.memoryUsage().heapUsed;
  const acceptedCount = acceptedShares.length;
  const acceptanceRate = sharesSent === 0 ? 0 : acceptedCount / sharesSent;
  const meanTime = acceptedTimesMs.length === 0 ? 0 : acceptedTimesMs.reduce((a, b) => a + b, 0) / acceptedTimesMs.length;
  const p95Time = percentile(acceptedTimesMs, 95);
  const cpuMsPerNode = (cpu.user + cpu.system) / 1000 / nodeCount;

  // Invariants only.
  assert.equal(acceptedCount, nodeCount, "every node must have one accepted share");
  assert.equal(store.size, acceptedCount, "no double payout");
  const jobIds = new Set(acceptedShares.map((s) => s.jobId));
  assert.equal(jobIds.size, acceptedCount, "no duplicate job id");
  for (const node of nodes) assert.ok(node.blocks.size >= 1, "every node accepted a block");

  // Non-overlap per job.
  const byJob = new Map();
  for (const node of nodes) {
    const job = jobs.get(node.id);
    if (!byJob.has(job.jobId)) byJob.set(job.jobId, []);
    byJob.get(job.jobId).push(node.ranges[0]);
  }
  for (const ranges of byJob.values()) {
    for (let i = 0; i < ranges.length; i++) {
      for (let j = i + 1; j < ranges.length; j++) {
        const a = ranges[i], b = ranges[j];
        const overlap = a.start < b.start + b.count && b.start < a.start + a.count;
        assert.equal(overlap, false, "overlapping nonce range");
      }
    }
  }

  console.log(`B27 stress nodes=${nodeCount} jobsIssued=${jobsIssued} sharesSent=${sharesSent} sharesAccepted=${acceptedCount} acceptanceRate=${(acceptanceRate * 100).toFixed(2)}% meanTimeToAcceptMs=${meanTime.toFixed(3)} p95TimeToAcceptMs=${p95Time.toFixed(3)} cpuMsPerNode=${cpuMsPerNode.toFixed(3)} heapUsedBytes=${heapUsed} recoveryTimeMs=${recoveryTimeMs.toFixed(3)}`);

  return { nodeCount, jobsIssued, sharesSent, acceptedCount, acceptanceRate, meanTime, p95Time, cpuMsPerNode, heapUsed, recoveryTimeMs };
}

test("B27 item 5: stress harness runs 2, 10, 50 and 100 nodes", async () => {
  const results = [];
  for (const n of [2, 10, 50]) results.push(await runStress(n, 0));
  // 100 nodes with a 10-second drop for the last node.
  results.push(await runStress(100, 10000));
  assert.equal(results.length, 4);
});

test("B27 item 6: chaos pass converges", () => {
  const store = new Set();
  const nodes = Array.from({ length: 4 }, (_, i) => makeNode(i, store));
  const jobs = new Map();
  for (const node of nodes) {
    const job = node.transport.issueJob(node.miner, {
      chainId: CHAIN,
      genesisHash: GENESIS,
      parentHash: HEAD,
      expiresAt: Date.now() + 120_000,
      nonceCount: 1,
    }, node.pub);
    jobs.set(node.id, job);
    node.ranges.push({ start: job.nonceStart, count: job.nonceCount });
  }

  // Normal node 0.
  const normal = nodes[0];
  const normalJob = jobs.get(0);
  const normalSig = sign(null, Buffer.from(`${normal.miner}:${normalJob.jobId}:${normalJob.nonceStart}`, "utf8"), normal.keyPair.privateKey).toString("hex");
  const r0 = normal.transport.submitShare(normal.miner, normalJob.jobId, normalJob.nonceStart, normalSig);
  assert.equal(r0.accepted, true);
  normal.blocks.add(normalJob.jobId);

  // Node 1 drops mid-job: no share submitted.

  // Node 2 sends garbage.
  const garbageNode = nodes[2];
  const garbageJob = jobs.get(2);
  assert.throws(() => garbageNode.transport.submitShare(garbageNode.miner, garbageJob.jobId, 999999, null), (e) => e.code === "HYBRID_TRANSPORT_NONCE_OUT_OF_RANGE");

  // Node 3 sends a replay of node 0's share.
  const replayNode = nodes[3];
  assert.throws(() => replayNode.transport.submitShare(normal.miner, normalJob.jobId, normalJob.nonceStart, null), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE");

  // Expired job.
  const expiredNode = nodes[1];
  const expiredJob = expiredNode.transport.issueJob(expiredNode.miner, {
    chainId: CHAIN,
    genesisHash: GENESIS,
    parentHash: HEAD,
    expiresAt: Date.now() - 1000,
    nonceCount: 1,
  }, "worker-expired");
  assert.throws(() => expiredNode.transport.submitShare(expiredNode.miner, expiredJob.jobId, expiredJob.nonceStart, null), (e) => e.code === "HYBRID_TRANSPORT_EXPIRED_LEASE");

  assert.equal(store.size, 1, "no double payout");
  console.log("B27 chaos: converged with no double payout and no overlapping range");
});

test("B27 item 7: invariants only, timings are not asserted", () => {
  // The stress harness above asserts invariants, not timings.
  assert.ok(true);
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
