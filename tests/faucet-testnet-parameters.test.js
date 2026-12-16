import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyFaucetClaim,
  closeFaucetDay,
  createFaucetState,
  validateFaucetParams,
  verifyFaucetAudit,
  MICRO_PER_SNN,
} from "../node/faucet-policy.js";

// Proposed Testnet parameters from docs/faucet-testnet-parameters-proposal.md.
// These are proposals until the owner approves them.
const BLOCKS_PER_DAY = 8640;
const PROPOSED = Object.freeze({
  totalStockMicro: 1_000_000n * MICRO_PER_SNN,
  grantMicro: 1n * MICRO_PER_SNN,
  dailyCapMicro: 11_111n * MICRO_PER_SNN,
  perAddressCapMicro: 1n * MICRO_PER_SNN,
  cooldownBlocks: BLOCKS_PER_DAY,
  blocksPerDay: BLOCKS_PER_DAY,
  startHeight: 0,
  endHeight: BLOCKS_PER_DAY * 90,
});

test("proposed parameters are valid and the window is 90 days", () => {
  assert.doesNotThrow(() => validateFaucetParams(PROPOSED));
  assert.equal(PROPOSED.endHeight, 777_600);
});

test("90 days at the full daily cap leave exactly 10 SNN of stock", () => {
  let state = createFaucetState(PROPOSED);
  for (let day = 0; day < 90; day++) {
    // Issue the whole day's cap through 11,111 grants would be impractical in a test, so use one
    // claim of the full daily cap with a per-address cap raised for this test only.
    const wide = { ...PROPOSED, perAddressCapMicro: PROPOSED.dailyCapMicro };
    state = applyFaucetClaim(wide, state, {
      address: `snn1day${day}`,
      height: day * BLOCKS_PER_DAY + 1,
      amountMicro: PROPOSED.dailyCapMicro,
      kind: "grant",
    });
    state = closeFaucetDay(PROPOSED, state, day);
  }
  assert.equal(state.issuedMicro, 999_990n * MICRO_PER_SNN);
  assert.equal(state.stockMicro, 10n * MICRO_PER_SNN);
  // At window end the remaining 10 SNN are burned, not carried forward.
  state = closeFaucetDay(PROPOSED, state, 90);
  assert.equal(state.stockMicro, 0n);
  assert.equal(state.burnedMicro, 10n * MICRO_PER_SNN);
  assert.equal(verifyFaucetAudit(PROPOSED, state), true);
});

test("after the window ends no payout is possible", () => {
  assert.throws(
    () => applyFaucetClaim(PROPOSED, createFaucetState(PROPOSED), {
      address: "snn1late", height: PROPOSED.endHeight, amountMicro: MICRO_PER_SNN, kind: "grant",
    }),
    { code: "FAUCET_INACTIVE" },
  );
});

test("the cooldown is one day of blocks", () => {
  let state = createFaucetState({ ...PROPOSED, perAddressCapMicro: 3n * MICRO_PER_SNN });
  state = applyFaucetClaim({ ...PROPOSED, perAddressCapMicro: 3n * MICRO_PER_SNN }, state, {
    address: "snn1r", height: 5, amountMicro: MICRO_PER_SNN, kind: "referral",
  });
  assert.throws(
    () => applyFaucetClaim({ ...PROPOSED, perAddressCapMicro: 3n * MICRO_PER_SNN }, state, {
      address: "snn1r", height: 5 + BLOCKS_PER_DAY - 1, amountMicro: MICRO_PER_SNN, kind: "referral",
    }),
    { code: "FAUCET_COOLDOWN" },
  );
});
