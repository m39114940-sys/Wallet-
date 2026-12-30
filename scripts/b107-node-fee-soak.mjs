#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChainNode } from "../node/node.js";
import { generateValidatorKey, DEFAULT_STAKE } from "../node/tools.js";
import { createGenesisConfig } from "../chain/core.js";

const dir = mkdtempSync(join(tmpdir(), "b107soak-"));
const keys = [];
for (let i = 0; i < 4; i++) keys.push(await generateValidatorKey());
const genesis = createGenesisConfig({
  chainId: "snn-b107soak",
  timestamp: Date.now() - 60_000,
  allocations: [],
  validators: keys.map((k) => ({ publicKey: k.publicKey, stake: DEFAULT_STAKE })),
  maxShareBps: 4000,
  rules: "hybrid-v1",
  powTarget: "0000" + "f".repeat(60),
  stateRootV1: true,
  evmChainId: 9000,
  evmAllocations: {},
});
const node = new ChainNode({ dataDir: dir, genesis });
await node.init();
let ok = 0, fail = 0;
for (let i = 0; i < 50; i++) {
  try {
    const block = await node.assemble([]);
    ok++;
  } catch { fail++; }
}
const out = { generatedAt: new Date().toISOString(), rounds: 50, accepted: ok, failed: fail, rssBytes: process.memoryUsage().rss };
const evidenceDir = path.join(process.cwd(), "evidence");
if (!fs.existsSync(evidenceDir)) fs.mkdirSync(evidenceDir, { recursive: true });
fs.writeFileSync(path.join(evidenceDir, `b107-soak-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
await node.close();
rmSync(dir, { recursive: true, force: true });
process.exit(0);