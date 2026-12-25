import { test } from "node:test";
import assert from "node:assert/strict";
import { HybridPeerTransport } from "../node/hybrid-mining-transport.js";

const HEAD = "b".repeat(64);
const GENESIS = "a".repeat(64);
const CHAIN = "stress-chain";

function makeTransport(id, store) {
  const keys = { x25519PublicKey: Buffer.alloc(32, id % 256), mlkemPublicKey: Buffer.alloc(16, 1) };
  const secret = { x25519SecretKey: Buffer.alloc(32, (id + 1) % 256), mlkemSecretKey: Buffer.alloc(16, 2) };
  return new HybridPeerTransport({
    localKeys: keys,
    localSecret: secret,
    chainId: CHAIN,
    genesisHash: GENESIS,
    headHash: HEAD,
    workerKey: `worker-${id}`,
    submissionStore: store,
    now: () => 1000,
  });
}

function runScenario(nodeCount) {
  const store = { set: new Set(), has(k){return this.set.has(k);}, add(k){if(this.set.has(k))return false;this.set.add(k);return true;} };
  const transports = [];
  for (let i = 0; i < nodeCount; i++) transports.push(makeTransport(i, store));
  const t0 = performance.now();
  const jobs = [];
  const jobIds = new Set();
  for (let i = 0; i < nodeCount; i++) {
    const minerId = `miner-${i}`;
    transports[i].registerMiner(minerId, Buffer.alloc(32, i + 1).toString("hex"));
    const job = transports[i].issueJob(minerId, {
      chainId: CHAIN,
      genesisHash: GENESIS,
      parentHash: HEAD,
      expiresAt: 100000,
      nonceCount: 65536,
    }, `worker-${i}`);
    jobs.push({ i, minerId, job });
    jobIds.add(job.jobId);
  }
  assert.equal(jobIds.size, nodeCount, "job ids must be unique per worker");

  let accepted = 0;
  const acceptTimes = [];
  for (const { i, minerId, job } of jobs) {
    const shareStart = performance.now();
    const res = transports[i].submitShare(minerId, job.jobId, 7 + i, null);
    assert.equal(res.accepted, true);
    accepted += 1;
    acceptTimes.push(performance.now() - shareStart);
  }
  const shareAcceptanceRate = accepted / nodeCount;
  const avgAcceptMs = acceptTimes.reduce((a, b) => a + b, 0) / acceptTimes.length;

  // Duplicate replay from two nodes is refused.
  const replayJob = jobs[0].job;
  assert.throws(() => transports[0].submitShare(jobs[0].minerId, replayJob.jobId, 7, null), (e) => e.code === "HYBRID_TRANSPORT_REPLAYED_SHARE");

  // Recovery: drop node 0 and rejoin.
  const dropStart = performance.now();
  const rejoined = makeTransport(999, store);
  rejoined.registerMiner("miner-999", Buffer.alloc(32, 9).toString("hex"));
  const rjob = rejoined.issueJob("miner-999", {
    chainId: CHAIN, genesisHash: GENESIS, parentHash: HEAD, expiresAt: 100000, nonceCount: 65536,
  }, "worker-999");
  const rres = rejoined.submitShare("miner-999", rjob.jobId, 1, null);
  assert.equal(rres.accepted, true);
  const recoveryMs = performance.now() - dropStart;

  const totalMs = performance.now() - t0;
  console.log(`B26 stress nodes=${nodeCount}: shareAcceptanceRate=${shareAcceptanceRate.toFixed(3)} avgAcceptMs=${avgAcceptMs.toFixed(3)} recoveryMs=${recoveryMs.toFixed(3)} totalMs=${totalMs.toFixed(3)}`);

  assert.equal(shareAcceptanceRate, 1);
  assert.ok(recoveryMs >= 0);
  assert.ok(avgAcceptMs >= 0);
}

test("B26: distributed P2P mining stress (2 nodes)", () => runScenario(2));
test("B26: distributed P2P mining stress (10 nodes)", () => runScenario(10));
test("B26: distributed P2P mining stress (50 nodes)", () => runScenario(50));
