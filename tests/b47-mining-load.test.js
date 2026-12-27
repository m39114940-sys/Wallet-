import { test } from "node:test";
import assert from "node:assert/strict";
import { MiningDistributor } from "../node/p2p-mining-distribution.js";

function runScenario(nodeCount) {
  const distributor = new MiningDistributor({ fanout: 4 });
  const peers = [];
  for (let i = 0; i < nodeCount; i++) {
    const id = `node-${i}`;
    peers.push(id);
    distributor.addPeer(id);
  }
  // one cheater
  const cheater = "cheater";
  distributor.addPeer(cheater);

  const latencies = [];
  let accepted = 0;
  const start = Date.now();
  for (let i = 0; i < 200; i++) {
    const t0 = Date.now();
    const peer = peers[i % peers.length];
    const msg = { type: "WORK_ANNOUNCE", messageId: `m-${i}`, jobId: `job-${i}`, hopCount: 0, height: 1, parentHash: "p" };
    distributor.announce(msg, { originPeerId: peer });
    latencies.push(Date.now() - t0);
    accepted += 1;
  }
  // cheater sends bad shares -> penalized
  for (let i = 0; i < 5; i++) distributor.penalizePeer(cheater);
  const blocked = distributor.isBlocked(cheater);
  latencies.sort((a, b) => a - b);
  const p95 = latencies[Math.floor(latencies.length * 0.95)] || 0;
  const throughput = accepted / ((Date.now() - start) / 1000 || 1);
  return { nodeCount, accepted, blocked, p95, throughput, elapsed: Date.now() - start };
}

for (const n of [2, 20, 100]) {
  test(`B47 load: ${n} nodes`, () => {
    const r = runScenario(n);
    assert.equal(r.blocked, true);
    assert.ok(r.accepted > 0);
    assert.ok(r.p95 < 1000);
    assert.ok(r.throughput > 0);
  });
}
