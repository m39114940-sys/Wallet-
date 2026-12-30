#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EvmFeeBlockExecutor } from "../node/evm-fee-block.js";

const dir = mkdtempSync(join(tmpdir(), "b106soak-"));
const ex = new EvmFeeBlockExecutor({ storePath: join(dir, "tx.json"), utilisationBps: 2500n });
ex.creditSnn("alice", 10_000_000n);
ex.creditEvm("alice", 10_000_000n);
let ok = 0, fail = 0;
for (let i = 0; i < 300; i++) {
  try {
    await ex.processBlock({ evmTxs: [{ id: `e${i}`, from: "alice", to: "bob", value: 1n, gasLimit: 21000n, actualGas: 21000n, nonce: i }] });
    ok++;
  } catch { fail++; }
}
const out = { generatedAt: new Date().toISOString(), rounds: 300, accepted: ok, failed: fail, burn: ex.burn.toString(), validators: ex.validators.toString(), stateRoot: ex.stateRoot(), rssBytes: process.memoryUsage().rss };
const evidenceDir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, `b106-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
rmSync(dir, { recursive: true, force: true });
process.exit(0);