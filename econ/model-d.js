// Model D reference values for SmartNode Network vesting, in blocks.
//
// These are Testnet reference values from the approved decision document. They are not Genesis.
// Nothing here changes the current Testnet or Mainnet. A new chain may copy these entries into
// its own Genesis only after the owner approves that Genesis.
//
// Block timing reference: 600 s blocks (Tokenomics v1.1 reference values, not Genesis).

export const BLOCK_SECONDS = 600;
export const BLOCKS_PER_DAY = 144; // 86400 / 600
export const BLOCKS_PER_YEAR = 52_560; // 144 * 365
export const EMISSION_BLOCKS = 525_600; // 10 years at reference timing
export const BLOCKS_PER_EPOCH = 144;
export const EPOCHS_PER_DAY = 1;

// Approved by the owner: the treasury timelock is one week.
export const TREASURY_TIMELOCK_BLOCKS = 1_008; // 7 * 144

// cliffs/durations on 52,560 and 157,680
export const CLIFF_BLOCKS = 52_560;
export const DURATION_BLOCKS = 157_680;

// Each entry follows the vesting shape of chain/core.js: cliffBlocks, cliffReleaseBps, durationBlocks.
// cliffReleaseBps is the share released at the cliff, in basis points (10000 = 100%).
export const MODEL_D_VESTING = Object.freeze({
  // Approved by the owner for founder, company and team: 0% during year one, then 25% at the end of
  // year one (the cliff), then the remaining 75% released linearly over the following three years.
  founder: { cliffBlocks: BLOCKS_PER_YEAR, cliffReleaseBps: 2_500, durationBlocks: BLOCKS_PER_YEAR * 3 },
  company: { cliffBlocks: BLOCKS_PER_YEAR, cliffReleaseBps: 2_500, durationBlocks: BLOCKS_PER_YEAR * 3 },
  team: { cliffBlocks: BLOCKS_PER_YEAR, cliffReleaseBps: 2_500, durationBlocks: BLOCKS_PER_YEAR * 3 },
  ecosystem: { cliffBlocks: 0, cliffReleaseBps: 0, durationBlocks: BLOCKS_PER_YEAR * 4 },
  // Locked for 12 months, then fully released.
  liquidity: { cliffBlocks: BLOCKS_PER_YEAR, cliffReleaseBps: 10_000, durationBlocks: 0 },
});

// Entries the decision document leaves open. They have no numeric rule yet, so they are not configured.
export const MODEL_D_OPEN = Object.freeze(["community", "reserve"]);

export function modelDVesting(name) {
  const entry = MODEL_D_VESTING[name];
  if (entry === undefined) throw new Error(`Model D has no vesting rule for ${name}.`);
  return { ...entry };
}
