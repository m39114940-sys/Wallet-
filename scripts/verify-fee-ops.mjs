#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { verifyFeeOps } from "../node/fee-model-unified.js";

const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/verify-fee-ops.mjs <fee-ops.jsonl>");
  process.exit(2);
}
if (!existsSync(file)) {
  console.error(`file not found: ${file}`);
  process.exit(2);
}
const raw = readFileSync(file, "utf8").trim();
const ops = raw ? raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const result = verifyFeeOps(ops);
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
