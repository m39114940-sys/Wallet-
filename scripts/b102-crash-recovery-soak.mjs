#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { DurableTransactionStore } from "../node/durable-transaction-store.js";

const dir = fs.mkdtempSync(path.join(process.cwd(), "b102-soak-"));
const p = path.join(dir, "tx.json");
let ok = 0, failCount = 0;
const N = 50;
for (let i = 0; i < N; i++) {
  try {
    const s = new DurableTransactionStore({ path: p });
    const id = `tx-${i}`;
    s.create(id);
    s.sign(id);
    s.submit(id);
    // simulate crash: corrupt main file, keep backup
    fs.writeFileSync(p, "{ truncated", "utf8");
    // restart
    const s2 = new DurableTransactionStore({ path: p });
    // backup should restore submitted
    if (s2.get(id) && s2.get(id).state === "submitted") ok++;
    else failCount++;
  } catch (e) {
    failCount++;
  }
}
// cleanup
fs.rmSync(dir, { recursive: true, force: true });

const out = { generatedAt: new Date().toISOString(), rounds: N, accepted: ok, failed: failCount, rssBytes: process.memoryUsage().rss };
const evidenceDir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, `b102-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(0);