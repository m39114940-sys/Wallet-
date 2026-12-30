#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { AttackSimulator } from "../node/p2p/attack-simulator.js";
import { BoundedQueue } from "../node/p2p-abuse-limits.js";

const seed = Number(process.argv[2]) || 12345;
const sim = new AttackSimulator({ seed });
const report = sim.runAll();

// latency measurement
const latencies = [];
const guard = sim.guard;
const N = 2000;
for (let i = 0; i < N; i++) {
  const t0 = process.hrtime.bigint();
  guard.allowMessage("lat-peer", 64, `lat-${i}`);
  const dt = Number(process.hrtime.bigint() - t0) / 1e6;
  latencies.push(dt);
}
latencies.sort((a, b) => a - b);
const p = (q) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))];
const maxQueue = new BoundedQueue({ maxLength: 8, maxConcurrent: 1 });
let maxQueueDepth = 0;
for (let i = 0; i < 20; i++) {
  try { maxQueue.submit(() => new Promise((r) => setTimeout(r, 5))); } catch {}
  maxQueueDepth = Math.max(maxQueueDepth, maxQueue.length);
}

const out = {
  generatedAt: new Date().toISOString(),
  seed,
  accepted: report.finalStats.accepted,
  rejected: report.finalStats.rejected,
  dropped: report.finalStats.dropped,
  maxQueue: maxQueueDepth,
  peakRssBytes: process.memoryUsage().rss,
  latencyMs: { p50: p(0.5), p95: p(0.95), p99: p(0.99) },
  scenarios: report.scenarios,
};

const dir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `b97-stress-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ file, accepted: out.accepted, rejected: out.rejected, dropped: out.dropped, maxQueue: out.maxQueue, peakRssBytes: out.peakRssBytes, latencyMs: out.latencyMs }, null, 2));
process.exit(0);