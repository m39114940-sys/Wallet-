// Deterministic reference reward-claim transition.
// The consensus executor must atomically commit the paid-claim ledger and balance
// credit in the same state transition. This module alone cannot transfer funds.

const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const UNITS = /^(0|[1-9][0-9]*)$/;

export class ValidatorRewardClaimError extends Error {
  constructor(code) {
    super(code);
    this.name = "ValidatorRewardClaimError";
    this.code = code;
  }
}

function fail(code) {
  throw new ValidatorRewardClaimError(code);
}

function validateClaim(claim) {
  const keys = [
    "chainId", "epoch", "validatorId", "dutyId",
    "rewardPolicyVersion", "amountUnits", "finalized",
    "evidenceWindowClosed", "relatedEvidenceHold", "claimableEpoch",
  ];
  if (!claim || typeof claim !== "object" || Array.isArray(claim) ||
      Object.keys(claim).sort().join("|") !== keys.slice().sort().join("|") ||
      !ID.test(claim.chainId ?? "") ||
      !ID.test(claim.validatorId ?? "") ||
      !ID.test(claim.dutyId ?? "") ||
      !Number.isSafeInteger(claim.epoch) || claim.epoch < 0 ||
      !Number.isSafeInteger(claim.claimableEpoch) || claim.claimableEpoch < claim.epoch ||
      !Number.isSafeInteger(claim.rewardPolicyVersion) || claim.rewardPolicyVersion < 1 ||
      typeof claim.amountUnits !== "string" || !UNITS.test(claim.amountUnits) ||
      claim.amountUnits === "0" ||
      typeof claim.finalized !== "boolean" ||
      typeof claim.evidenceWindowClosed !== "boolean" ||
      typeof claim.relatedEvidenceHold !== "boolean") {
    fail("VALIDATOR_REWARD_CLAIM_INVALID");
  }
}

function claimKey(claim) {
  return JSON.stringify([
    claim.chainId,
    claim.epoch,
    claim.validatorId,
    claim.dutyId,
    claim.rewardPolicyVersion,
  ]);
}

export function claimValidatorReward({ claim, paidClaims, currentEpoch }) {
  validateClaim(claim);
  if (!Number.isSafeInteger(currentEpoch) || currentEpoch < 0 ||
      !Array.isArray(paidClaims)) {
    fail("VALIDATOR_REWARD_CLAIM_STATE_INVALID");
  }
  const key = claimKey(claim);
  const seen = new Set();
  for (const paid of paidClaims) {
    if (!paid || typeof paid !== "object" || Array.isArray(paid) ||
        Object.keys(paid).sort().join("|") !== "amountUnits|claimKey" ||
        typeof paid.claimKey !== "string" ||
        typeof paid.amountUnits !== "string" || !UNITS.test(paid.amountUnits) ||
        seen.has(paid.claimKey)) {
      fail("VALIDATOR_REWARD_PAID_LEDGER_INVALID");
    }
    seen.add(paid.claimKey);
  }
  const prior = paidClaims.find((paid) => paid.claimKey === key);
  if (prior) {
    if (prior.amountUnits !== claim.amountUnits) {
      fail("VALIDATOR_REWARD_CLAIM_REPLAY_CONFLICT");
    }
    return Object.freeze({
      status: "ALREADY_PAID",
      claimKey: key,
      payoutUnits: "0",
      paidClaims: Object.freeze(paidClaims.map((paid) => Object.freeze({ ...paid }))),
      idempotent: true,
    });
  }

  const claimable = claim.finalized &&
    claim.evidenceWindowClosed &&
    !claim.relatedEvidenceHold &&
    currentEpoch >= claim.claimableEpoch;
  if (!claimable) {
    return Object.freeze({
      status: "PENDING",
      claimKey: key,
      payoutUnits: "0",
      paidClaims: Object.freeze(paidClaims.map((paid) => Object.freeze({ ...paid }))),
      idempotent: false,
    });
  }

  const nextPaidClaims = [
    ...paidClaims.map((paid) => Object.freeze({ ...paid })),
    Object.freeze({ claimKey: key, amountUnits: claim.amountUnits }),
  ];
  return Object.freeze({
    status: "PAID",
    claimKey: key,
    payoutUnits: claim.amountUnits,
    paidClaims: Object.freeze(nextPaidClaims),
    idempotent: false,
  });
}
