// B124: fee floor/ceiling enforcement.
// The effective per-transaction fee a node charges must stay inside the
// protocol bounds. Values come from the single validated config module; this
// module never defines its own numbers.

import { VALIDATED_PROTOCOL_CONFIG } from "./protocol-config.js";

export class FeeBoundsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "FeeBoundsError";
    this.code = code;
  }
}

const fail = (code, message) => { throw new FeeBoundsError(code, message); };

export const FEE_BELOW_FLOOR = "FEE_BELOW_FLOOR";
export const FEE_ABOVE_CEILING = "FEE_ABOVE_CEILING";
export const FEE_INVALID = "FEE_INVALID";

// Configured bounds as non-negative safe integers (micro-SNN units).
export function feeBounds() {
  const { minFeeUnits, maxFeeUnits } = VALIDATED_PROTOCOL_CONFIG.fees;
  return Object.freeze({ min: minFeeUnits, max: maxFeeUnits });
}

// Accepts a bigint or an integer number. Returns { ok, code }.
export function checkFeeBounds(fee) {
  const { min, max } = feeBounds();
  let value;
  if (typeof fee === "bigint") {
    if (fee < 0n || fee > BigInt(Number.MAX_SAFE_INTEGER)) return { ok: false, code: FEE_INVALID };
    value = Number(fee);
  } else if (typeof fee === "number" && Number.isSafeInteger(fee)) {
    value = fee;
  } else {
    return { ok: false, code: FEE_INVALID };
  }
  // A zero fee means the chain has economics disabled, so there is no floor to
  // enforce; a non-zero fee must still stay inside the configured bounds.
  if (value === 0) return { ok: true, code: null };
  if (value < 0) return { ok: false, code: FEE_INVALID };
  if (value < min) return { ok: false, code: FEE_BELOW_FLOOR };
  if (value > max) return { ok: false, code: FEE_ABOVE_CEILING };
  return { ok: true, code: null };
}

// Fail closed: throws with the stable code when the fee is out of bounds.
export function assertFeeBounds(fee) {
  const result = checkFeeBounds(fee);
  if (!result.ok) {
    fail(result.code, `fee is outside the protocol bounds [${feeBounds().min}, ${feeBounds().max}]`);
  }
  return true;
}
