import { MiningPeerQuota, MiningShareQueue, MiningMessageValidator } from "../node/reward-security.js";
import { BoundedQueue } from "../node/p2p-abuse-limits.js";
import { performance } from "node:perf_hooks";
const args = process.argv.slice(2);
const opts = { peers: 1, ratePerSec: 100, payloadBytes: 64, durationMs: 5000 };
for (const a of args) {
  const m = a.match(/--(\w+)=(.+)/);
  if (m) opts[m[1]] = Math.max(1, Number(m[2]));
}
const now = Date.now();
const end = now + opts.durationMs;
const quota = new MiningPeerQuota({ messagesPerSec: opts.ratePerSec, jobsPerPeer: 1e9, sharesPerJob: 1e9, cooldownMs: 0 });
const shareQ = new MiningShareQueue({ capacity: 1000 });
const validator = new MiningMessageValidator();
let accepted = 0, rejected = 0, maxQueued = 0;
let memorySamples = [];
while (Date.now() < end) {
  const payload = "x".repeat(Math.max(1, Math.min(opts.payloadBytes, 1_000_000)));
  const limit = quota.checkMessage("peer");
  if (!limit.ok) { rejected++; continue; }
  let vOk;
  try { vOk = validator.cheapCheck({ type: "share", blob: payload }, "peer"); }
  catch { rejected++; continue; }
  if (vOk !== true) { rejected++; continue; }
  try {
    shareQ.submit(() => {});
    accepted++;
  } catch {
    rejected++;
    continue;
  }
  if (shareQ.stats().queued > maxQueued) maxQueued = shareQ.stats().queued;
  // sample memory via RSS (process.memoryUsage)
  const mem = process.memoryUsage().rss;
  if (mem > (memorySamples.at(-1) ?? 0)) memorySamples.push(mem);
}
const throughput = accepted / (opts.durationMs / 1000);
console.log(JSON.stringify({
  peers: opts.peers,
  ratePerSec: opts.ratePerSec,
  payloadBytes: opts.payloadBytes,
  durationMs: opts.durationMs,
  accepted,
  rejected,
  throughput: throughput.toFixed(2),
  maxQueueLength: maxQueued,
  memoryPeakRssBytes: Math.max(...memorySamples, 0),
  quotaMessagesPerSec: quota.stats?.messagesPerSec ?? "N/A",
}));