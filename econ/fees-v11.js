// Fee rules for SmartNode Network Tokenomics v1.1.
//
// Pure functions only. All amounts in micro-SNN (BigInt). No float.
//
// Decisions:
//   Send Fee: 1,000 micro-SNN per transaction (0.001 SNN), max 10,000 micro-SNN (0.01 SNN),
//             dynamically adjustable within bounds, no retroactive effect on accepted txs.
//   Execution Fee: 1 micro-SNN per 100 resource units (gas).
//   Base fee split: 90% validators, 5% treasury, 5% burn.

export const MICRO_SNN_PER_SNN = 1_000_000n;
export const BPS_DENOMINATOR = 10_000n;

export class FeesV11Error extends Error {
  constructor(code, message) { super(message); this.name = "FeesV11Error"; this.code = code; }
}
const fail = (code, message) => { throw new FeesV11Error(code, message); };

export const DEFAULT_FEES_V11 = Object.freeze({
  sendFeeMicro: 1_000n,          // 0.001 SNN
  maxSendFeeMicro: 10_000n,      // 0.01 SNN
  executionPricePer100UnitsMicro: 1n, // 1 micro-SNN per 100 resource units
  validatorsBps: 9_000n,
  treasuryBps: 500n,
  burnBps: 500n,
});

function isBigIntNonNeg(v) { return typeof v === "bigint" && v >= 0n; }

function validateParams(params) {
  const p = params ?? DEFAULT_FEES_V11;
  if (typeof p !== "object") fail("FEES_V11_PARAMS_INVALID", "params must be an object");
  if (!isBigIntNonNeg(p.sendFeeMicro)) fail("FEES_V11_PARAMS_INVALID", "sendFeeMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.maxSendFeeMicro)) fail("FEES_V11_PARAMS_INVALID", "maxSendFeeMicro must be non-negative bigint");
  if (p.sendFeeMicro > p.maxSendFeeMicro) fail("FEES_V11_PARAMS_INVALID", "sendFeeMicro must not exceed maxSendFeeMicro");
  if (!isBigIntNonNeg(p.executionPricePer100UnitsMicro)) fail("FEES_V11_PARAMS_INVALID", "executionPricePer100UnitsMicro must be non-negative bigint");
  if (!isBigIntNonNeg(p.validatorsBps) || !isBigIntNonNeg(p.treasuryBps) || !isBigIntNonNeg(p.burnBps)) {
    fail("FEES_V11_PARAMS_INVALID", "bps values must be non-negative bigint");
  }
  if (p.validatorsBps + p.treasuryBps + p.burnBps !== BPS_DENOMINATOR) {
    fail("FEES_V11_PARAMS_INVALID", "fee split bps must sum to 10000");
  }
  return p;
}

// Dynamic send fee within bounds, based on utilisation (0..10000 bps). Linearly interpolates
// between sendFeeMicro and maxSendFeeMicro. No retroactive effect: callers pass the fee that was
// in effect at acceptance time.
export function sendFeeFor(utilisationBps, params = DEFAULT_FEES_V11) {
  const p = validateParams(params);
  if (typeof utilisationBps !== "bigint" && !Number.isSafeInteger(utilisationBps)) {
    fail("FEES_V11_UTILISATION_INVALID", "utilisation must be safe integer or bigint");
  }
  const u = typeof utilisationBps === "bigint" ? utilisationBps : BigInt(utilisationBps);
  if (u < 0n || u > BPS_DENOMINATOR) fail("FEES_V11_UTILISATION_INVALID", "utilisation must be between 0 and 10000 bps");
  if (p.sendFeeMicro === p.maxSendFeeMicro) return p.sendFeeMicro;
  const range = p.maxSendFeeMicro - p.sendFeeMicro;
  return p.sendFeeMicro + (range * u) / BPS_DENOMINATOR;
}

// Execution fee for resource units (gas). 1 micro-SNN per 100 units, rounded up.
export function executionFeeFor(resourceUnits, params = DEFAULT_FEES_V11) {
  const p = validateParams(params);
  if (typeof resourceUnits !== "bigint" && !Number.isSafeInteger(resourceUnits)) {
    fail("FEES_V11_RESOURCES_INVALID", "resourceUnits must be safe integer or bigint");
  }
  const r = typeof resourceUnits === "bigint" ? resourceUnits : BigInt(resourceUnits);
  if (r < 0n) fail("FEES_V11_RESOURCES_INVALID", "resourceUnits must be non-negative");
  if (r === 0n) return 0n;
  // ceil(r / 100) * pricePer100Units
  const hundreds = (r + 99n) / 100n;
  return hundreds * p.executionPricePer100UnitsMicro;
}

// Split a base fee exactly into validators/treasury/burn (90/5/5 by default).
export function splitBaseFee(fee, opts = {}) {
  const params = validateParams({
    sendFeeMicro: 0n,
    maxSendFeeMicro: 0n,
    executionPricePer100UnitsMicro: 0n,
    validatorsBps: opts.validatorsBps ?? DEFAULT_FEES_V11.validatorsBps,
    treasuryBps: opts.treasuryBps ?? DEFAULT_FEES_V11.treasuryBps,
    burnBps: opts.burnBps ?? DEFAULT_FEES_V11.burnBps,
  });
  if (typeof fee !== "bigint" && !Number.isSafeInteger(fee)) {
    fail("FEES_V11_FEE_INVALID", "fee must be safe integer or bigint");
  }
  const f = typeof fee === "bigint" ? fee : BigInt(fee);
  if (f < 0n) fail("FEES_V11_FEE_INVALID", "fee must be non-negative");
  const treasury = (f * params.treasuryBps) / BPS_DENOMINATOR;
  const burn = (f * params.burnBps) / BPS_DENOMINATOR;
  const validators = f - treasury - burn;
  return { validators, treasury, burn };
}
