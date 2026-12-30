#!/usr/bin/env node
import { PhoneMiningSupervisor } from "../node/phone-mining-supervisor.js";
import { PhoneResourcePolicy } from "../node/phone-resource-supervisor.js";

const JOB = "a".repeat(64);
function run(limit) {
  const policy = new PhoneResourcePolicy({ maxWorkers: 1, ...limit });
  const adapter = { read: () => ({ availableMemoryBytes: 1000, cpuLoad: 0.1, batteryLevel: 1, charging: true, thermalState: "normal", cpuCount: 4 }) };
  const s = new PhoneMiningSupervisor({ resourceAdapter: adapter, policy, backoffMs: 0 });
  s.start({ jobId: JOB, height: 5, startNonce: 0 });
  const start = process.hrtime.bigint();
  const cpu0 = process.cpuUsage();
  let shares = 0;
  for (let i = 0; i < 1000; i++) {
    const id = `share-${i}`;
    if (s.recordShare(id)) shares++;
  }
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;
  const cpu = process.cpuUsage(cpu0);
  return {
    shares,
    perMinute: Math.round(shares / (elapsedMs / 60000)),
    elapsedMs: Number(elapsedMs.toFixed(2)),
    cpuUserMs: Number((cpu.user / 1000).toFixed(2)),
    cpuSystemMs: Number((cpu.system / 1000).toFixed(2)),
    rssBytes: process.memoryUsage().rss,
  };
}
console.log(JSON.stringify({ normal: run({}), reduced: run({ thermalStopState: "warm", minBatteryLevel: 0.5 }) }, null, 2));
process.exit(0);