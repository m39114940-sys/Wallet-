#!/usr/bin/env node
import { StressGuard } from "../node/p2p/stress-guard.js";
import os from "node:os";

const peers = Number(process.argv[2]) || 10;
const msgSize = Number(process.argv[3]) || 64;
const guard = new StressGuard({ maxMessagesPerPeerPerSec: 100000 });
const start = process.hrtime.bigint();
let accepted = 0, rejected = 0;
for (let p = 0; p < peers; p++) {
  for (let i = 0; i < 1000; i++) {
    const r = guard.allowMessage(`peer-${p}`, msgSize, null);
    if (r.ok) accepted++; else rejected++;
  }
}
const elapsed = Number(process.hrtime.bigint() - start) / 1e6;
console.log(JSON.stringify({ peers, msgSize, accepted, rejected, elapsedMs: elapsed.toFixed(2), rssBytes: process.memoryUsage().rss, cpuUser: process.cpuUsage().user }, null, 2));
process.exit(0);