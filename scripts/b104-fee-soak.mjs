#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { computeUnifiedFee, fairOrder } from "../node/dynamic-unified-fees.js";

let ok = 0, failCount = 0;
const N = 1000;
for (let i = 0; i < N; i++) {
  try {
    const r = computeUnifiedFee({ utilisationBps: BigInt(i % 10001), resourceUnits: BigInt(i % 500) });
    if (r.totalFee === r.sendFee + r.executionFee) ok++;
    else failCount++;
  } catch { failCount++; }
}
const txs = Array.from({ length: 100 }, (_, i) => ({ id: `tx-${i}`, arrivalIndex: i % 10, fee: BigInt((i * 7) % 50) }));
const ordered = fairOrder(txs);

const out = { generatedAt: new Date().toISOString(), rounds: N, accepted: ok, failed: failCount, orderedCount: ordered.length, rssBytes: process.memoryUsage().rss };
const dir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `b104-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);