#!/usr/bin/env node
import { readFileSync, existsSync } from "node:fs";
import { verifyFeeOps } from "../node/fee-model-unified.js";
import {
  DEFAULT_FEES_V11,
  computeTransactionFee,
  computeTransactionFeeBreakdown,
  loadAdjustedMinFee,
  validateMaxFee,
} from "../econ/fee-policy.js";

// Deterministic PRNG (mulberry32) with fixed seed for reproducible load cases.
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s |= 0; s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 0xB94;
const CASES = 1000;
const rng = makeRng(SEED);
const bpsOf = (p) => BigInt(Math.floor(p * 10001));
const randInt = (max) => BigInt(Math.floor(rng() * (max + 1)));

let feeSum = 0n;
let minFee = null;
let maxFee = null;
let rejected = 0;
let splitSumV = 0n, splitSumT = 0n, splitSumB = 0n;
const rejectReasons = {};
const errors = [];

for (let i = 0; i < CASES; i++) {
  const size = randInt(100000);
  const priority = randInt(5000);
  const loadBps = bpsOf(rng());
  // 10% of cases must be rejected by maxFee below the send fee.
  const rejectCase = rng() < 0.1;
  const minFeeForThisLoad = loadAdjustedMinFee(loadBps, DEFAULT_FEES_V11);
  const caseMaxFee = rejectCase ? minFeeForThisLoad - 1n : minFeeForThisLoad + randInt(100000);
  try {
    validateMaxFee(caseMaxFee, minFeeForThisLoad);
    const breakdown = computeTransactionFeeBreakdown({ size, priority, utilisationBps: loadBps });
    const fee = computeTransactionFee({ size, priority, utilisationBps: loadBps });
    if (fee !== breakdown.total) {
      errors.push({ case: i, error: "total mismatch between computeTransactionFee and breakdown" });
    }
    const splitSum = breakdown.validators + breakdown.treasury + breakdown.burn;
    if (splitSum !== breakdown.total) {
      errors.push({ case: i, error: "fee split does not sum to total" });
    }
    feeSum += fee;
    splitSumV += breakdown.validators;
    splitSumT += breakdown.treasury;
    splitSumB += breakdown.burn;
    if (minFee === null || fee < minFee) minFee = fee;
    if (maxFee === null || fee > maxFee) maxFee = fee;
  } catch (error) {
    if (rejectCase && error.code === "FEE_MAX_FEE_INVALID") {
      rejected += 1;
      rejectReasons[error.code] = (rejectReasons[error.code] ?? 0) + 1;
    } else {
      errors.push({ case: i, error: `${error.code ?? "ERR"}: ${error.message}` });
    }
  }
}

const file = process.argv[2];
if (file) {
  if (!existsSync(file)) {
    console.error(`file not found: ${file}`);
    process.exit(2);
  }
  const raw = readFileSync(file, "utf8").trim();
  const ops = raw ? raw.split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const result = verifyFeeOps(ops);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exit(1);
}

const report = {
  seed: SEED,
  cases: CASES,
  ok: errors.length === 0,
  feeSum: feeSum.toString(),
  split: { validators: splitSumV.toString(), treasury: splitSumT.toString(), burn: splitSumB.toString(), sum: (splitSumV + splitSumT + splitSumB).toString() },
  splitMatchesFeeSum: (splitSumV + splitSumT + splitSumB) === feeSum,
  minFee: minFee === null ? null : minFee.toString(),
  maxFee: maxFee === null ? null : maxFee.toString(),
  rejected,
  rejectReasons,
  errors: errors.slice(0, 10),
  errorCount: errors.length,
};
console.log(JSON.stringify(report, null, 2));
process.exit(errors.length === 0 ? 0 : 1);
