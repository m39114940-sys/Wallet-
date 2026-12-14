import test from "node:test";
import assert from "node:assert/strict";
import {
  claimValidatorReward,
  ValidatorRewardClaimError,
} from "../node/validator-reward-claim-reference.js";

const claim = (overrides = {}) => ({
  chainId: "smartnode-testnet",
  epoch: 100,
  validatorId: "validator-1",
  dutyId: "duty-9001",
  rewardPolicyVersion: 3,
  amountUnits: "250000",
  finalized: true,
  evidenceWindowClosed: true,
  relatedEvidenceHold: false,
  claimableEpoch: 105,
  ...overrides,
});

test("claim remains pending until epoch maturity", () => {
  const result = claimValidatorReward({
    claim: claim(),
    paidClaims: [],
    currentEpoch: 104,
  });
  assert.equal(result.status, "PENDING");
  assert.equal(result.payoutUnits, "0");
  assert.equal(result.paidClaims.length, 0);
});

test("unfinalized, open evidence window, and related slash hold block payout", () => {
  for (const overrides of [
    { finalized: false },
    { evidenceWindowClosed: false },
    { relatedEvidenceHold: true },
  ]) {
    const result = claimValidatorReward({
      claim: claim(overrides),
      paidClaims: [],
      currentEpoch: 200,
    });
    assert.equal(result.status, "PENDING");
    assert.equal(result.payoutUnits, "0");
  }
});

test("mature finalized claim is paid exactly once", () => {
  const first = claimValidatorReward({
    claim: claim(),
    paidClaims: [],
    currentEpoch: 105,
  });
  assert.equal(first.status, "PAID");
  assert.equal(first.payoutUnits, "250000");
  assert.equal(first.paidClaims.length, 1);
  const retry = claimValidatorReward({
    claim: claim(),
    paidClaims: first.paidClaims,
    currentEpoch: 106,
  });
  assert.equal(retry.status, "ALREADY_PAID");
  assert.equal(retry.payoutUnits, "0");
  assert.equal(retry.paidClaims.length, 1);
  assert.equal(retry.idempotent, true);
});

test("a repeated claim key cannot change the previously paid amount", () => {
  const first = claimValidatorReward({
    claim: claim(),
    paidClaims: [],
    currentEpoch: 105,
  });
  assert.throws(() => claimValidatorReward({
    claim: claim({ amountUnits: "250001" }),
    paidClaims: first.paidClaims,
    currentEpoch: 106,
  }), /VALIDATOR_REWARD_CLAIM_REPLAY_CONFLICT/);
});

test("claim key binds chain, epoch, validator, duty and policy version", () => {
  const first = claimValidatorReward({
    claim: claim(),
    paidClaims: [],
    currentEpoch: 105,
  });
  const otherDuty = claimValidatorReward({
    claim: claim({ dutyId: "duty-9002" }),
    paidClaims: first.paidClaims,
    currentEpoch: 105,
  });
  assert.equal(otherDuty.status, "PAID");
  assert.equal(otherDuty.paidClaims.length, 2);
});

test("duplicate paid-ledger keys and malformed claims fail closed", () => {
  const first = claimValidatorReward({
    claim: claim(),
    paidClaims: [],
    currentEpoch: 105,
  });
  assert.throws(() => claimValidatorReward({
    claim: claim({ amountUnits: "-1" }),
    paidClaims: [],
    currentEpoch: 105,
  }), /VALIDATOR_REWARD_CLAIM_INVALID/);
  assert.throws(() => claimValidatorReward({
    claim: claim(),
    paidClaims: [...first.paidClaims, ...first.paidClaims],
    currentEpoch: 105,
  }), /VALIDATOR_REWARD_PAID_LEDGER_INVALID/);
  assert.equal(new ValidatorRewardClaimError("fixture").name, "ValidatorRewardClaimError");
});
