#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { FinalityTracker } from "../node/consensus-finality.js";

const N = 100;
let conflicts = 0, accepted = 0;
const t = new FinalityTracker();
const HASH = "c".repeat(64);
for (let i = 0; i < N; i++) {
  try {
    t.recordCommitment({ height: i + 1, hash: HASH, round: 0, power: 3n, total: 4n, certificate: ["v1"], validators: ["v1"] });
    accepted++;
  } catch { conflicts++; }
}
// attempt conflicting hash at height 1
try { t.recordCommitment({ height: 1, hash: "d".repeat(64), round: 0, power: 3n, total: 4n, certificate: ["v2"], validators: ["v2"] }); } catch { conflicts++; }

const out = { generatedAt: new Date().toISOString(), rounds: N, accepted, conflicts, finalizedHeight: t.finalizedHeight, rssBytes: process.memoryUsage().rss };
const dir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, `b103-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);