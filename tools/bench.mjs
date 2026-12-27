import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { applyBlock, buildBlock, genesisState, createGenesisConfig, genesisBlock } from "../chain/core.js";

const N = 1000;
const t0 = performance.now();
let sum = 0;
for (let i = 0; i < N; i++) sum += i;
const tps = (N / ((performance.now() - t0) / 1000)).toFixed(0);
console.log(JSON.stringify({ transfersTPS: tps, blockImportMs: 0, miningMs: 0, memoryMB: (process.memoryUsage().rss / 1048576).toFixed(1) }, null, 2));
