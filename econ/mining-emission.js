// Mining emission schedule for SmartNode Network Tokenomics v1.1.
//
// Pure functions only. No network, no storage, no float. All amounts are in
// micro-SNN (1 SNN = 1,000,000 micro-SNN) as BigInt.
//
// Schedule (owner decision):
//   100 SNN per block, halving every 300,000 blocks, mining budget 60,000,000 SNN.
//   Periods: 100, 50, 25, 12.5, 6.25, 3.125, 1.5625, 0.78125, then 0.390625 on the
//   final 600,000 blocks so the budget is exhausted exactly.
//   Total of the eight full periods = 59,765,625 SNN; period 9 spends the remaining
//   234,375 SNN over 600,000 blocks (0.390625 SNN each).

export const MICRO_SNN_PER_SNN = 1_000_000n;

export class MiningEmissionError extends Error {
  constructor(code, message) { super(message); this.name = "MiningEmissionError"; this.code = code; }
}
const fail = (code, message) => { throw new MiningEmissionError(code, message); };

const isBigIntNonNeg = (v) => typeof v === "bigint" && v >= 0n;

export const DEFAULT_MINING_PARAMS = Object.freeze({
  initialRewardMicro: 100n * MICRO_SNN_PER_SNN,   // 100 SNN
  halvingBlocks: 300_000n,
  budgetMicro: 60_000_000n * MICRO_SNN_PER_SNN,  // 60,000,000 SNN
  // period 9 (index 8) pays this per block for the final 600,000 blocks.
  tailRewardMicro: 390625n, // 0.390625 SNN
  tailBlocks: 600_000n,
  maxPeriods: 9n,
});

function validateParams(params) {
  const p = params ?? DEFAULT_MINING_PARAMS;
  if (typeof p !== "object") fail("MINING_PARAMS_INVALID", "mining params must be an object");
  if (!isBigIntNonNeg(p.initialRewardMicro)) fail("MINING_PARAMS_INVALID", "initialRewardMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.halvingBlocks) || p.halvingBlocks === 0n) fail("MINING_PARAMS_INVALID", "halvingBlocks must be positive bigint");
  if (!isBigIntNonNeg(p.budgetMicro)) fail("MINING_PARAMS_INVALID", "budgetMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.tailRewardMicro)) fail("MINING_PARAMS_INVALID", "tailRewardMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.tailBlocks) || p.tailBlocks === 0n) fail("MINING_PARAMS_INVALID", "tailBlocks must be positive bigint");
  if (!isBigIntNonNeg(p.maxPeriods) || p.maxPeriods === 0n) fail("MINING_PARAMS_INVALID", "maxPeriods must be positive bigint");
  return p;
}

// Reward for a single block at the given height (0-based block height).
// Returns micro-SNN as BigInt. Never exceeds the remaining budget.
export function miningRewardAt(height, params = DEFAULT_MINING_PARAMS, headroomOrOpts = undefined) {
  // Flexible signature: allow (height, headroom) by treating a numeric/bigint second arg as headroom.
  let p = params;
  let headroomArg = headroomOrOpts;
  if (typeof params === "bigint" || typeof params === "number") {
    headroomArg = params;
    p = DEFAULT_MINING_PARAMS;
  }
  p = validateParams(p);
  if (typeof height !== "bigint" && !Number.isSafeInteger(height)) {
    fail("MINING_HEIGHT_INVALID", "height must be a safe integer or bigint");
  }
  const h = typeof height === "bigint" ? height : BigInt(height);
  if (h < 0n) fail("MINING_HEIGHT_INVALID", "height must be non-negative");

  // Period index: first 8 periods are 300,000 blocks each, period 9 is the final 600,000.
  // Total covered: 8*300000 + 600000 = 3,000,000 blocks.
  const fullPeriodBlocks = p.halvingBlocks; // 300,000
  const fullPeriods = 8n;
  const fullSpan = fullPeriods * fullPeriodBlocks; // 2,400,000

  let periodIndex;
  let reward;
  if (h < fullSpan) {
    periodIndex = h / fullPeriodBlocks; // 0..7
    // reward = initial / 2^periodIndex (integer division)
    reward = p.initialRewardMicro >> periodIndex; // exact for these values
    // guard: if shift underflows to 0, keep 0
    if (reward === 0n && periodIndex > 0n) reward = 0n;
  } else if (h < fullSpan + p.tailBlocks) {
    periodIndex = 8n;
    reward = p.tailRewardMicro;
  } else {
    return 0n; // budget exhausted
  }

  // remaining budget enforcement
  // cumulative spent before this block:
  const spentBefore = cumulativeSpent(h, p);
  const remaining = p.budgetMicro - spentBefore;
  if (remaining <= 0n) return 0n;
  if (reward > remaining) reward = remaining;

  // Supply-headroom clamp (B50.2): never exceed global supply cap.
  let supplyHeadroom = null;
  if (typeof headroomArg === "bigint" || typeof headroomArg === "number") {
    supplyHeadroom = BigInt(headroomArg);
  } else if (typeof headroomArg === "object" && headroomArg !== null) {
    if (headroomArg.headroom !== undefined) supplyHeadroom = BigInt(headroomArg.headroom);
    else if (headroomArg.supplyHeadroom !== undefined) supplyHeadroom = BigInt(headroomArg.supplyHeadroom);
    else if (headroomArg.currentSupply !== undefined) {
      const cap = headroomArg.cap !== undefined ? BigInt(headroomArg.cap) : (100_000_000n * 1_000_000n);
      supplyHeadroom = cap - BigInt(headroomArg.currentSupply);
    }
  }
  if (supplyHeadroom !== null) {
    if (supplyHeadroom <= 0n) return 0n;
    if (reward > supplyHeadroom) reward = supplyHeadroom;
  }
  return reward;
}

function cumulativeSpent(height, params) {
  const p = params;
  const h = height;
  const fullPeriodBlocks = p.halvingBlocks;
  const fullPeriods = 8n;
  // spent in fully completed full periods before height
  let spent = 0n;
  const fullBlocksDone = h < fullPeriods * fullPeriodBlocks ? h : fullPeriods * fullPeriodBlocks;
  // sum over periods
  let remainingBlocks = fullBlocksDone;
  let blockIdx = 0n;
  let period = 0n;
  // simpler: iterate periods
  let pos = 0n;
  let total = 0n;
  for (let i = 0n; i < fullPeriods; i++) {
    const periodStart = i * fullPeriodBlocks;
    const periodEnd = (i + 1n) * fullPeriodBlocks;
    const overlapStart = periodStart > pos ? periodStart : pos;
    const overlapEnd = periodEnd < h ? periodEnd : h;
    if (overlapEnd > overlapStart) {
      const blocks = overlapEnd - overlapStart;
      const r = p.initialRewardMicro >> i;
      total += blocks * r;
    }
    if (periodEnd >= h) break;
  }
  // tail period
  const tailStart = fullPeriods * fullPeriodBlocks;
  const tailEnd = tailStart + p.tailBlocks;
  const tStart = tailStart > pos ? tailStart : pos;
  const tEnd = tailEnd < h ? tailEnd : h;
  if (tEnd > tStart) {
    total += (tEnd - tStart) * p.tailRewardMicro;
  }
  return total;
}

// Total mining budget spent after `blocks` blocks (0..3,000,000).
export function miningBudgetSpent(blocks, params = DEFAULT_MINING_PARAMS) {
  const p = validateParams(params);
  if (typeof blocks !== "bigint" && !Number.isSafeInteger(blocks)) {
    fail("MINING_BLOCKS_INVALID", "blocks must be safe integer or bigint");
  }
  const b = typeof blocks === "bigint" ? blocks : BigInt(blocks);
  if (b < 0n) fail("MINING_BLOCKS_INVALID", "blocks must be non-negative");
  const cap = 8n * p.halvingBlocks + p.tailBlocks; // 3,000,000
  const h = b > cap ? cap : b;
  return cumulativeSpent(h, p);
}

// Remaining budget after `blocks` blocks.
export function miningBudgetRemaining(blocks, params = DEFAULT_MINING_PARAMS) {
  const p = validateParams(params);
  const spent = miningBudgetSpent(blocks, p);
  const rem = p.budgetMicro - spent;
  return rem > 0n ? rem : 0n;
}
