#!/usr/bin/env node
import { UnifiedFeeModel } from "../node/fee-model-unified.js";

function parseArgs(argv) {
  const out = { n: 1000, sendFee: 1000, gasPrice: 1 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--n" || a === "-n") out.n = Number(argv[++i]);
    else if (a === "--send-fee") out.sendFee = Number(argv[++i]);
    else if (a === "--gas-price") out.gasPrice = Number(argv[++i]);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const N = Math.max(1, Math.floor(args.n));
const model = new UnifiedFeeModel({ sendFee: BigInt(args.sendFee), gasPrice: BigInt(args.gasPrice), filePath: null });

const startMem = process.memoryUsage();
const t0 = process.hrtime.bigint();
let chargedTotal = 0n;
for (let i = 0; i < N; i++) {
  const maxFee = 1000n + BigInt(i % 5000);
  const gasUsed = BigInt(i % 50);
  const gasPrice = BigInt((i % 5) + 1);
  const started = (i % 2) === 0;
  const r = model.charge({ txHash: `tx-${i}`, started, success: true, maxFee, gasUsed, gasPrice });
  chargedTotal += r.charged;
}
const t1 = process.hrtime.bigint();
const endMem = process.memoryUsage();

const elapsedMs = Number(t1 - t0) / 1e6;
const throughput = N / (elapsedMs / 1000);
const result = {
  n: N,
  elapsedMs: Math.round(elapsedMs * 1000) / 1000,
  throughputTps: Math.round(throughput),
  heapUsedStartBytes: startMem.heapUsed,
  heapUsedEndBytes: endMem.heapUsed,
  heapDeltaBytes: endMem.heapUsed - startMem.heapUsed,
  rssEndBytes: endMem.rss,
  chargedTotal: chargedTotal.toString(),
};
console.log(JSON.stringify(result, null, 2));
