// Economy conservation verifier for SmartNode Network.
// Pure, BigInt-only checks. Reads a chain/mempool/state snapshot and reports
// the first invariant violation. Does not change any consensus/economy rule.

import { miningRewardAt, DEFAULT_MINING_PARAMS } from "../econ/mining-emission.js";
import { ECON_MAX_SUPPLY_MICRO } from "../chain/ledger-invariants.js";

export const ECON_AUDIT_MAX_SUPPLY_MICRO = ECON_MAX_SUPPLY_MICRO;
export const ECON_AUDIT_VALIDATORS_BPS = 9000n;
export const ECON_AUDIT_TREASURY_BPS = 500n;
export const ECON_AUDIT_BURN_BPS = 500n;

export class EconomyAuditError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "EconomyAuditError";
    this.code = code;
    this.details = details;
  }
}

function asBigInt(value, fallback = 0n) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new EconomyAuditError("ECON_AUDIT_BAD_NUMBER", "unsafe integer in economy state");
    return BigInt(value);
  }
  if (typeof value === "string") {
    try { return BigInt(value.trim()); } catch { throw new EconomyAuditError("ECON_AUDIT_BAD_BIGINT", `invalid bigint: ${value}`); }
  }
  if (typeof value === "object") {
    if (value.amount !== undefined) return asBigInt(value.amount, fallback);
    if (value.value !== undefined) return asBigInt(value.value, fallback);
    if (value.micro !== undefined) return asBigInt(value.micro, fallback);
    if (value.microSnn !== undefined) return asBigInt(value.microSnn, fallback);
  }
  return fallback;
}

function sumValues(value) {
  if (value === null || value === undefined) return 0n;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") return asBigInt(value);
  if (typeof value === "string") return asBigInt(value);
  if (Array.isArray(value)) return value.reduce((acc, item) => acc + asBigInt(item), 0n);
  if (typeof value === "object") {
    let total = 0n;
    for (const key of Object.keys(value)) total += asBigInt(value[key]);
    return total;
  }
  return 0n;
}

function getState(input) {
  if (input && typeof input === "object" && input.state && typeof input.state === "object") return input.state;
  return input ?? {};
}

function collectIds(state, keys) {
  const ids = [];
  for (const key of keys) {
    const value = state?.[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        const id = typeof item === "string" ? item
          : (item && typeof item === "object" ? (item.id ?? item.feeId ?? item.rewardId ?? item.key ?? item.claimKey ?? item.evidenceKey) : item);
        if (id !== undefined && id !== null) ids.push(String(id));
      }
    }
  }
  // Also collect from fees/rewards entries.
  for (const key of ["fees", "feeEntries", "feeSplits", "rewards", "rewardEntries", "payouts", "claims"]) {
    const value = state?.[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object") {
          const id = item.id ?? item.feeId ?? item.rewardId ?? item.key ?? item.claimKey ?? item.evidenceKey;
          if (id !== undefined && id !== null) ids.push(String(id));
        }
      }
    }
  }
  return ids;
}

export function auditEconomy(input) {
  const state = getState(input);
  const params = (input && input.params) || state.params || state.miningParams || state.mining || undefined;
  const miningParams = params && (params.miningParams ?? params) || undefined;

  // 1. total issued never exceeds cap.
  const issued = asBigInt(
    state.issued ?? state.totalIssued ?? state.issuance ?? state.supply?.issued ?? state.economics?.issued,
  );
  if (issued < 0n) throw new EconomyAuditError("ECON_AUDIT_ISSUED_NEGATIVE", "issued supply is negative", { issued: issued.toString() });
  if (issued > ECON_AUDIT_MAX_SUPPLY_MICRO) {
    throw new EconomyAuditError("ECON_AUDIT_SUPPLY_EXCEEDED", "total issued exceeds 100,000,000 SNN cap", {
      issued: issued.toString(),
      cap: ECON_AUDIT_MAX_SUPPLY_MICRO.toString(),
    });
  }

  // 2. block subsidy follows halving schedule.
  const blocks = state.blocks ?? state.chain ?? state.blockRewards ?? [];
  if (Array.isArray(blocks)) {
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      const height = block.height ?? block.blockHeight ?? block.index;
      if (height === undefined || height === null) continue;
      const h = typeof height === "bigint" ? height : BigInt(height);
      const actual = asBigInt(
        block.subsidy ?? block.reward ?? block.blockReward ?? block.subsidyMicro ?? block.rewardMicro,
      );
      const expected = miningRewardAt(h, miningParams ?? DEFAULT_MINING_PARAMS);
      if (actual !== expected) {
        throw new EconomyAuditError("ECON_AUDIT_SUBSIDY_MISMATCH", "block subsidy does not follow the 100 SNN halving schedule", {
          height: h.toString(),
          actual: actual.toString(),
          expected: expected.toString(),
        });
      }
    }
  }

  // 3. fee split 90/5/5 sums exactly to fee.
  const feeEntries = state.fees ?? state.feeEntries ?? state.feeSplits ?? [];
  if (Array.isArray(feeEntries)) {
    for (const entry of feeEntries) {
      if (!entry || typeof entry !== "object") continue;
      const fee = asBigInt(entry.fee ?? entry.total ?? entry.amount ?? entry.feeMicro);
      const validators = asBigInt(entry.validators ?? entry.validator ?? entry.validatorShare);
      const treasury = asBigInt(entry.treasury ?? entry.securityTreasury ?? entry.treasuryShare);
      const burn = asBigInt(entry.burn ?? entry.burnShare);
      if (validators + treasury + burn !== fee) {
        throw new EconomyAuditError("ECON_AUDIT_FEE_SPLIT_MISMATCH", "fee split does not sum exactly to the fee", {
          fee: fee.toString(),
          validators: validators.toString(),
          treasury: treasury.toString(),
          burn: burn.toString(),
        });
      }
      // Exact 90/5/5 percentages (allow remainder to validators).
      const expectedTreasury = (fee * ECON_AUDIT_TREASURY_BPS) / 10000n;
      const expectedBurn = (fee * ECON_AUDIT_BURN_BPS) / 10000n;
      const expectedValidators = fee - expectedTreasury - expectedBurn;
      if (validators !== expectedValidators || treasury !== expectedTreasury || burn !== expectedBurn) {
        throw new EconomyAuditError("ECON_AUDIT_FEE_SPLIT_PERCENT", "fee split is not the approved 90/5/5 split", {
          fee: fee.toString(),
          validators: validators.toString(),
          treasury: treasury.toString(),
          burn: burn.toString(),
        });
      }
    }
  }

  // 4. no double spend of same fee or reward id.
  const ids = collectIds(state, []);
  const seen = new Set();
  for (const id of ids) {
    if (seen.has(id)) {
      throw new EconomyAuditError("ECON_AUDIT_DOUBLE_SPEND", "duplicate fee or reward id", { id });
    }
    seen.add(id);
  }

  // 5. sum of balances plus reserves equals issued minus burned.
  const balancesTotal = sumValues(state.balances ?? state.accounts ?? state.ledger?.balances);
  const reservesTotal = sumValues(state.reserves ?? state.reserve ?? state.ledger?.reserves);
  const burned = asBigInt(state.burned ?? state.totalBurned ?? state.burnedTotal);
  const expected = issued - burned;
  const actual = balancesTotal + reservesTotal;
  if (actual !== expected) {
    throw new EconomyAuditError("ECON_AUDIT_CONSERVATION_MISMATCH", "balances plus reserves do not equal issued minus burned", {
      balances: balancesTotal.toString(),
      reserves: reservesTotal.toString(),
      issued: issued.toString(),
      burned: burned.toString(),
      expected: expected.toString(),
      actual: actual.toString(),
    });
  }

  return { ok: true, violation: null };
}

export function runEconomyAudit(input) {
  try {
    auditEconomy(input);
    return { ok: true, pass: true, violation: null };
  } catch (err) {
    return {
      ok: false,
      pass: false,
      violation: err && err.code ? err.code : "ECON_AUDIT_FAILED",
      message: err && err.message ? err.message : String(err),
      details: err && err.details ? err.details : {},
    };
  }
}

export default { auditEconomy, runEconomyAudit };
