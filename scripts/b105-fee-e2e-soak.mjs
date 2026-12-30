#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeeWiring } from "../node/fee-wiring.js";

const dir = mkdtempSync(join(tmpdir(), "b105soak-"));
const fw = new FeeWiring({ storePath: join(dir, "tx.json"), ledgerPath: join(dir, "ledger.json"), utilisationBps: 2500n });
fw.credit("alice", 10_000_000n);
let ok = 0, fail = 0;
for (let i = 0; i < 500; i++) {
  try {
    fw.submit(`t${i}`, { from: "alice", amount: 1n, resourceUnits: 100n });
    fw.accept(`t${i}`);
    fw.execute(`t${i}`, { actualUnits: 100n, success: true, recipient: "bob" });
    fw.settle(`t${i}`);
    ok++;
  } catch { fail++; }
}
const out = { generatedAt: new Date().toISOString(), rounds: 500, accepted: ok, failed: fail, burn: fw.burn.toString(), validators: fw.validators.toString(), rssBytes: process.memoryUsage().rss };
const evidenceDir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, `b105-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
rmSync(dir, { recursive: true, force: true });
process.exit(0);