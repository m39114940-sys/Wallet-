// Isolated referral state machine for the Testnet faucet (v1).
// Specification: docs/faucet-referral-spec.md section 3.
// Pure over caller-supplied state. It returns a payout instruction; the faucet policy engine
// (node/faucet-policy.js) applies the payout against stock and caps. Not used by runtime code.
//
// Interpretation to confirm (see docs/faucet-policy-v1.md section 8):
//   "a transfer to another address" in the hold period means a transfer to an address that is
//   not the referee, not the referrer, and not a faucet address.

const PARAM_KEYS = Object.freeze([
  "rewardMicro",
  "minTransferMicro",
  "holdBlocks",
  "faucetAddresses",
]);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

function exactKeys(value, expected) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length || keys.some((key) => typeof key !== "string")) return false;
  const allowed = new Set(expected);
  return keys.every((key) => allowed.has(key));
}

export function validateReferralParams(params) {
  if (!exactKeys(params, PARAM_KEYS)) fail("REFERRAL_PARAMS_INVALID");
  if (typeof params.rewardMicro !== "bigint" || params.rewardMicro <= 0n) fail("REFERRAL_PARAMS_INVALID");
  if (typeof params.minTransferMicro !== "bigint" || params.minTransferMicro <= 0n) fail("REFERRAL_PARAMS_INVALID");
  if (!Number.isSafeInteger(params.holdBlocks) || params.holdBlocks <= 0) fail("REFERRAL_PARAMS_INVALID");
  if (!Array.isArray(params.faucetAddresses) || params.faucetAddresses.some((a) => typeof a !== "string")) {
    fail("REFERRAL_PARAMS_INVALID");
  }
  return Object.freeze({ ...params, faucetAddresses: Object.freeze([...params.faucetAddresses]) });
}

export function createReferralState() {
  return Object.freeze({ records: Object.freeze({}) });
}

// Links a referee to a referrer once. The link never changes afterwards.
export function linkReferral(params, state, { referee, referrer }) {
  const p = validateReferralParams(params);
  if (typeof referee !== "string" || typeof referrer !== "string" || !referee || !referrer) {
    fail("REFERRAL_INVALID");
  }
  if (referee === referrer) fail("REFERRAL_SELF");
  if (p.faucetAddresses.includes(referee) || p.faucetAddresses.includes(referrer)) fail("REFERRAL_FAUCET_ADDRESS");
  if (state.records[referee] !== undefined) fail("REFERRAL_ALREADY_LINKED");
  return Object.freeze({
    records: Object.freeze({
      ...state.records,
      [referee]: Object.freeze({ referrer, status: "linked", activatedAt: null, deadline: null, secondTransfer: false }),
    }),
  });
}

// Applies a successfully signed transfer from a referee. Only transfers from a referee are relevant.
export function recordReferralTransfer(params, state, { from, to, units, height }) {
  const p = validateReferralParams(params);
  const record = state.records[from];
  if (record === undefined) return state;
  if (typeof units !== "bigint" || units < p.minTransferMicro) return state;

  const isFaucet = p.faucetAddresses.includes(to);
  if (record.status === "linked") {
    // Activation: first qualifying transfer to an address that is neither the referrer nor a faucet address.
    if (to === record.referrer || isFaucet) return state;
    return withRecord(state, from, {
      ...record,
      status: "pending",
      activatedAt: height,
      deadline: height + p.holdBlocks,
    });
  }
  if (record.status === "pending" && height < record.deadline && !record.secondTransfer) {
    // Hold condition: a transfer to another address during the hold period.
    if (to === from || to === record.referrer || isFaucet) return state;
    return withRecord(state, from, { ...record, secondTransfer: true });
  }
  return state;
}

// Settles a referee once the hold period has ended. Pays once, or forfeits.
// Returns { state, payout } where payout is null or { address, amountMicro, kind: "referral" }.
export function settleReferral(params, state, { referee, height }) {
  const p = validateReferralParams(params);
  const record = state.records[referee];
  if (record === undefined || record.status !== "pending") return { state, payout: null };
  if (height < record.deadline) return { state, payout: null };
  if (record.secondTransfer) {
    const next = withRecord(state, referee, { ...record, status: "paid" });
    return {
      state: next,
      payout: Object.freeze({ address: record.referrer, amountMicro: p.rewardMicro, kind: "referral" }),
    };
  }
  return { state: withRecord(state, referee, { ...record, status: "forfeited" }), payout: null };
}

function withRecord(state, referee, record) {
  return Object.freeze({ records: Object.freeze({ ...state.records, [referee]: Object.freeze(record) }) });
}
