#!/usr/bin/env node
import { MiningShareService, generateMinerKeyPair } from "../node/p2p/mining-share-protocol.js";

const peers = Number(process.argv[2]) || 5;
const sharesPerPeer = Number(process.argv[3]) || 200;
const svc = new MiningShareService({ chainId: "c", genesisHash: "g".repeat(64), trustedPeers: Array.from({ length: peers }, (_, i) => `peer-${i}`) });
const job = { jobId: "a".repeat(64), height: 5, expiresAt: Date.now() + 60000 };
svc.announceJob(job);
const miners = [];
for (let p = 0; p < peers; p++) {
  const kp = generateMinerKeyPair();
  svc.registerMiner(kp.minerId, kp.publicKey, `peer-${p}`);
  miners.push({ peer: `peer-${p}`, kp });
}
let accepted = 0, total = 0;
const latencies = [];
const start = process.hrtime.bigint();
for (let i = 0; i < sharesPerPeer; i++) {
  for (const m of miners) {
    total++;
    const share = svc.createShare({ jobId: job.jobId, height: 5, nonce: i, minerId: m.kp.minerId, privateKey: m.kp.privateKey });
    const t0 = process.hrtime.bigint();
    try { const r = svc.submitShare(m.peer, share); if (r.accepted) accepted++; } catch {}
    latencies.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
}
const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
latencies.sort((a,b)=>a-b);
const p = (q) => latencies[Math.min(latencies.length-1, Math.floor(latencies.length*q))];
console.log(JSON.stringify({ peers, sharesPerPeer, total, accepted, acceptRatio: (accepted/total).toFixed(4), sharesPerSec: (total/(elapsed/1000)).toFixed(2), ackMs: { p50: p(0.5), p95: p(0.95), p99: p(0.99) }, rssBytes: process.memoryUsage().rss }, null, 2));
process.exit(0);