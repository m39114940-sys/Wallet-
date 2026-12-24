// Reference Tokenomics v1.1 distribution for SmartNode Network.
//
// Test/reference only. This is NOT a Genesis. No real funds are activated.
// Distribution (SNN): reserve 10,000,000 / founder 1,000,000 / faucet 1,000,000 /
// mining budget 60,000,000 / community 28,000,000 = 100,000,000.
//
// Founder vesting: 0% year 1, 25% at end of year 1, then 25% each year (years 2-4),
// distributed monthly. Expressed via model-d vesting (cliff 1 year, 2500 bps, 3 years).

import { MODEL_D_VESTING } from "./model-d.js";

const SNN = 1_000_000n; // micro-SNN per SNN

export const MAINNET_TOKENOMICS_V1 = Object.freeze({
  version: "1.1",
  maxSupplyMicro: 100_000_000n * SNN,
  distribution: Object.freeze({
    reserve: 10_000_000n * SNN,
    founder: 1_000_000n * SNN,
    faucet: 1_000_000n * SNN,
    miningBudget: 60_000_000n * SNN,
    community: 28_000_000n * SNN,
  }),
  founderVesting: Object.freeze({ ...MODEL_D_VESTING.founder }),
  mining: Object.freeze({
    initialRewardMicro: 100n * SNN,
    halvingBlocks: 300_000n,
    budgetMicro: 60_000_000n * SNN,
    tailRewardMicro: 390625n,
    tailBlocks: 600_000n,
  }),
  fees: Object.freeze({
    sendFeeMicro: 1_000n,
    maxSendFeeMicro: 10_000n,
    executionPricePer100UnitsMicro: 1n,
    validatorsBps: 9_000n,
    treasuryBps: 500n,
    burnBps: 500n,
  }),
});

export function distributionPlan(dist) {
  const d = dist ?? MAINNET_TOKENOMICS_V1.distribution;
  validateDistribution(d);
  return [
    { label: "reserve", units: d.reserve },
    { label: "founder", units: d.founder },
    { label: "faucet", units: d.faucet },
    { label: "miningBudget", units: d.miningBudget },
    { label: "community", units: d.community },
  ];
}

export function applyDistribution(ledger, addresses, dist) {
  const plan = distributionPlan(dist);
  const map = {
    reserve: addresses.reserve,
    founder: addresses.founder,
    faucet: addresses.faucet,
    miningBudget: addresses.miningBudget,
    community: addresses.community,
  };
  for (const entry of plan) {
    const address = map[entry.label];
    if (typeof address !== "string") throw new Error(`missing address for ${entry.label}`);
    ledger.genesisMint(address, entry.units);
  }
  return plan;
}

export function validateDistribution(dist) {
  const d = dist ?? MAINNET_TOKENOMICS_V1.distribution;
  const total = d.reserve + d.founder + d.faucet + d.miningBudget + d.community;
  if (total !== MAINNET_TOKENOMICS_V1.maxSupplyMicro) {
    throw new Error(`distribution total ${total} != max supply ${MAINNET_TOKENOMICS_V1.maxSupplyMicro}`);
  }
  return true;
}

export function founderVestedAmount(totalUnits, monthsElapsed) {
  // 0% year1; 25% at month 12; then 25% per year (years2-4) distributed monthly.
  const m = Number(monthsElapsed);
  if (!Number.isFinite(m) || m < 0) throw new Error("monthsElapsed must be non-negative finite");
  if (m < 12) return 0n;
  // months 12..48
  const capped = m > 48 ? 48 : m;
  // 25% at month 12
  let bps = 2500n;
  // years 2-4: 25% each year = 75% over 36 months => ~2083.33 bps/month? Use monthly linear: 75%/36 = 2.0833%/month
  // We approximate with basis points per month: 7500 bps / 36 months = 208.333 bps/month (integer).
  // Use exact: additional months after 12, fraction of 75%.
  const extraMonths = capped - 12;
  const extraBps = (7500n * BigInt(extraMonths)) / 36n;
  bps += extraBps;
  if (bps > 10000n) bps = 10000n;
  return (totalUnits * bps) / 10000n;
}
